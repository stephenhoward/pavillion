import * as path from 'path';
import config from 'config';
import { createLogger } from '@/server/common/helper/logger';
import type { OffsiteDestination } from '@/server/housekeeping/service/offsite/destination';
import S3Destination from '@/server/housekeeping/service/offsite/s3';

const logger = createLogger('housekeeping');

/**
 * Key prefix used when `housekeeping.backup.offsite.prefix` is not changed. An
 * operator's write-only key policy and destination expiry rule target it, so
 * the default stays what every instance wrote to before the prefix was
 * configurable.
 */
export const DEFAULT_OFFSITE_KEY_PREFIX = 'pavillion-backups/';

/** Longest normalised key prefix accepted, in UTF-8 bytes. */
const MAX_KEY_PREFIX_BYTES = 256;

const PREFIX_SETTING = 'housekeeping.backup.offsite.prefix';

/** C0 controls, DEL and C1 controls. */
function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/**
 * Trims the configured key prefix and gives it a trailing slash, or names the
 * rule it breaks. A wildcard or policy variable is refused because the
 * operator writes the IAM policy from this prefix: either would widen or shift
 * what that policy grants. The reason never contains the value, which could be
 * anything an operator pasted into the wrong setting.
 *
 * @param raw - The configured prefix
 * @returns The normalised prefix, or the reason it cannot be used
 */
function normaliseKeyPrefix(raw: string): { prefix: string; error: null } | { prefix: null; error: string } {
  const refuse = (rule: string) => ({ prefix: null, error: `Off-host copy key prefix (${PREFIX_SETTING}) ${rule}` });
  const trimmed = raw.trim();

  if (trimmed === '') {
    return refuse('must not be empty');
  }
  if (trimmed.startsWith('/')) {
    return refuse('must not begin with /');
  }
  if (trimmed.includes('\\')) {
    return refuse('must not contain a backslash');
  }
  if (hasControlCharacter(trimmed)) {
    return refuse('must not contain a control character');
  }
  if (/[*?]/.test(trimmed)) {
    return refuse('must not contain an IAM wildcard (* or ?)');
  }
  if (/[${}]/.test(trimmed)) {
    return refuse('must not contain an IAM policy variable character ($, { or })');
  }

  const prefix = trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
  const segments = prefix.slice(0, -1).split('/');
  if (segments.includes('')) {
    return refuse('must not contain an empty segment (//)');
  }
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return refuse('must not contain a . or .. segment');
  }
  if (Buffer.byteLength(prefix, 'utf8') > MAX_KEY_PREFIX_BYTES) {
    return refuse(`must not be longer than ${MAX_KEY_PREFIX_BYTES} bytes`);
  }
  return { prefix, error: null };
}

/**
 * Overall limit on one copy, whatever the destination. A destination's own
 * timers (for S3, a socket idle timer that resets on every byte) cannot bound
 * a store that trickles data, and the backup job awaits the copy under
 * BACKUP_JOB_EXPIRE_SECONDS (one hour). Forty-five minutes leaves the rest of
 * that hour to pg_dump.
 */
export const OFFSITE_COPY_DEADLINE_MS = 45 * 60_000;

const FAILURE_MESSAGE = 'Off-host backup copy failed';
const REDACTED = '[redacted]';

/**
 * Destination types, keyed by `housekeeping.backup.offsite.driver`. Each
 * builder returns null when its target is not configured, which keeps the copy
 * off. Adding a destination type is one entry here and one OffsiteDestination
 * implementation under `service/offsite/`.
 */
const DESTINATIONS: Readonly<Record<string, () => OffsiteDestination | null>> = {
  s3: () => S3Destination.fromConfig(),
};

/** A driver value that looks like a driver name, and so is safe to echo into logs. */
const DRIVER_NAME = /^[a-z0-9_-]{1,32}$/;

/**
 * The driver as it may appear in a log line. A value that is not shaped like
 * a driver name could be anything an operator pasted into the wrong key, so it
 * is never echoed.
 */
function loggableDriver(driver: string): string {
  return DRIVER_NAME.test(driver) ? driver : '(invalid value)';
}

/**
 * Stands in for a driver that names no destination type: it carries the
 * configuration error, so the service reports it like any other, and writes
 * nothing.
 */
function unsupportedDestination(driver: string): OffsiteDestination {
  const supported = Object.keys(DESTINATIONS).join(', ');
  const configError = `Off-host copy driver "${loggableDriver(driver)}" is not supported (supported: ${supported})`;
  return {
    configError,
    logFields: {},
    secrets: [],
    put: () => Promise.reject(Object.assign(new Error(configError), { name: 'OffsiteConfigError' })),
  };
}

/**
 * Copies a completed local backup dump to the configured off-host destination.
 *
 * **Never rejects.** `copy()` resolves `true` on success and `false` on any
 * failure, including an invalid configuration, an unknown driver, a missing
 * file, a rejected or stalled write and one that outlives
 * OFFSITE_COPY_DEADLINE_MS. This diverges from the usual
 * convention of throwing a domain exception, because an off-host copy failing
 * must never fail the backup it copies: the local dump is already written and
 * recorded. A failure is logged at error level instead, with a fixed message
 * and a whitelist of fields from which the destination's secrets are redacted.
 *
 * **Retention.** The application never deletes off-host copies, and they do
 * not follow the local retention policy; OffsiteDestination is write-only for
 * the reason given there. Expiry is the destination's own rule on the
 * configured prefix, which the operator must configure.
 */
export default class OffsiteCopyService {
  /** Why the configuration cannot be used, or null when it can. */
  readonly configError: string | null;

  /** The configured driver as it appears in log lines. */
  private readonly driver: string;

  /** The normalised key prefix, or null when it failed validation. */
  private readonly keyPrefix: string | null;

  /**
   * @param driver - The configured destination type, named in every log line
   * @param destination - The destination to write to
   * @param prefix - Key prefix every copy is stored under; trimmed and given a
   *   trailing slash, and a configuration error when it breaks a rule
   */
  constructor(
    driver: string,
    private readonly destination: OffsiteDestination,
    prefix: string = DEFAULT_OFFSITE_KEY_PREFIX,
  ) {
    this.driver = loggableDriver(driver);
    const normalised = normaliseKeyPrefix(prefix);
    this.keyPrefix = normalised.prefix;
    this.configError = destination.configError ?? normalised.error;
  }

  /**
   * Builds the service from `housekeeping.backup.offsite`, or returns null when
   * the selected destination has no target configured. An invalid
   * configuration, including an unknown driver or a refused key prefix, does
   * not throw: the instance carries a `configError` and every copy fails.
   */
  static fromConfig(): OffsiteCopyService | null {
    const driver = String(config.get('housekeeping.backup.offsite.driver') ?? '').trim();
    const destination = Object.prototype.hasOwnProperty.call(DESTINATIONS, driver)
      ? DESTINATIONS[driver]()
      : unsupportedDestination(driver);
    if (!destination) {
      return null;
    }
    const prefix = String(config.get('housekeeping.backup.offsite.prefix') ?? '');
    return new OffsiteCopyService(driver, destination, prefix);
  }

  /**
   * Logs one line saying whether the copy is on and where it goes, or the
   * configuration error. Never logs a credential value.
   */
  logStartup(): void {
    if (this.configError) {
      logger.error(
        { ...this.targetFields(), configError: this.configError },
        'Off-host backup copy is misconfigured; copies will fail',
      );
      return;
    }
    // The prefix is named so an operator can compare it with the expiry rule,
    // redacted in case a secret was pasted into the wrong setting.
    logger.info(
      { ...this.targetFields(), prefix: this.redact(this.keyPrefix ?? undefined) },
      'Off-host backup copy enabled',
    );
  }

  /**
   * Writes one local dump to `<configured prefix><basename>` at the destination.
   *
   * @param localPath - Full path of the dump on disk
   * @returns true when the copy was stored, false on any failure
   */
  async copy(localPath: string): Promise<boolean> {
    let filename = '';
    let deadline: NodeJS.Timeout | undefined;

    try {
      filename = path.basename(localPath);

      if (this.configError) {
        this.logFailure(filename, { name: 'OffsiteConfigError', message: this.configError });
        return false;
      }

      const abort = new AbortController();
      const timedOut = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          abort.abort();
          reject(Object.assign(
            new Error(`Copy did not finish within ${OFFSITE_COPY_DEADLINE_MS / 60_000} minutes`),
            { name: 'OffsiteCopyTimeoutError' },
          ));
        }, OFFSITE_COPY_DEADLINE_MS);
      });
      // Mark the rejection handled for the paths that settle the race first;
      // the race still sees it.
      timedOut.catch(() => {});

      // The race, not the abort alone, is what ends a write that ignores the
      // signal, so a misbehaving destination cannot hold the backup job open.
      await Promise.race([
        this.destination.put(localPath, this.keyPrefix + filename, abort.signal),
        timedOut,
      ]);
      return true;
    }
    catch (error) {
      this.logFailure(filename, error);
      return false;
    }
    finally {
      clearTimeout(deadline);
    }
  }

  /**
   * The destination's own fields plus the driver, for every log line. The
   * service's keys are set last, so a destination cannot overwrite them.
   */
  private targetFields(): Record<string, string> {
    return { ...this.destination.logFields, driver: this.driver };
  }

  /**
   * Logs a failed copy with only whitelisted fields. The raw error is never
   * passed to the logger. `code` covers Node system errors, and `Code` and
   * `$metadata` the AWS SDK's service errors; an error of another shape leaves
   * those fields undefined.
   */
  private logFailure(filename: string, error: unknown): void {
    const err = (typeof error === 'object' && error !== null ? error : {}) as Record<string, any>;
    const code = err.Code ?? err.code;
    const httpStatus = err.$metadata?.httpStatusCode;

    logger.error(
      {
        ...this.targetFields(),
        filename,
        errorName: this.redact(typeof err.name === 'string' ? err.name : undefined),
        errorCode: this.redact(code === undefined || code === null ? undefined : String(code)),
        httpStatus: typeof httpStatus === 'number' ? httpStatus : undefined,
        errorMessage: this.redact(typeof err.message === 'string' ? err.message : String(error)),
      },
      FAILURE_MESSAGE,
    );
  }

  /** Replaces every configured secret in the value; empty secrets are never matched. */
  private redact(value: string | undefined): string | undefined {
    if (value === undefined) {
      return undefined;
    }
    return this.destination.secrets.reduce((result, secret) => result.split(secret).join(REDACTED), value);
  }
}
