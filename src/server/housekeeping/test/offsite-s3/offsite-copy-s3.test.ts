import { describe, it, expect, beforeAll, afterAll, onTestFinished, vi } from 'vitest';
import sinon from 'sinon';
import config from 'config';
import { createHash, randomBytes, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectLockConfigurationCommand,
  GetObjectRetentionCommand,
  ListObjectVersionsCommand,
  ListObjectsV2Command,
  S3Client,
  type ObjectVersion,
} from '@aws-sdk/client-s3';

/**
 * The off-host backup copy against a real S3-compatible server, set up the
 * way docs/guides/instance-administrators/backups.md tells an operator to set
 * up a bucket. setup.sh, beside this file, starts and provisions the server;
 * run the suite through it:
 *
 *   bash src/server/housekeeping/test/offsite-s3/setup.sh npm run test:offsite-s3
 *
 * The same suite runs against Backblaze B2 from
 * .github/workflows/offsite_b2.ci.yaml, with keys made by hand from the
 * guide's Backblaze example.
 *
 * Input variables (all required; beforeAll names any that are missing):
 *   OFFSITE_S3_PROVIDER
 *     minio (setup.sh's server) or b2; the few cases where B2 behaves
 *     differently pin its exact behaviour in a commented branch
 *   OFFSITE_S3_ENDPOINT, OFFSITE_S3_REGION, OFFSITE_S3_BUCKET
 *   OFFSITE_S3_WRITER_ACCESS_KEY, OFFSITE_S3_WRITER_SECRET_KEY
 *     the guide's write-only key for the pavillion-backups/ prefix
 *   OFFSITE_S3_WRITER_A_ACCESS_KEY, OFFSITE_S3_WRITER_A_SECRET_KEY
 *     the same policy for the instance-a/ prefix, so denied pavillion-backups/
 *   OFFSITE_S3_WRITER_B_ACCESS_KEY, OFFSITE_S3_WRITER_B_SECRET_KEY
 *     the same policy for the instance-b/ prefix, a second instance's key
 *   OFFSITE_S3_READER_ACCESS_KEY, OFFSITE_S3_READER_SECRET_KEY
 *     a read key, used only here to read copies back
 *
 * The bucket has compliance-mode Object Lock, so nothing written can be
 * deleted: every case writes a file name unique to the run, so reruns against
 * a long-lived bucket do not collide. Every upload is synthetic random bytes
 * from syntheticDump(), never a database dump.
 *
 * Nothing here prints a raw SDK error, response or header: every direct SDK
 * call goes through s3Call(), which rethrows only a code and an HTTP status,
 * so a failed SDK call cannot print a key. A call expected to be denied goes
 * through probe(), which reduces a success to the bare fact that it
 * succeeded, so a denial that does not happen cannot print the response
 * either. No key value is printed. The bucket and endpoint host are not kept
 * out of the output: the copy logs both on failure, so a failing
 * failureLogs() assertion prints them. Treat them as public in any run whose
 * log is public.
 */

/**
 * The logger module is mocked wholesale, as in offsite-copy.test.ts: pino is
 * silent under test, and recording the calls is the only way to read what a
 * failure would have written.
 */
const { logCalls } = vi.hoisted(() => ({ logCalls: [] as unknown[][] }));

vi.mock('@/server/common/helper/logger', () => {
  const record = (level: string) => (...args: unknown[]) => { logCalls.push([level, ...args]); };
  const stub: Record<string, unknown> = {
    trace: record('trace'),
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    fatal: record('fatal'),
    level: 'silent',
  };
  stub.child = () => stub;
  return { createLogger: () => stub, default: stub };
});

// The backup row is not what this suite tests, and there is no database here.
vi.mock('@/server/housekeeping/entity/backup', () => ({
  BackupEntity: { create: vi.fn().mockResolvedValue({}) },
}));

import OffsiteCopyService, { DEFAULT_OFFSITE_KEY_PREFIX } from '@/server/housekeeping/service/offsite-copy';
import S3Destination, { buildClientConfig, type OffsiteS3Settings } from '@/server/housekeeping/service/offsite/s3';
import BackupService from '@/server/housekeeping/service/backup';
import { BackupEntity } from '@/server/housekeeping/entity/backup';

const REQUIRED_VARIABLES = [
  'OFFSITE_S3_PROVIDER',
  'OFFSITE_S3_ENDPOINT',
  'OFFSITE_S3_REGION',
  'OFFSITE_S3_BUCKET',
  'OFFSITE_S3_WRITER_ACCESS_KEY',
  'OFFSITE_S3_WRITER_SECRET_KEY',
  'OFFSITE_S3_WRITER_A_ACCESS_KEY',
  'OFFSITE_S3_WRITER_A_SECRET_KEY',
  'OFFSITE_S3_WRITER_B_ACCESS_KEY',
  'OFFSITE_S3_WRITER_B_SECRET_KEY',
  'OFFSITE_S3_READER_ACCESS_KEY',
  'OFFSITE_S3_READER_SECRET_KEY',
] as const;

const PROVIDERS = ['minio', 'b2'];

const FAILURE_MESSAGE = 'Off-host backup copy failed';

/** Unique to this run, so no name is ever written twice across runs. */
const RUN_ID = `${Date.now()}-${randomBytes(4).toString('hex')}`;

/** What s3Call rethrows: a code and an HTTP status, nothing else. */
class S3CallError extends Error {
  constructor(readonly code: string, readonly httpStatus: number | undefined) {
    super(`S3 call failed: ${code} (HTTP ${httpStatus ?? 'none'})`);
    this.name = 'S3CallError';
  }
}

/** Codes look like identifiers; anything else could carry a host or a key. */
const CODE_SHAPE = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Runs one direct SDK call (or client construction) and, on failure,
 * rethrows only its code and HTTP status. The raw error can carry the
 * endpoint, bucket and request headers, so it is never rethrown or printed.
 */
async function s3Call<T>(call: () => T | Promise<T>): Promise<T> {
  try {
    return await call();
  }
  catch (error) {
    const err = (typeof error === 'object' && error !== null ? error : {}) as Record<string, any>;
    const raw = err.Code ?? err.code ?? err.name;
    const code = typeof raw === 'string' && CODE_SHAPE.test(raw) ? raw : 'Unknown';
    const status = err.$metadata?.httpStatusCode;
    throw new S3CallError(code, typeof status === 'number' ? status : undefined);
  }
}

type ProbeOutcome = { outcome: 'succeeded' } | { code: string; httpStatus: number | undefined };

/**
 * Runs a call that is expected to be denied and reduces either outcome to a
 * plain object. A success is reported only as having happened: asserting on
 * the resolved value would print the SDK's output, request metadata included.
 */
async function probe(call: () => Promise<unknown>): Promise<ProbeOutcome> {
  try {
    await s3Call(call);
    return { outcome: 'succeeded' };
  }
  catch (error) {
    const { code, httpStatus } = error as S3CallError;
    return { code, httpStatus };
  }
}

describe('OffsiteCopyService against a real S3-compatible server', () => {
  let env: Record<(typeof REQUIRED_VARIABLES)[number], string>;
  let tmpDir: string;
  let fixtureCount = 0;
  let reader: S3Client;
  let writer: S3Client;

  function settingsFor(role: 'WRITER' | 'WRITER_A' | 'WRITER_B' | 'READER'): OffsiteS3Settings {
    return {
      bucket: env.OFFSITE_S3_BUCKET,
      region: env.OFFSITE_S3_REGION,
      endpoint: env.OFFSITE_S3_ENDPOINT,
      accessKeyId: env[`OFFSITE_S3_${role}_ACCESS_KEY`],
      secretAccessKey: env[`OFFSITE_S3_${role}_SECRET_KEY`],
    };
  }

  /** A service using one role's key; with no prefix, the service's own default applies. */
  function copier(role: 'WRITER' | 'WRITER_A' | 'WRITER_B', prefix?: string): OffsiteCopyService {
    const destination = S3Destination.fromSettings(settingsFor(role));
    expect(destination.configError).toBeNull();
    const service = new OffsiteCopyService('s3', destination, prefix);
    expect(service.configError).toBeNull();
    return service;
  }

  function uniqueName(): string {
    fixtureCount += 1;
    return `pavillion_offsite-s3_${RUN_ID}_${fixtureCount}.dump`;
  }

  /**
   * Writes a synthetic dump (random bytes, never real data) into a fresh
   * directory under the suite's temp dir. It takes a file name, never a path,
   * so it cannot be pointed at a real dump.
   */
  function syntheticDump(name: string = uniqueName()): { localPath: string; sha256: string } {
    expect(path.basename(name)).toBe(name);
    const bytes = randomBytes(64 * 1024);
    const dir = fs.mkdtempSync(path.join(tmpDir, 'dump-'));
    const localPath = path.join(dir, name);
    fs.writeFileSync(localPath, bytes);
    return { localPath, sha256: sha256(bytes) };
  }

  function sha256(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
  }

  async function readBack(key: string, versionId?: string): Promise<string> {
    const response = await s3Call(() => reader.send(new GetObjectCommand({
      Bucket: env.OFFSITE_S3_BUCKET,
      Key: key,
      VersionId: versionId,
    })));
    return sha256(await s3Call(() => response.Body!.transformToByteArray()));
  }

  /** Every version stored under exactly this key, newest first. */
  async function versionsOf(key: string): Promise<ObjectVersion[]> {
    const response = await s3Call(() => reader.send(new ListObjectVersionsCommand({
      Bucket: env.OFFSITE_S3_BUCKET,
      Prefix: key,
    })));
    return (response.Versions ?? []).filter((version) => version.Key === key);
  }

  function failureLogs(): Record<string, unknown>[] {
    return logCalls
      .filter((call) => call[0] === 'error' && call[2] === FAILURE_MESSAGE)
      .map((call) => call[1] as Record<string, unknown>);
  }

  beforeAll(async () => {
    const missing = REQUIRED_VARIABLES.filter((name) => !process.env[name]);
    if (missing.length > 0) {
      throw new Error(
        `Missing variables: ${missing.join(', ')}. Run the suite through `
        + 'src/server/housekeeping/test/offsite-s3/setup.sh.',
      );
    }
    env = Object.fromEntries(REQUIRED_VARIABLES.map((name) => [name, process.env[name]!])) as typeof env;
    if (!PROVIDERS.includes(env.OFFSITE_S3_PROVIDER)) {
      throw new Error(`OFFSITE_S3_PROVIDER must be one of: ${PROVIDERS.join(', ')}.`);
    }

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offsite-s3-suite-'));
    reader = await s3Call(() => new S3Client(buildClientConfig(settingsFor('READER'))));
    writer = await s3Call(() => new S3Client(buildClientConfig(settingsFor('WRITER'))));

    // The bucket must be set up as the guide recommends before any case
    // means anything: compliance-mode Object Lock with a default retention.
    const lock = await s3Call(() => reader.send(new GetObjectLockConfigurationCommand({
      Bucket: env.OFFSITE_S3_BUCKET,
    })));
    expect(lock.ObjectLockConfiguration?.ObjectLockEnabled).toBe('Enabled');
    expect(lock.ObjectLockConfiguration?.Rule?.DefaultRetention?.Mode).toBe('COMPLIANCE');
  });

  afterAll(() => {
    reader?.destroy();
    writer?.destroy();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('should store a copy that reads back byte-identical', async () => {
    const dump = syntheticDump();
    const key = DEFAULT_OFFSITE_KEY_PREFIX + path.basename(dump.localPath);

    expect(await copier('WRITER').copy(dump.localPath)).toBe(true);

    expect(await readBack(key)).toBe(dump.sha256);
    const [version] = await versionsOf(key);
    const retention = await s3Call(() => reader.send(new GetObjectRetentionCommand({
      Bucket: env.OFFSITE_S3_BUCKET,
      Key: key,
      VersionId: version.VersionId,
    })));
    expect(retention.Retention?.Mode).toBe('COMPLIANCE');
  });

  it('should keep both versions when a name is copied twice', async () => {
    const name = uniqueName();
    const first = syntheticDump(name);
    const second = syntheticDump(name);
    const key = DEFAULT_OFFSITE_KEY_PREFIX + name;
    const service = copier('WRITER');

    expect(await service.copy(first.localPath)).toBe(true);
    expect(await service.copy(second.localPath)).toBe(true);

    const versions = await versionsOf(key);
    expect(versions).toHaveLength(2);
    // Newest first: the second upload is the current version, the first is kept.
    expect(versions[0].IsLatest).toBe(true);
    expect(await readBack(key, versions[0].VersionId)).toBe(second.sha256);
    expect(await readBack(key, versions[1].VersionId)).toBe(first.sha256);
  });

  it('should not let the server\'s key read, list or delete', async () => {
    const dump = syntheticDump();
    const key = DEFAULT_OFFSITE_KEY_PREFIX + path.basename(dump.localPath);
    expect(await copier('WRITER').copy(dump.localPath)).toBe(true);
    const [original] = await versionsOf(key);
    const denied = { code: 'AccessDenied', httpStatus: 403 };

    expect(await probe(() => writer.send(new GetObjectCommand({ Bucket: env.OFFSITE_S3_BUCKET, Key: key }))))
      .toEqual(denied);
    expect(await probe(() => writer.send(new ListObjectsV2Command({
      Bucket: env.OFFSITE_S3_BUCKET,
      Prefix: DEFAULT_OFFSITE_KEY_PREFIX,
    })))).toEqual(denied);

    // The versioned delete, and MinIO's unversioned one, target a key that
    // was never written, so no Object Lock retention applies to it and a
    // denial can only come from the key's policy.
    const unwritten = DEFAULT_OFFSITE_KEY_PREFIX + uniqueName();
    if (env.OFFSITE_S3_PROVIDER === 'b2') {
      // On B2, writeFiles, the one capability an upload needs, also lets a key
      // hide a file (the guide says so under "Versioning or Object Lock"). An
      // unversioned DeleteObject is a hide: it succeeds and leaves a hide
      // marker, listed as a delete marker, over the copy's version, which
      // stays in the bucket. Sent at the written key, so the read-back below
      // shows the hide did not touch the copy.
      expect(await probe(() => writer.send(new DeleteObjectCommand({ Bucket: env.OFFSITE_S3_BUCKET, Key: key }))))
        .toEqual({ outcome: 'succeeded' });
      const listing = await s3Call(() => reader.send(new ListObjectVersionsCommand({
        Bucket: env.OFFSITE_S3_BUCKET,
        Prefix: key,
      })));
      expect((listing.DeleteMarkers ?? []).filter((marker) => marker.Key === key).length).toBe(1);
    }
    else {
      expect(await probe(() => writer.send(new DeleteObjectCommand({ Bucket: env.OFFSITE_S3_BUCKET, Key: unwritten }))))
        .toEqual(denied);
    }
    expect(await probe(() => writer.send(new DeleteObjectCommand({
      Bucket: env.OFFSITE_S3_BUCKET,
      Key: unwritten,
      VersionId: randomUUID(),
    })))).toEqual(denied);

    // The copy is still there, unchanged. Read by version, since on B2 the
    // name's current entry is the hide marker.
    expect(await readBack(key, original.VersionId)).toBe(dump.sha256);
  });

  describe('with a key the bucket denies', () => {
    it('should report a denied upload through the failure path', async () => {
      logCalls.length = 0;
      const dump = syntheticDump();

      // writer-a's policy grants only instance-a/, and copies go to pavillion-backups/.
      expect(await copier('WRITER_A').copy(dump.localPath)).toBe(false);

      expect(failureLogs()).toEqual([
        expect.objectContaining({
          filename: path.basename(dump.localPath),
          errorCode: 'AccessDenied',
          httpStatus: 403,
        }),
      ]);
      const logged = JSON.stringify(logCalls);
      expect(logged.includes(env.OFFSITE_S3_WRITER_A_ACCESS_KEY)).toBe(false);
      expect(logged.includes(env.OFFSITE_S3_WRITER_A_SECRET_KEY)).toBe(false);
      // A 403 that still wrote would leave a version behind.
      expect((await versionsOf(DEFAULT_OFFSITE_KEY_PREFIX + path.basename(dump.localPath))).length).toBe(0);
    });

    it('should still report the local backup complete when its copy is denied', async () => {
      logCalls.length = 0;
      const sandbox = sinon.createSandbox();
      onTestFinished(() => sandbox.restore());
      const backupDir = fs.mkdtempSync(path.join(tmpDir, 'backups-'));
      const realGet = config.get.bind(config);
      sandbox.stub(config, 'get').callsFake((key: any) =>
        key === 'housekeeping.backup.path' ? backupDir : realGet(key));

      const service = new BackupService(copier('WRITER_A'));
      // The dump step is stubbed as backup.test.ts stubs it: pg_dump is never
      // run, and the "dump" is a synthetic file placed where pg_dump would write.
      const dump = syntheticDump();
      vi.spyOn(service as any, 'buildPgDumpArgs').mockImplementation((outputPath: unknown) => ({
        file: 'pg_dump',
        args: ['-f', outputPath],
        env: {},
      }));
      vi.spyOn(service as any, 'executeCommand').mockImplementation(async (_file: unknown, args: unknown) => {
        fs.copyFileSync(dump.localPath, (args as string[])[1]);
      });

      const metadata = await service.createBackup('manual');

      expect(metadata.verified).toBe(true);
      expect(BackupEntity.create).toHaveBeenCalledWith(expect.objectContaining({ id: metadata.id, verified: true }));
      expect(fs.existsSync(path.join(backupDir, metadata.filename))).toBe(true);
      // The copy was attempted against the server and refused.
      expect(failureLogs()).toEqual([
        expect.objectContaining({ filename: metadata.filename, errorCode: 'AccessDenied', httpStatus: 403 }),
      ]);
      expect((await versionsOf(DEFAULT_OFFSITE_KEY_PREFIX + metadata.filename)).length).toBe(0);
    });
  });

  describe('with instances sharing one bucket', () => {
    it('should keep each instance\'s copy under its own prefix', async () => {
      const name = uniqueName();
      const dumpA = syntheticDump(name);
      const dumpB = syntheticDump(name);

      expect(await copier('WRITER_A', 'instance-a/').copy(dumpA.localPath)).toBe(true);
      expect(await copier('WRITER_B', 'instance-b/').copy(dumpB.localPath)).toBe(true);

      expect(await readBack(`instance-a/${name}`)).toBe(dumpA.sha256);
      expect(await readBack(`instance-b/${name}`)).toBe(dumpB.sha256);
    });

    it('should confine an instance\'s key to its prefix', async () => {
      logCalls.length = 0;
      const dump = syntheticDump();
      const name = path.basename(dump.localPath);

      expect(await copier('WRITER_A', 'instance-b/').copy(dump.localPath)).toBe(false);

      expect(failureLogs()).toEqual([
        expect.objectContaining({ filename: name, errorCode: 'AccessDenied', httpStatus: 403 }),
      ]);
      expect((await versionsOf(`instance-b/${name}`)).length).toBe(0);
    });

    it('should write under the default prefix when none is set', async () => {
      const dump = syntheticDump();

      expect(await copier('WRITER').copy(dump.localPath)).toBe(true);

      // The literal, not the constant: existing instances' key policies and
      // expiry rules name this prefix, so changing the default must fail here.
      expect(await readBack(`pavillion-backups/${path.basename(dump.localPath)}`)).toBe(dump.sha256);
    });

    // Why the guide forbids nesting one instance's prefix inside another's:
    // the outer instance's key reaches the inner one's copies, and no instance
    // can see another's prefix to refuse it.
    it('should let a key for one prefix write under a nested one', async () => {
      const dump = syntheticDump();

      expect(await copier('WRITER_A', 'instance-a/sub/').copy(dump.localPath)).toBe(true);

      expect(await readBack(`instance-a/sub/${path.basename(dump.localPath)}`)).toBe(dump.sha256);
    });
  });
});
