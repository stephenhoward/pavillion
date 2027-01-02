/**
 * ICS sync orchestrator.
 *
 * Ties together the fetcher (pv-1qcp.1.7), mapper (pv-1qcp.2.2), DNS verifier
 * state check (pv-1qcp.1.9), and EventService originator context (pv-1qcp.2.3)
 * to run a complete "Sync now" cycle for an import source.
 *
 * The pipeline is the sole convergence point for ICS import: nobody else
 * persists events derived from an ICS feed. Per consistency-advisor +
 * architecture-advisor, every event write MUST go through `EventService.createEvent`
 * or `EventService.updateEvent` — bypassing them would silently drop event-bus
 * emissions (federation, media reconciliation, event instance refresh, ...).
 *
 * Pipeline (high-level):
 *
 *   1. Load source. Verify state is `verified` (or `expired` within the
 *      14-day grace window). Otherwise fail with a sanitized error.
 *   2. Rate limit: per-source 4 Sync-Now per hour (in-memory sliding
 *      window).
 *   3. Fetch via pv-1qcp.1.7 fetcher (conditional GET with stored ETag).
 *   4. 304 Not Modified or unchanged content-hash → record `no_changes`
 *      run, update `last_fetched_at`, return.
 *   5. Parse VCALENDAR via `node-ical`. Extract VEVENTs.
 *   6. Open transaction.
 *   7. For each VEVENT not marked CLASS:PRIVATE or CONFIDENTIAL (a marked one
 *      is left out; an event imported from it earlier is not touched):
 *      - Map to Pavillion shape via the mapper.
 *      - Dedup by `(import_source_id, external_uid, external_recurrence_id ?? '')`.
 *      - Dispatch: NEW → create; EXISTS+locally_edited → source_last_seen_at only;
 *        EXISTS+newer → update; EXISTS+unchanged → source_last_seen_at only.
 *      - Every create/update uses `EventService.{createEvent,updateEvent}` with
 *        context `{source: 'import'}` so event-bus emissions still fire.
 *   8. Disappeared events are left untouched (keep-on-disappearance policy).
 *   9. Update source bookkeeping (etag, content_hash, last_fetched_at, last_status).
 *   10. Commit transaction.
 *   11. Record an ImportRun row.
 *   12. On fetch/parse errors: rollback event writes, then record a
 *       separate-transaction ImportRun row so the run history survives.
 *
 * Recording any run, whatever its outcome, trims the source's history to the
 * {@link IMPORT_RUN_RETENTION} newest.
 *
 * @see bead pv-1qcp.2.4
 * @see epic pv-1qcp DESIGN
 */

import type MediaInterface from '@/server/media/interface';
import type { CalendarResponse, VEvent } from 'node-ical';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { DateTime } from 'luxon';
import config from 'config';
import type { Transaction } from 'sequelize';

const nodeRequire = createRequire(import.meta.url);

import { Account } from '@/common/model/account';
import {
  MediaFileTooLargeError,
  MediaInvalidTypeError,
  MediaStorageError,
} from '@/common/exceptions/media';
import { CalendarEvent, type UrlPrompt } from '@/common/model/events';
import {
  ImportSourceFetchError,
  ImportSourceParseError,
  ImportSourceFileTooManyEventsError,
  ImportSourceNotFoundError,
  ImportSourceNotVerifiedError,
  ImportSourceSsrfBlockedError,
  ImportSourceVerifyRateLimitError,
} from '@/common/exceptions/import';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import { EventEntity } from '@/server/calendar/entity/event';
import { EventImportOriginEntity } from '@/server/calendar/entity/event_import_origin';
import { ImportSourceEntity } from '@/server/calendar/entity/import_source';
import { ImportRunEntity, type ImportRunOutcome } from '@/server/calendar/entity/import_run';
import type CalendarService from '@/server/calendar/service/calendar';
import EventService from '@/server/calendar/service/events';
import { Fetcher, createImageFetchPolicy, type FetcherResult } from '@/server/calendar/service/import/fetcher';
import { verificationAllowsSync } from '@/common/model/import_source';
import {
  mapVEvent,
  externalIdentity,
  isMarkedNotPublic,
  overridesOf,
  type MapperOutput,
} from '@/server/calendar/service/import/mapper';
import db from '@/server/common/entity/db';
import { type DispatchTally, trackDispatch } from '@/server/common/helper/emit-after-tx';
import { createLogger } from '@/server/common/helper/logger';
import {
  SyncRateLimiter,
  SYNC_PER_SOURCE_HOURLY_LIMIT,
} from '@/server/common/helper/rate-limiter';

const logger = createLogger('calendar.import.sync');

// Re-export the limiter and its hourly cap so existing call sites (tests,
// API wiring) keep importing from the sync orchestrator while the
// implementation lives in the shared common helper. The AP follow-backfill
// worker (pv-wy2u.2.4) imports the limiter directly from
// `@/server/common/helper/rate-limiter`.
export { SyncRateLimiter, SYNC_PER_SOURCE_HOURLY_LIMIT };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Retention cap for ImportRun rows per source. */
export const IMPORT_RUN_RETENTION = 50;

/** Most distinct image URLs one run attempts to fetch. */
export const MAX_IMAGES_PER_RUN = 200;

/** Most image bytes one run receives before it stops fetching (256 MiB). */
export const MAX_IMAGE_BYTES_PER_RUN = 256 * 1024 * 1024;

/**
 * Why an image was not imported. A closed set: it is the only description of
 * a failure that reaches the logs, so no error text, URL or header value does.
 */
export type ImageImportFailureReason =
  | 'ssrf_blocked'
  | 'fetch_error'
  | 'disallowed_content_type'
  | 'too_large'
  | 'invalid_type'
  | 'storage_error';

/** Per-run image phase counts. */
export interface ImageCounts {
  /** Distinct image URLs stored through Media. */
  imported: number;
  /** Distinct image URLs whose fetch or storage failed. */
  failed: number;
  /** Distinct image URLs not attempted because a per-run budget ran out. */
  skippedBudget: number;
}

/** Fallback when the configured acquire timeout is unusable; matches config/default.yaml. */
const DEFAULT_POOL_ACQUIRE_MS = 30_000;

/**
 * Ceiling on the settle wait. Five minutes is far beyond any sane pool acquire
 * timeout plus listener work, and sits well below setTimeout's 2^31-1 ms limit,
 * past which Node clamps the timer to 1 ms.
 */
const MAX_DISPATCH_SETTLE_MS = 5 * 60_000;

/**
 * How long an import waits, after its transaction commits, for the listeners
 * of the domain events it emitted.
 *
 * A listener that needs a database connection can wait up to the pool's
 * acquire timeout for one before it fails, so the wait covers that plus 15
 * seconds for the listener's own work. Read per call so the configured value
 * is the one in force.
 *
 * @returns Milliseconds to wait before reporting unsettled emissions
 */
export function dispatchSettleMs(): number {
  // Coerce: an environment-mapped value arrives as a string, and `'30000' + n`
  // would concatenate into a delay setTimeout clamps to 1 ms.
  // A negative value is kept, floored at zero: the integration tests shorten
  // the bound through this read.
  const configured = Number(config.get<unknown>('database.pool.acquire'));
  const acquire = Number.isFinite(configured) ? configured : DEFAULT_POOL_ACQUIRE_MS;
  return Math.min(Math.max(acquire + 15_000, 0), MAX_DISPATCH_SETTLE_MS);
}

/**
 * Waits, bounded by {@link dispatchSettleMs}, for the listeners of a committed
 * import transaction's domain events, and returns how many emissions did not
 * complete. Call only once the transaction has committed: a rolled-back
 * transaction never dispatches, so its tally would wait out the deadline.
 *
 * A non-zero count is logged with the import's ids and nothing else — no event
 * name, payload or ICS-derived field. The tally's late-settle line carries the
 * same two ids, so the two lines match by id.
 *
 * @param tally - The committed transaction's tally ({@link trackDispatch})
 * @param ids - The import source and its calendar, for the log line
 * @returns Count of emissions with a failed or unsettled listener
 */
export async function settleImportDispatch(
  tally: DispatchTally,
  ids: { importSourceId: string; calendarId: string },
): Promise<number> {
  const incomplete = await tally.settled(dispatchSettleMs(), {
    importSourceId: ids.importSourceId,
    calendarId: ids.calendarId,
  });
  if (incomplete > 0) {
    logger.warn(
      { importSourceId: ids.importSourceId, calendarId: ids.calendarId, eventsDispatchIncomplete: incomplete },
      'ics.sync.dispatch_incomplete',
    );
  }
  return incomplete;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Summary of a completed sync run. Returned to callers for display/diagnostics.
 * The shape mirrors the ImportRun row written to the DB.
 */
export interface SyncResult {
  /** The ImportRun UUID (also persisted). */
  runId: string;
  /** Wall-clock time at which the run began (matches the ImportRun row's `started_at`). */
  startedAt: Date;
  /** Terminal outcome for the run. */
  outcome: ImportRunOutcome;
  /** New events created via EventService.createEvent. */
  eventsCreated: number;
  /** Existing events updated via EventService.updateEvent. */
  eventsUpdated: number;
  /** Existing events skipped because `locally_edited` is true. */
  eventsSkippedLocallyEdited: number;
  /**
   * Events that exist on this source but were absent from the feed on this run.
   * Kept-on-disappearance: they are preserved, but their `source_last_seen_at`
   * is left untouched so a later UI can flag them.
   */
  eventsDisappeared: number;
  /**
   * Calendar-wide dedup only: uploaded events that matched an origin owned by a
   * URL-sync source. Skipped untouched — updating a sync-owned event would be
   * silently reverted at the next sync, and stealing its origin would make the
   * sync source re-create the event as a duplicate. `recordRun` always populates
   * this (0 on the per-source path); optional so the field is additive for
   * existing `SyncResult` literals.
   */
  eventsSkippedSyncManaged?: number;
  /**
   * Calendar-wide dedup only: uploaded events that matched an origin flagged
   * `locally_edited`. Skipped to preserve manual edits (mirror sync semantics).
   * `recordRun` always populates this (0 on the per-source path); optional so
   * the field is additive for existing `SyncResult` literals.
   */
  eventsPreservedLocalEdits?: number;
  /**
   * Calendar-wide dedup only: uploaded events that matched a file-owned origin
   * whose source fingerprint equals the incoming one. Not rewritten and not
   * federated; only provenance is re-pointed. `recordRun` always populates this
   * (0 on the per-source path); optional so the field is additive for existing
   * `SyncResult` literals.
   */
  eventsUnchanged?: number;
  /**
   * Calendar-wide dedup only: origin rows passed over because an uploaded event
   * matched a (uid, recurrence) key held by more than one non-uploading source.
   * The earliest-created row (then smaller id) is kept. Overlays events already
   * counted in another bucket; do not add it to totals. `recordRun` always
   * populates this (0 on the per-source path); optional so the field is
   * additive for existing `SyncResult` literals.
   */
  duplicateOriginsSkipped?: number;
  /**
   * Calendar-wide dedup only: per-event detail for the sync-managed skips,
   * carrying the owning URL source's `url` so the run summary can name which
   * sync feed owns each skipped event. `recordRun` always populates this (empty
   * on the per-source path); optional so the field is additive for existing
   * `SyncResult` literals.
   */
  skippedSyncManagedDetails?: Array<{ externalUid: string; sourceUrl: string | null }>;
  /**
   * Domain events emitted by this run's committed writes whose listeners did
   * not all complete within {@link dispatchSettleMs}: a listener failed, or had
   * not settled at the deadline. Always numeric; 0 when nothing was written,
   * when the run rolled back, and from {@link SyncService.processIcsBuffer}
   * when the caller owns the transaction (that caller fills it after commit).
   */
  eventsDispatchIncomplete: number;
  /**
   * Image phase counts. `recordRun` always populates this (zeros when the run
   * fetched no images, or failed or rolled back before any was attached);
   * optional so the field is additive for existing `SyncResult` literals.
   */
  images?: ImageCounts;
  /** Sanitized error message. Only populated on non-success outcomes. */
  errorMessage: string | null;
}

/**
 * Input to `SyncService.syncSource`.
 *
 * `account` is the requester — currently used only for logging / future
 * authorization checks. Per pipeline contract the actual ownership check is
 * performed by the API layer (pv-1qcp.1.5) before dispatching into sync.
 */
export interface SyncInput {
  account: Account;
  importSourceId: string;
}

/**
 * Input to {@link SyncService.processIcsBuffer}.
 *
 * Covers pipeline steps 5–12 (parse → map → dedup → create/update dispatch →
 * source bookkeeping → record ImportRun). The fetch phase (steps 1–4)
 * and its fetch-outcome bookkeeping stay in {@link SyncService.syncSource}; any
 * fetch-derived source updates are handed down via {@link fetchBookkeeping} and
 * applied only inside the successful transaction (step 9) so a parse failure
 * never clobbers the stored etag/content-hash.
 */
export interface ProcessIcsOptions {
  /**
   * Dedup strategy. `'source'` dedups by `(import_source_id, external_uid,
   * external_recurrence_id)` — the URL-sync model. `'calendar'` dedups
   * calendar-wide: every `event_import_origin` row on the calendar (joined
   * through `import_source.calendar_id`), keyed on `(external_uid,
   * external_recurrence_id)` and tagged with the owning source's `source_type`.
   * The calendar scope is the file-upload refresh model (pv-84da.1.3): a
   * re-uploaded export updates matched events in place instead of duplicating.
   */
  dedupScope: 'source' | 'calendar';
  /** Requester identity threaded into EventService create/update writes. */
  account: Account;
  /** Wall-clock time the enclosing run began (preserved on SyncResult.startedAt). */
  startedAt: Date;
  /**
   * Optional ceiling on the number of VEVENTs accepted from the parsed file.
   * When set and the extracted VEVENT count exceeds it, the run throws
   * {@link ImportSourceFileTooManyEventsError} AFTER extraction but BEFORE the
   * create loop, so no events are written (and, on the file path, the enclosing
   * transaction's source row rolls back). A DoS bound for the FILE intake path
   * only — the URL-sync path omits this so its fetch/parse behavior is
   * unchanged.
   */
  maxEvents?: number;
  /**
   * Fetch-derived source bookkeeping applied inside the successful transaction
   * (step 9). Supplied by the URL-sync fetch path; the file-upload path
   * (pv-84da.1.4) omits it or supplies its own.
   */
  fetchBookkeeping?: {
    etag?: string | null;
    contentHash: string | null;
  };
}

/**
 * What the write phase does with one mapped VEVENT, decided by
 * {@link decideDispatch}. The write loop and any later phase that needs to know
 * which events will be created or updated both consume this, so they cannot
 * disagree.
 *
 * - `create` — no existing origin: create the event and its origin.
 * - `update` — rewrite the existing event (per-source: the feed is newer;
 *   calendar scope: the match is file-owned).
 * - `touch` — per-source: nothing newer; refresh the origin's last-seen only.
 * - `skip_locally_edited` — per-source: the event was edited locally; refresh
 *   last-seen and count it.
 * - `preserved_local_edit` — calendar scope: the match was edited locally; skip
 *   untouched and count it.
 * - `unchanged` — calendar scope: file-owned match with an equal fingerprint;
 *   re-point provenance without rewriting the event.
 * - `skipped_sync_managed` — calendar scope: the match is owned by a URL sync
 *   source; skip untouched.
 */
export type DispatchDecision =
  | 'create'
  | 'update'
  | 'touch'
  | 'skip_locally_edited'
  | 'preserved_local_edit'
  | 'unchanged'
  | 'skipped_sync_managed';

/** The fields of an existing origin row that {@link decideDispatch} reads. */
export type ExistingOriginFacts = Pick<
  EventImportOriginEntity,
  'locally_edited' | 'source_fingerprint' | 'source_last_modified'
> & {
  importSource?: Pick<ImportSourceEntity, 'source_type'> | null;
};

/** One mapped VEVENT with its matched origin and dispatch decision. */
export interface PreparedItem {
  mapped: MapperOutput;
  existingOrigin: EventImportOriginEntity | undefined;
  decision: DispatchDecision;
  /** Origin rows passed over for this key (calendar scope duplicates). */
  duplicateOriginsSkipped: number;
}

/** Items with the keys derived from them, as one decision pass produces them. */
interface DecidedItems {
  items: PreparedItem[];
  seenKeys: Set<string>;
  existingKeys: string[];
}

/**
 * Result of {@link SyncService.prepareIcs}.
 *
 * `parse_error` and `failed` carry a failure to the write phase so it is
 * recorded with the semantics it had when the whole run was transactional.
 */
export type PreparedIcs =
  | { kind: 'parse_error'; errorMessage: string }
  | { kind: 'failed'; error: unknown }
  | {
    kind: 'ready';
    items: PreparedItem[];
    seenKeys: Set<string>;
    /** Dedup keys of the existing origin rows loaded for the scope. */
    existingKeys: string[];
    parseErrorCount: number;
    firstErrorMessage: string | null;
    /** VEVENTs left out because they are marked private or confidential. */
    skippedNotPublic: number;
    /** Stored media id for each image URL fetched in the prepare phase. */
    mediaIdByImageUrl: Map<string, string>;
    /** Image phase counts for the run. */
    images: ImageCounts;
  };

// ---------------------------------------------------------------------------
// SyncService
// ---------------------------------------------------------------------------

/**
 * Minimal parser contract so tests can inject deterministic parser output
 * without hand-rolling ICS strings.
 */
export type IcsParseFn = (body: string) => CalendarResponse;

export interface SyncDependencies {
  eventService: EventService;
  /**
   * Optional CalendarService used to resolve a calendar's primary language
   * when mapping VEVENTs. When omitted, the orchestrator falls back to a
   * direct CalendarEntity lookup via `findByPk(calendarId, { attributes:
   * ['languages'] })`. Providing this explicitly is the preferred production
   * wiring (see CalendarInterface.createSyncService); the fallback exists
   * purely to keep the service testable without stubbing a CalendarService
   * instance.
   */
  calendarService?: CalendarService;
  fetcher?: Fetcher;
  rateLimiter?: SyncRateLimiter;
  parseICS?: IcsParseFn;
  /**
   * Optional MediaInterface for cross-domain media access. Injected after
   * construction via {@link SyncService.setMediaInterface} on the shared
   * instance, because the Media domain does not exist yet when it is built.
   */
  mediaInterface?: MediaInterface;
  /** Override of `Date.now()` for tests. */
  now?: () => Date;
}

class SyncService {
  private readonly eventService: EventService;
  private readonly calendarService: CalendarService | undefined;
  private readonly fetcher: Fetcher;
  private readonly rateLimiter: SyncRateLimiter;
  private readonly parseICS: IcsParseFn;
  private readonly nowFn: () => Date;
  private mediaInterface: MediaInterface | undefined;

  constructor(deps: SyncDependencies) {
    this.eventService = deps.eventService;
    this.mediaInterface = deps.mediaInterface;
    this.calendarService = deps.calendarService;
    this.fetcher = deps.fetcher ?? new Fetcher();
    this.rateLimiter = deps.rateLimiter ?? new SyncRateLimiter();
    // Defer node-ical import until the first parse call. The module pulls in
    // a Temporal polyfill that is expensive in vitest's vmThreads pool; tests
    // that inject their own `parseICS` never pay that cost.
    this.parseICS = deps.parseICS ?? ((body: string) => {
      const icalMod = nodeRequire('node-ical') as typeof import('node-ical');
      return icalMod.sync.parseICS(body);
    });
    this.nowFn = deps.now ?? (() => new Date());
  }

  /**
   * Injects MediaInterface after construction, replacing any value passed to
   * the constructor.
   *
   * @param mediaInterface - The MediaInterface instance from the media domain
   */
  setMediaInterface(mediaInterface: MediaInterface): void {
    this.mediaInterface = mediaInterface;
  }

  /**
   * Run one Sync Now cycle for the given import source.
   *
   * Never throws for "expected" failure cases — the outcome is always
   * captured in a persisted ImportRun row and returned. Only catastrophic
   * infrastructure failures (DB unavailable) propagate.
   *
   * Throws:
   *  - {@link ImportSourceNotFoundError} — source does not exist
   *  - {@link ImportSourceVerifyRateLimitError} — per-source hourly cap hit
   *  - {@link ImportSourceNotVerifiedError} — source state blocks sync
   */
  async syncSource(input: SyncInput): Promise<SyncResult> {
    const { importSourceId } = input;

    const sourceEntity = await ImportSourceEntity.findByPk(importSourceId);
    if (!sourceEntity) {
      throw new ImportSourceNotFoundError();
    }

    this.assertVerifiedForSync(sourceEntity);

    // URL-sync invariant. syncSource fetches the feed over the network, so it
    // is only meaningful for 'url' sources — which the design guarantees carry
    // a non-null url at the service layer even though migration 0039 relaxed
    // the column to nullable for the 'file' variant (0039 doc comment: "URL
    // sources continue to carry a non-null url (enforced at the service layer,
    // since the column can no longer enforce it for both variants)"). Enforce
    // that guarantee here so the fetch phase can rely on a non-null url. A
    // 'file' source — or a 'url' source with a null url, which must never
    // happen — fails loud rather than silently fetching an undefined URL.
    if (sourceEntity.source_type !== 'url' || !sourceEntity.url) {
      throw new Error(
        `syncSource: import source ${importSourceId} is not a syncable url source `
        + `(source_type=${sourceEntity.source_type}, hasUrl=${sourceEntity.url != null})`,
      );
    }
    const sourceUrl = sourceEntity.url;

    if (!this.rateLimiter.tryAcquire(importSourceId, this.nowFn().getTime())) {
      throw new ImportSourceVerifyRateLimitError();
    }

    const startedAt = this.nowFn();

    // --- Fetch phase (outside transaction — no DB writes yet) -----------
    let fetchResult: FetcherResult;
    try {
      fetchResult = await this.fetcher.fetch({
        url: sourceUrl,
        importSourceId,
        etag: sourceEntity.etag ?? undefined,
      });
    }
    catch (err) {
      const outcome: ImportRunOutcome = err instanceof ImportSourceSsrfBlockedError
        ? 'ssrf_blocked'
        : 'fetch_error';
      const message = this.sanitizedErrorMessage(err);
      await this.updateSourceOnFetchFailure(sourceEntity, outcome);
      return this.recordRun({
        sourceId: importSourceId,
        startedAt,
        outcome,
        counts: { created: 0, updated: 0, skippedLocallyEdited: 0, disappeared: 0 },
        errorMessage: message,
      });
    }

    // --- Short-circuit: 304 Not Modified ---------------------------------
    if (fetchResult.outcome === 'not_modified') {
      await this.updateSourceOnFetchOk(sourceEntity, {
        etag: fetchResult.etag ?? sourceEntity.etag,
        contentHash: sourceEntity.content_hash,
      });
      return this.recordRun({
        sourceId: importSourceId,
        startedAt,
        outcome: 'no_changes',
        counts: { created: 0, updated: 0, skippedLocallyEdited: 0, disappeared: 0 },
        errorMessage: null,
      });
    }

    // --- Short-circuit: content hash unchanged ---------------------------
    if (
      sourceEntity.content_hash
      && fetchResult.contentHash === sourceEntity.content_hash
    ) {
      await this.updateSourceOnFetchOk(sourceEntity, {
        etag: fetchResult.etag ?? sourceEntity.etag,
        contentHash: fetchResult.contentHash,
      });
      return this.recordRun({
        sourceId: importSourceId,
        startedAt,
        outcome: 'no_changes',
        counts: { created: 0, updated: 0, skippedLocallyEdited: 0, disappeared: 0 },
        errorMessage: null,
      });
    }

    // --- Hand off to the shared ICS processing pipeline (steps 5–12) -----
    // Fetch-outcome bookkeeping above stays in syncSource. The fetch-derived
    // etag/content-hash are passed down and applied only inside the successful
    // transaction (step 9), preserving the "don't clobber on parse failure"
    // contract.
    return this.processIcsBuffer(
      fetchResult.body,
      sourceEntity,
      {
        dedupScope: 'source',
        account: input.account,
        startedAt,
        fetchBookkeeping: {
          etag: fetchResult.etag,
          contentHash: fetchResult.contentHash,
        },
      },
    );
  }

  /**
   * Run pipeline steps 5–12 over an in-memory ICS buffer: the no-transaction
   * {@link prepareIcs} phase followed by the transactional
   * {@link writePreparedIcs} phase.
   *
   * Extracted from {@link syncSource} so file uploads (pv-84da.1.4) can enter
   * the pipeline after their own intake step instead of a network fetch. The
   * file-upload path calls the two phases itself so that prepare runs before
   * the transaction it owns is opened.
   *
   * Never throws for "expected" failure cases (parse errors, individual write
   * failures) — the outcome is captured in a persisted ImportRun row and
   * returned. Only catastrophic infrastructure failures propagate.
   *
   * @param buffer Raw ICS bytes (utf8-decoded before parsing).
   * @param source The import source these events belong to.
   * @param opts Dedup scope, acting account, run start time, and optional
   *   fetch-derived source bookkeeping.
   * @param tx Optional transaction to enlist the event writes in. When omitted,
   *   a dedicated transaction is opened (the URL-sync path). When supplied, the
   *   caller owns the transaction.
   */
  async processIcsBuffer(
    buffer: Buffer,
    source: ImportSourceEntity,
    opts: ProcessIcsOptions,
    tx?: Transaction,
  ): Promise<SyncResult> {
    const prepared = await this.prepareIcs(
      buffer,
      { importSourceId: source.id, calendarId: source.calendar_id },
      opts,
    );
    return this.writePreparedIcs(prepared, source, opts, tx);
  }

  /**
   * Prepare phase: everything the run can decide without writing and without a
   * transaction open — parse, VEVENT extraction and the `maxEvents` bound,
   * language and X-WR-TIMEZONE lookup, `mapVEvent` per VEVENT, the existing
   * origin load for the dedup scope, and a {@link DispatchDecision} per mapped
   * event. Later work (image fetches) belongs here too, so no database
   * transaction is held across network I/O.
   *
   * Takes only the source's identity, not its entity, because the file-upload
   * path runs this before the source row exists.
   *
   * Throws {@link ImportSourceFileTooManyEventsError} when `opts.maxEvents` is
   * exceeded. Parse failures and failures of the existing-origin read are
   * returned in the result instead, for {@link writePreparedIcs} to record with
   * the same semantics they had when the whole run was transactional.
   *
   * @param buffer Raw ICS bytes (utf8-decoded before parsing).
   * @param target Identity of the source (existing or about to be created).
   * @param opts Dedup scope, the optional VEVENT ceiling, and the acting
   *   account that image uploads are stored as.
   */
  async prepareIcs(
    buffer: Buffer,
    target: { importSourceId: string; calendarId: string },
    opts: Pick<ProcessIcsOptions, 'dedupScope' | 'maxEvents' | 'account'>,
  ): Promise<PreparedIcs> {
    const { calendarId } = target;

    // --- Parse phase (step 5) --------------------------------------------
    let parsed: CalendarResponse;
    try {
      parsed = this.parseICS(buffer.toString('utf8'));
    }
    catch (err) {
      return { kind: 'parse_error', errorMessage: this.sanitizedErrorMessage(err) };
    }

    const vevents = this.extractVevents(parsed);

    // --- VEVENT-count DoS bound (file intake path only) ------------------
    // Enforced after extraction but BEFORE any transaction / event write, so a
    // file whose event count exceeds the ceiling writes nothing. This throw
    // propagates to the caller (it is not carried in the result): on the file
    // path it fires before the transaction opens, so no source row exists. The
    // URL-sync path passes no `maxEvents`, so this is a no-op there.
    if (opts.maxEvents !== undefined && vevents.length > opts.maxEvents) {
      throw new ImportSourceFileTooManyEventsError({
        parsedEvents: vevents.length,
        maxEvents: opts.maxEvents,
      });
    }

    // --- Derive calendar primary language (for mapper) -------------------
    // We only have calendar_id on the source; load the calendar's configured
    // primary language via the event service's already-wired calendarService
    // helper. If unavailable, default to 'en'. This is a best-effort lookup;
    // the mapper only uses it to stamp a language code on content.
    const primaryLanguage = await this.resolveCalendarPrimaryLanguage(calendarId);

    // --- Extract VCALENDAR-level X-WR-TIMEZONE fallback ------------------
    // node-ical surfaces it on `parsed.vcalendar['WR-TIMEZONE']`. The mapper
    // uses this only as the middle step of its TZID → X-WR-TIMEZONE → UTC
    // fallback chain — it has no effect on events whose TZID is already a
    // recognized IANA zone.
    const calendarFallbackTimezone = parsed.vcalendar?.['WR-TIMEZONE'];

    // Map every VEVENT first: mapping is pure, and the image phase needs the
    // mapped events before it can decide what to fetch.
    const mappedEvents: MapperOutput[] = [];
    let parseErrorCount = 0;
    let firstErrorMessage: string | null = null;

    // Keys of VEVENTs marked private or confidential. They are not imported,
    // but they are still in the feed, so they count as seen.
    const notPublicKeys = new Set<string>();
    let skippedNotPublic = 0;

    for (const vevent of vevents) {
      const notPublic = isMarkedNotPublic(vevent);
      // A private series takes its overrides with it, whatever they say.
      const leftOut = notPublic
        ? [vevent, ...overridesOf(vevent)]
        : overridesOf(vevent).filter(isMarkedNotPublic);
      for (const item of leftOut) {
        const identity = externalIdentity(item);
        notPublicKeys.add(dedupKey(identity.external_uid, identity.external_recurrence_id));
      }
      if (notPublic) {
        skippedNotPublic++;
        continue;
      }

      try {
        mappedEvents.push(mapVEvent({
          vevent,
          calendarPrimaryLanguage: primaryLanguage,
          calendarFallbackTimezone,
        }));
      }
      catch (err) {
        parseErrorCount++;
        if (!firstErrorMessage) {
          firstErrorMessage = this.sanitizedErrorMessage(err);
        }
      }
    }

    // The origin read runs outside the write transaction and takes no locks,
    // so two imports of the same source can interleave between this read and
    // the write phase, each deciding against origin rows the other is about to
    // change. Nothing serialises them: SyncRateLimiter is a per-process
    // sliding window, not a lock, and file uploads bypass it. The race
    // predates the prepare/write split and is accepted at the size it had.
    //
    // Image fetches stretch the time between a read and the write phase from
    // milliseconds to minutes, so when at least one fetch was attempted the
    // origins are read and the dispatch re-decided once more, after the image
    // phase, and the second result is the one the write phase follows. Runs
    // with no image candidates, or no MediaInterface, read once. An event
    // whose decision flips to create or update between the two reads is
    // written without an image; a fetched image whose event flips away is left
    // unattached. Both are accepted.
    let decided: DecidedItems;
    try {
      decided = this.decideItems(mappedEvents, await this.loadExistingOrigins(target, opts.dedupScope), opts.dedupScope, notPublicKeys);
    }
    catch (error) {
      return { kind: 'failed', error };
    }

    const imagePhase = await this.fetchImages(decided.items, target, opts.account);
    if (imagePhase.attempted) {
      try {
        decided = this.decideItems(mappedEvents, await this.loadExistingOrigins(target, opts.dedupScope), opts.dedupScope, notPublicKeys);
      }
      catch (error) {
        return { kind: 'failed', error };
      }
    }

    return {
      kind: 'ready',
      items: decided.items,
      seenKeys: decided.seenKeys,
      existingKeys: decided.existingKeys,
      parseErrorCount,
      firstErrorMessage,
      skippedNotPublic,
      mediaIdByImageUrl: imagePhase.mediaIdByImageUrl,
      images: imagePhase.images,
    };
  }

  /**
   * Load the existing origin rows (with eager-joined event) keyed on the dedup
   * tuple. The join is resolved via EventImportOriginEntity's @BelongsTo on the
   * child side; EventEntity deliberately has no reciprocal @HasOne (parent
   * stays unaware — see epic DESIGN).
   *
   * Scope selects the breadth of the dedup map:
   *  - 'source'   → rows owned by this source only (URL-sync model).
   *  - 'calendar' → every origin row on the calendar, joined through
   *                 import_source.calendar_id and tagged (via the
   *                 eager-joined ImportSourceEntity) with the owning
   *                 source's type + url so the match rules can branch on
   *                 who owns each event (file upload refresh model).
   */
  private async loadExistingOrigins(
    target: { importSourceId: string; calendarId: string },
    dedupScope: ProcessIcsOptions['dedupScope'],
  ): Promise<{
    existingByKey: Map<string, EventImportOriginEntity>;
    duplicateOriginsByKey: Map<string, number>;
  }> {
    const { importSourceId, calendarId } = target;
    const existingByKey = new Map<string, EventImportOriginEntity>();
    // Origin rows passed over per key because two non-uploading sources collided.
    const duplicateOriginsByKey = new Map<string, number>();

    if (dedupScope === 'calendar') {
      const existing = await EventImportOriginEntity.findAll({
        include: [
          { model: EventEntity, required: false },
          {
            model: ImportSourceEntity,
            required: true,
            where: { calendar_id: calendarId },
          },
        ],
      });
      for (const origin of existing) {
        const key = dedupKey(origin.external_uid, origin.external_recurrence_id);
        const current = existingByKey.get(key);
        if (!current) {
          existingByKey.set(key, origin);
          continue;
        }
        // Two origin rows on the calendar share this (uid, recurrence) — the
        // DB allows it (the unique index is per-source). Prefer the row
        // already owned by the uploading source. Re-pointing that row to
        // itself is a no-op, so this sidesteps the
        // (import_source_id, external_uid, recurrence) unique-index
        // collision that would fire if we instead re-pointed a foreign
        // source's row into a slot the uploading source already occupies.
        if (origin.import_source_id === importSourceId
          && current.import_source_id !== importSourceId) {
          existingByKey.set(key, origin);
          duplicateOriginsByKey.delete(key);
        }
        else if (origin.import_source_id !== importSourceId
          && current.import_source_id !== importSourceId) {
          // Two foreign sources: keep the earliest-created row so the
          // winner does not depend on database row order.
          duplicateOriginsByKey.set(key, (duplicateOriginsByKey.get(key) ?? 0) + 1);
          if (isEarlierOrigin(origin, current)) {
            existingByKey.set(key, origin);
          }
        }
      }
    }
    else {
      const existing = await EventImportOriginEntity.findAll({
        where: { import_source_id: importSourceId },
        include: [{ model: EventEntity, required: false }],
      });
      for (const origin of existing) {
        existingByKey.set(dedupKey(origin.external_uid, origin.external_recurrence_id), origin);
      }
    }

    return { existingByKey, duplicateOriginsByKey };
  }

  /** Match each mapped event to its origin row and decide its dispatch. */
  private decideItems(
    mappedEvents: MapperOutput[],
    loaded: {
      existingByKey: Map<string, EventImportOriginEntity>;
      duplicateOriginsByKey: Map<string, number>;
    },
    dedupScope: ProcessIcsOptions['dedupScope'],
    notPublicKeys: Set<string>,
  ): DecidedItems {
    const { existingByKey } = loaded;
    // Consumed per key below; copied so a second decision pass starts clean.
    const duplicateOriginsByKey = new Map(loaded.duplicateOriginsByKey);
    const items: PreparedItem[] = [];
    const seenKeys = new Set<string>(notPublicKeys);

    for (const mapped of mappedEvents) {
      const key = dedupKey(mapped.external_uid, mapped.external_recurrence_id ?? null);
      seenKeys.add(key);

      const existingOrigin = existingByKey.get(key);
      const passedOver = duplicateOriginsByKey.get(key) ?? 0;
      duplicateOriginsByKey.delete(key);
      items.push({
        mapped,
        existingOrigin,
        decision: decideDispatch(mapped, existingOrigin, dedupScope),
        duplicateOriginsSkipped: passedOver,
      });
    }

    return { items, seenKeys, existingKeys: [...existingByKey.keys()] };
  }

  /**
   * Image phase: fetch and store the cover image of every event about to be
   * created or updated, so the write phase can attach it. Runs with no
   * transaction open.
   *
   * Candidates are the distinct `image_url` values of `create` and `update`
   * items, in item order; each is fetched at most once per run, sequentially.
   * Two per-run budgets bound the work ({@link MAX_IMAGES_PER_RUN} attempts,
   * {@link MAX_IMAGE_BYTES_PER_RUN} bytes received); URLs left when one is
   * spent are counted as skipped, not failed. Every failure is non-fatal and
   * logs only the source id, the image host and a closed-set reason: never the
   * error, which can embed the URL, and never the URL's path or query, which
   * may carry a signed token.
   */
  private async fetchImages(
    items: PreparedItem[],
    target: { importSourceId: string; calendarId: string },
    account: Account,
  ): Promise<{ mediaIdByImageUrl: Map<string, string>; images: ImageCounts; attempted: boolean }> {
    const { importSourceId, calendarId } = target;
    const mediaIdByImageUrl = new Map<string, string>();
    const images: ImageCounts = { imported: 0, failed: 0, skippedBudget: 0 };

    const candidates = new Set<string>();
    for (const { mapped, decision } of items) {
      if (mapped.image_url && (decision === 'create' || decision === 'update')) {
        candidates.add(mapped.image_url);
      }
    }
    if (candidates.size === 0) {
      return { mediaIdByImageUrl, images, attempted: false };
    }

    const mediaInterface = this.mediaInterface;
    if (!mediaInterface) {
      logger.warn({ importSourceId }, 'ics.image.skipped_no_media_interface');
      return { mediaIdByImageUrl, images, attempted: false };
    }

    const constraints = mediaInterface.getUploadConstraints();
    const policy = createImageFetchPolicy(constraints);
    let attempted = 0;
    let bytesReceived = 0;

    for (const url of candidates) {
      if (attempted >= MAX_IMAGES_PER_RUN || bytesReceived >= MAX_IMAGE_BYTES_PER_RUN) {
        images.skippedBudget = candidates.size - attempted;
        logger.warn(
          { importSourceId, skippedBudget: images.skippedBudget },
          'ics.image.budget_exhausted',
        );
        break;
      }
      attempted++;

      try {
        const result = await this.fetcher.fetch({ url, importSourceId }, policy);
        if (result.outcome !== 'ok') {
          throw new ImportSourceFetchError({ reason: 'unexpected_outcome' });
        }
        bytesReceived += result.bytesReceived;
        const extension = constraints.extensionByMimeType[result.contentType];
        if (!extension) {
          throw new MediaInvalidTypeError();
        }
        const media = await mediaInterface.uploadFile(
          account,
          calendarId,
          result.body,
          `import-image${extension}`,
          result.contentType,
        );
        mediaIdByImageUrl.set(url, media.id);
        images.imported++;
      }
      catch (err) {
        images.failed++;
        logger.warn(
          { importSourceId, host: new URL(url).hostname, reason: imageFailureReason(err) },
          'ics.image.result',
        );
      }
    }

    return { mediaIdByImageUrl, images, attempted: attempted > 0 };
  }

  /**
   * Write phase: execute the prepared run inside a transaction — the dispatch
   * decisions, origin stamps, source bookkeeping — then record the ImportRun.
   * A {@link PreparedIcs} that failed during prepare is recorded here exactly
   * as a failure of the transactional body is.
   *
   * @param prepared Result of {@link prepareIcs}.
   * @param source The import source these events belong to.
   * @param opts Same options the prepare phase received.
   * @param tx Optional caller-owned transaction; when omitted a dedicated one
   *   is opened.
   */
  async writePreparedIcs(
    prepared: PreparedIcs,
    source: ImportSourceEntity,
    opts: ProcessIcsOptions,
    tx?: Transaction,
  ): Promise<SyncResult> {
    const importSourceId = source.id;
    const { account, startedAt } = opts;

    if (prepared.kind === 'parse_error') {
      await this.updateSourceOnFetchFailure(source, 'parse_error', tx);
      return this.recordRun({
        sourceId: importSourceId,
        startedAt,
        outcome: 'parse_error',
        counts: { created: 0, updated: 0, skippedLocallyEdited: 0, disappeared: 0 },
        errorMessage: prepared.errorMessage,
      });
    }

    // --- Transactional body --------------------------------------------------
    // All persistence inside this transaction rolls back together on failure.
    let counts = {
      created: 0,
      updated: 0,
      skippedLocallyEdited: 0,
      disappeared: 0,
      skippedSyncManaged: 0,
      preservedLocalEdits: 0,
      unchanged: 0,
      duplicateOriginsSkipped: 0,
    };
    // Calendar-wide dedup only: owning-source detail for each sync-managed skip.
    const skippedSyncManagedDetails: Array<{ externalUid: string; sourceUrl: string | null }> = [];
    const parseErrorCount = prepared.kind === 'ready' ? prepared.parseErrorCount : 0;
    let firstErrorMessage: string | null = prepared.kind === 'ready' ? prepared.firstErrorMessage : null;
    let tally: DispatchTally;

    try {
      if (prepared.kind === 'failed') {
        // The prepare phase failed before any write; surface it through the
        // same rollback-and-record path as a failure of the body below.
        throw prepared.error;
      }
      const ready = prepared;
      const mediaIdFor = (mapped: MapperOutput): string | undefined =>
        mapped.image_url ? ready.mediaIdByImageUrl.get(mapped.image_url) : undefined;

      tally = await this.runTransactional(tx, async (txn) => {
        // Count the domain events this transaction's writes emit, so the run
        // can wait for their listeners after commit. Idempotent per tx, so a
        // caller that owns the transaction obtains the same tally.
        const txTally = trackDispatch(txn);

        // Service-layer account placeholder. The sync orchestrator does not
        // have a caller-requester identity for writes; we build a synthetic
        // account scoped to the calendar owner so EventService permission
        // checks pass. In practice the calling API layer passes its own.
        const actingAccount = account;

        for (const { mapped, existingOrigin, decision, duplicateOriginsSkipped } of ready.items) {
          counts.duplicateOriginsSkipped += duplicateOriginsSkipped;
          try {
            switch (decision) {
              case 'create':
                await this.createEvent(actingAccount, source, mapped, txn, mediaIdFor(mapped));
                counts.created++;
                break;
              case 'preserved_local_edit':
                counts.preservedLocalEdits++;
                break;
              case 'unchanged':
                // Same source data as the last import wrote: re-point
                // provenance and refresh last-seen, but do not rewrite the
                // event (no eventUpdated, no federated Update).
                await this.stampImportOrigin(existingOrigin!.event_id, source, mapped, txn);
                counts.unchanged++;
                break;
              case 'update':
                await this.updateEvent(actingAccount, existingOrigin!.event_id, source, mapped, txn, mediaIdFor(mapped));
                counts.updated++;
                break;
              case 'skipped_sync_managed':
                counts.skippedSyncManaged++;
                skippedSyncManagedDetails.push({
                  externalUid: mapped.external_uid,
                  sourceUrl: existingOrigin!.importSource?.url ?? null,
                });
                break;
              case 'skip_locally_edited':
                await this.touchSourceLastSeen(existingOrigin!, txn);
                counts.skippedLocallyEdited++;
                break;
              case 'touch':
                await this.touchSourceLastSeen(existingOrigin!, txn);
                break;
            }
          }
          catch (err) {
            // Per DESIGN: individual write failures inside the transaction
            // roll the whole run back (the transaction callback below will
            // rethrow). Record the first sanitized message and propagate.
            firstErrorMessage = firstErrorMessage ?? this.sanitizedErrorMessage(err);
            throw err;
          }
        }

        // Disappeared origin rows: left untouched (keep-on-disappearance).
        // A disappeared origin row indicates a disappeared event.
        //
        // Only meaningful on the per-source path: a URL sync fetches the whole
        // feed, so an origin absent from this run genuinely disappeared. A file
        // upload is a one-shot partial snapshot spanning the whole calendar —
        // every other source's events would count as "disappeared", which is
        // nonsense — so the calendar scope skips this pass entirely.
        if (opts.dedupScope !== 'calendar') {
          for (const key of ready.existingKeys) {
            if (!ready.seenKeys.has(key)) {
              counts.disappeared++;
            }
          }
        }

        // Source bookkeeping inside the same transaction (step 9). Fetch-derived
        // etag/content-hash are applied here — only on this successful path, so
        // a parse failure never overwrites the stored values.
        const newStatus: ImportSourceEntity['last_status'] = parseErrorCount > 0 ? 'parse_error' : 'ok';
        if (opts.fetchBookkeeping) {
          source.etag = opts.fetchBookkeeping.etag ?? source.etag;
          source.content_hash = opts.fetchBookkeeping.contentHash;
          source.last_fetched_at = this.nowFn();
        }
        source.last_status = newStatus;
        await source.save({ transaction: txn });
        return txTally;
      });
    }
    catch (err) {
      // Transaction rolled back. Record a separate-transaction ImportRun
      // so the run history survives.
      //
      // Log the raw error at error level so operators retain the stack + any
      // unsanitized message text for diagnostics. Only the sanitized sentinel
      // code is persisted on ImportRun and returned to the calendar owner via
      // SyncResult.errorMessage — see `sanitizedErrorMessage`.
      logger.error(
        { err, importSourceId },
        'ics.sync.transaction_failed',
      );
      const message = firstErrorMessage ?? this.sanitizedErrorMessage(err);
      await this.updateSourceOnFetchFailure(source, 'parse_error', tx);
      return this.recordRun({
        sourceId: importSourceId,
        startedAt,
        outcome: 'parse_error',
        counts: { created: 0, updated: 0, skippedLocallyEdited: 0, disappeared: 0 },
        errorMessage: message,
      });
    }

    const finalOutcome: ImportRunOutcome = parseErrorCount > 0 ? 'parse_error' : 'success';

    const result = await this.recordRun({
      sourceId: importSourceId,
      startedAt,
      outcome: finalOutcome,
      counts,
      skippedSyncManagedDetails,
      images: prepared.images,
      errorMessage: firstErrorMessage,
    });

    // A transaction this run opened has committed by now, so wait for its
    // listeners. A caller-supplied one has not, and may yet roll back: its
    // owner awaits the tally after its own commit. The run row is written
    // first so a process exit during the wait cannot leave committed events
    // without one; the count is not persisted, only returned.
    if (!tx) {
      result.eventsDispatchIncomplete = await settleImportDispatch(
        tally,
        { importSourceId, calendarId: source.calendar_id },
      );
    }

    return result;
  }

  /**
   * Run `fn` inside the caller's transaction when one is supplied, otherwise
   * open a dedicated transaction. Keeps the URL-sync path (no `tx`) behaving
   * exactly as before while letting the file-upload path (pv-84da.1.4) enlist
   * the event writes in a transaction it already owns.
   */
  private async runTransactional<T>(
    tx: Transaction | undefined,
    fn: (tx: Transaction) => Promise<T>,
  ): Promise<T> {
    if (tx) {
      return fn(tx);
    }
    return db.transaction(fn);
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private assertVerifiedForSync(source: ImportSourceEntity): void {
    const allowed = verificationAllowsSync(
      {
        verificationState: source.verification_state,
        verificationExpiresAt: source.verification_expires_at,
      },
      this.nowFn(),
    );
    if (!allowed) {
      throw new ImportSourceNotVerifiedError();
    }
  }

  /**
   * Translate raw error objects into the stable sanitized message codes used
   * by the API + audit log. Mirrors the import exception module's contract
   * so run rows never embed raw stack traces or URLs.
   *
   * For unknown / non-typed errors we return the opaque
   * `IMPORT_INTERNAL_ERROR` sentinel rather than leaking `err.message`. The
   * caller logs the raw error at error level so operators retain diagnostic
   * context without persisting message text on ImportRun or returning it to
   * the calendar owner via the API.
   */
  private sanitizedErrorMessage(err: unknown): string {
    if (err instanceof ImportSourceSsrfBlockedError) return 'IMPORT_SSRF_BLOCKED';
    if (err instanceof ImportSourceFetchError) return 'IMPORT_FETCH_ERROR';
    if (err instanceof ImportSourceParseError) return 'IMPORT_PARSE_ERROR';
    return 'IMPORT_INTERNAL_ERROR';
  }

  /**
   * Resolve the calendar's primary content language for mapper use.
   *
   * Preferred path: use the injected {@link CalendarService} which returns a
   * fully-hydrated Calendar domain model with `languages: string[]`.
   *
   * Fallback path: when no CalendarService is injected (older test wiring),
   * read the `languages` column directly from CalendarEntity and split on
   * comma. The entity column is a comma-separated string per the Sequelize
   * schema. Defaults to 'en' when unavailable for any reason.
   */
  private async resolveCalendarPrimaryLanguage(calendarId: string): Promise<string> {
    try {
      if (this.calendarService) {
        const calendar = await this.calendarService.getCalendar(calendarId);
        if (calendar && calendar.languages && calendar.languages.length > 0) {
          return calendar.languages[0] ?? 'en';
        }
        return 'en';
      }

      const entity = await CalendarEntity.findByPk(calendarId, {
        attributes: ['languages'],
      });
      if (entity && typeof entity.languages === 'string' && entity.languages.length > 0) {
        const first = entity.languages.split(',').map(s => s.trim()).find(s => s.length > 0);
        if (first) return first;
      }
    }
    catch {
      // Fall through to default.
    }
    return 'en';
  }

  private async createEvent(
    account: Account,
    source: ImportSourceEntity,
    mapped: MapperOutput,
    tx?: Transaction,
    mediaId?: string,
  ): Promise<CalendarEvent> {
    const params = buildEventParamsForCreate(source, mapped, mediaId);
    const event = await this.eventService.createEvent(account, params, { source: 'import' }, tx);
    // Stamp the origin-provenance row on the sibling table. EventService does
    // not know about EventImportOriginEntity (origin metadata lives outside
    // the shared CalendarEvent model for privacy reasons — it must not leak
    // into federation / public APIs). The orchestrator is the sole writer.
    //
    // The tx handle is threaded through so the origin-row write participates
    // in the caller's transaction: if the surrounding db.transaction rolls
    // back (e.g. a later event fails, source bookkeeping save fails), the
    // origin row rolls back with it — no orphaned provenance pointing at
    // rolled-back rows.
    await this.stampImportOrigin(event.id, source, mapped, tx);
    return event;
  }

  private async updateEvent(
    account: Account,
    eventId: string,
    source: ImportSourceEntity,
    mapped: MapperOutput,
    tx?: Transaction,
    mediaId?: string,
  ): Promise<CalendarEvent> {
    const params = buildEventParamsForUpdate(source, mapped, mediaId);
    const event = await this.eventService.updateEvent(account, eventId, params, { source: 'import' }, tx);
    // Refresh origin row on update too. source_last_modified, source_last_seen_at
    // and x_props may have changed on the feed side; import_source_id /
    // external_uid / external_recurrence_id are stable but re-stamping them is
    // a no-op. locally_edited is intentionally NOT written — see stampImportOrigin.
    await this.stampImportOrigin(event.id, source, mapped, tx);
    return event;
  }

  /**
   * Write the origin-provenance row on the EventImportOriginEntity sibling
   * table. Separate from EventService.createEvent/updateEvent by design: the
   * shared CalendarEvent model does not surface origin metadata via
   * toObject/fromObject (privacy — it must not leak to federation / public
   * API), so origin cannot round-trip through the service layer. The
   * orchestrator is the sole writer.
   *
   * Contract: `locally_edited` is intentionally omitted from the upsert
   * values. On INSERT Sequelize applies the model-level `defaultValue: false`
   * from the @Column decorator (the DB default is a redundant safety net —
   * both must stay consistent). On subsequent UPSERTs the existing value is
   * preserved because the column is not present in the values object, so
   * Sequelize does not list it in `ON CONFLICT (event_id) DO UPDATE SET ...`
   * — this is how user edits survive intervening sync runs.
   *
   * `conflictFields: ['event_id']` makes the ON CONFLICT target explicit
   * rather than relying on Sequelize's implicit scan of unique column
   * decorators; stable across future entity/values-object refactors.
   *
   * Accepts an optional transaction handle so the upsert participates in the
   * caller's transaction. Callers inside `db.transaction` MUST pass `tx` —
   * otherwise the origin-row write commits independently and survives any
   * rollback of the surrounding event writes, leaving provenance pointing at
   * rolled-back rows.
   */
  private async stampImportOrigin(
    eventId: string,
    source: ImportSourceEntity,
    mapped: MapperOutput,
    tx?: Transaction,
  ): Promise<void> {
    await EventImportOriginEntity.upsert(
      {
        event_id: eventId,
        import_source_id: source.id,
        external_uid: mapped.external_uid,
        external_recurrence_id: mapped.external_recurrence_id ?? null,
        source_last_modified: mapped.source_last_modified
          ? mapped.source_last_modified.toJSDate()
          : null,
        source_last_seen_at: this.nowFn(),
        x_props: mapped.x_props,
        source_fingerprint: importFingerprint(mapped),
      },
      { transaction: tx, conflictFields: ['event_id'] },
    );
  }

  private async touchSourceLastSeen(origin: EventImportOriginEntity, tx?: Transaction): Promise<void> {
    origin.source_last_seen_at = this.nowFn();
    await origin.save({ transaction: tx });
  }

  private extractVevents(parsed: CalendarResponse): VEvent[] {
    const out: VEvent[] = [];
    for (const key of Object.keys(parsed)) {
      const v = parsed[key] as unknown as VEvent;
      if (v && v.type === 'VEVENT') {
        out.push(v);
      }
    }
    return out;
  }

  /**
   * On fetch/parse failure we write the updated last_status + last_fetched_at
   * in a dedicated save, separate from any event writes (which don't exist
   * on this path). We do NOT clobber etag/content_hash on failure — the
   * previous values stay valid for the next conditional GET.
   *
   * Transaction handling: the URL-sync path (no `tx`) persists the status with
   * a standalone `save()`, as before. The file-upload path passes the enclosing
   * caller-owned transaction; there the source row was `create`d inside that
   * still-uncommitted transaction, so a standalone `save()` on a fresh
   * connection would match zero visible rows (and could fail against an
   * already-aborted transaction). We therefore mutate the in-memory entity for
   * the returned run's bookkeeping but skip the standalone write — the enclosing
   * transaction is about to roll the source row back anyway, so persisting a
   * failure status on a doomed row is both impossible and pointless.
   */
  private async updateSourceOnFetchFailure(
    source: ImportSourceEntity,
    status: ImportSourceEntity['last_status'],
    tx?: Transaction,
  ): Promise<void> {
    source.last_fetched_at = this.nowFn();
    source.last_status = status;
    if (tx) {
      // Caller-owned transaction (file-upload path): skip the standalone write.
      return;
    }
    await source.save();
  }

  private async updateSourceOnFetchOk(
    source: ImportSourceEntity,
    opts: { etag: string | null | undefined; contentHash: string | null },
  ): Promise<void> {
    if (opts.etag !== undefined) {
      source.etag = opts.etag ?? null;
    }
    if (opts.contentHash !== undefined) {
      source.content_hash = opts.contentHash;
    }
    source.last_fetched_at = this.nowFn();
    source.last_status = 'ok';
    await source.save();
  }

  /**
   * Write an ImportRun row (own transaction — outside the sync transaction
   * so it survives rollback of event writes), then trim the source's history.
   * The run is logged first, so a failed trim cannot hide it.
   */
  private async recordRun(input: {
    sourceId: string;
    startedAt: Date;
    outcome: ImportRunOutcome;
    counts: {
      created: number;
      updated: number;
      skippedLocallyEdited: number;
      disappeared: number;
      // Calendar-wide dedup counters. Optional so the URL-sync fetch-failure
      // call sites keep passing the four-field literal unchanged; they surface
      // on SyncResult only (no ImportRun columns — persistence is out of scope
      // for pv-84da.1.3, which touches sync.ts + its test only).
      skippedSyncManaged?: number;
      preservedLocalEdits?: number;
      unchanged?: number;
      duplicateOriginsSkipped?: number;
    };
    skippedSyncManagedDetails?: Array<{ externalUid: string; sourceUrl: string | null }>;
    // Omitted on every path that attached no image, which therefore reports zeros.
    images?: ImageCounts;
    errorMessage: string | null;
  }): Promise<SyncResult> {
    const images = input.images ?? { imported: 0, failed: 0, skippedBudget: 0 };
    const row = await ImportRunEntity.create({
      import_source_id: input.sourceId,
      started_at: input.startedAt,
      finished_at: this.nowFn(),
      outcome: input.outcome,
      events_created: input.counts.created,
      events_updated: input.counts.updated,
      events_skipped_locally_edited: input.counts.skippedLocallyEdited,
      events_disappeared: input.counts.disappeared,
      error_message: input.errorMessage,
    });

    logger.info(
      {
        importSourceId: input.sourceId,
        runId: row.id,
        outcome: input.outcome,
        counts: input.counts,
        images,
      },
      'ics.sync.run',
    );

    await this.purgeOldRuns(input.sourceId);

    return {
      runId: row.id,
      startedAt: input.startedAt,
      outcome: input.outcome,
      eventsCreated: input.counts.created,
      eventsUpdated: input.counts.updated,
      eventsSkippedLocallyEdited: input.counts.skippedLocallyEdited,
      eventsDisappeared: input.counts.disappeared,
      eventsSkippedSyncManaged: input.counts.skippedSyncManaged ?? 0,
      eventsPreservedLocalEdits: input.counts.preservedLocalEdits ?? 0,
      eventsUnchanged: input.counts.unchanged ?? 0,
      duplicateOriginsSkipped: input.counts.duplicateOriginsSkipped ?? 0,
      skippedSyncManagedDetails: input.skippedSyncManagedDetails ?? [],
      eventsDispatchIncomplete: 0,
      images,
      errorMessage: input.errorMessage,
    };
  }

  /**
   * Drop a source's ImportRun rows beyond the {@link IMPORT_RUN_RETENTION}
   * newest. Names the rows to delete, not the rows to keep, so a run that an
   * overlapping sync records in between is not deleted.
   */
  private async purgeOldRuns(sourceId: string): Promise<void> {
    const beyondCap = await ImportRunEntity.findAll({
      where: { import_source_id: sourceId },
      order: [['started_at', 'DESC'], ['id', 'DESC']],
      offset: IMPORT_RUN_RETENTION,
      attributes: ['id'],
    });
    if (beyondCap.length === 0) return;
    await ImportRunEntity.destroy({
      where: {
        import_source_id: sourceId,
        id: beyondCap.map(run => run.id),
      },
    });
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for focused unit tests)
// ---------------------------------------------------------------------------

/**
 * Build the dedup key per DESIGN:
 *   `${external_uid}::${external_recurrence_id ?? ''}`
 *
 * `external_uid` is required; recurrence-id is the empty string when absent.
 */
export function dedupKey(externalUid: string | null | undefined, recurrenceId: string | null | undefined): string {
  return `${externalUid ?? ''}::${recurrenceId ?? ''}`;
}

/**
 * Map a caught image fetch or storage error to the closed set of reasons that
 * may be logged. Reads only the error's class and the `reason` a fetch error
 * carries; never its message.
 */
function imageFailureReason(err: unknown): ImageImportFailureReason {
  if (err instanceof ImportSourceSsrfBlockedError) return 'ssrf_blocked';
  if (err instanceof ImportSourceFetchError) {
    const reason = err.details?.reason;
    if (reason === 'disallowed_content_type' || reason === 'rejected_content_type') {
      return 'disallowed_content_type';
    }
    if (reason === 'body_too_large') return 'too_large';
    return 'fetch_error';
  }
  if (err instanceof MediaFileTooLargeError) return 'too_large';
  if (err instanceof MediaInvalidTypeError) return 'invalid_type';
  if (err instanceof MediaStorageError) return 'storage_error';
  return 'fetch_error';
}

/**
 * Whether origin row `a` should win over `b` when two foreign sources share a
 * dedup key: earliest `created_at`, then lexicographically smaller `id`.
 */
function isEarlierOrigin(a: EventImportOriginEntity, b: EventImportOriginEntity): boolean {
  const aTime = a.created_at ? new Date(a.created_at).getTime() : Number.POSITIVE_INFINITY;
  const bTime = b.created_at ? new Date(b.created_at).getTime() : Number.POSITIVE_INFINITY;
  if (aTime !== bTime) {
    return aTime < bTime;
  }
  return a.id < b.id;
}

/**
 * Compare source LAST-MODIFIED to the stored value. A source is "newer"
 * if the incoming modified time is strictly greater, or if no modified
 * time was previously recorded while a new one is now present.
 */
function sourceIsNewer(incoming: DateTime | undefined, stored: Date | null): boolean {
  if (!incoming) {
    // No incoming LAST-MODIFIED — treat as unchanged to avoid needless churn.
    return false;
  }
  if (!stored) {
    return true;
  }
  return incoming.toMillis() > stored.getTime();
}

/**
 * Decide what the write phase does with one mapped VEVENT. Pure: no I/O.
 *
 * Per-source scope (URL sync):
 *  - no match → create; locally edited → skip_locally_edited; feed newer →
 *    update; otherwise touch.
 *
 * Calendar scope (file upload refresh):
 *  - no match → create; locally edited → preserved_local_edit; file-owned with
 *    an equal fingerprint → unchanged; file-owned otherwise → update (the most
 *    recent importer owns provenance); URL-owned → skipped_sync_managed (a sync
 *    would revert an update, and stealing its origin would make the sync
 *    re-create a duplicate).
 *
 * @param mapped The mapped VEVENT
 * @param existingOrigin The origin row matched on the dedup key, if any
 * @param dedupScope The run's dedup scope
 */
export function decideDispatch(
  mapped: MapperOutput,
  existingOrigin: ExistingOriginFacts | undefined,
  dedupScope: ProcessIcsOptions['dedupScope'],
): DispatchDecision {
  if (!existingOrigin) {
    return 'create';
  }
  if (dedupScope === 'calendar') {
    if (existingOrigin.locally_edited) {
      return 'preserved_local_edit';
    }
    const fileOwned = existingOrigin.importSource?.source_type === 'file';
    if (
      fileOwned
      && existingOrigin.source_fingerprint
      && existingOrigin.source_fingerprint === importFingerprint(mapped)
    ) {
      return 'unchanged';
    }
    return fileOwned ? 'update' : 'skipped_sync_managed';
  }
  if (existingOrigin.locally_edited) {
    return 'skip_locally_edited';
  }
  return sourceIsNewer(mapped.source_last_modified, existingOrigin.source_last_modified)
    ? 'update'
    : 'touch';
}

/**
 * Fingerprint of exactly what the import writes for an event: the single
 * language's content, the schedule, its exclusions, the external URL and the
 * image URL. The image URL joins the payload only when the event has one, so an
 * imageless event keeps the fingerprint already stored for it and the first sync
 * after a deploy does not rewrite it. Computed from the mapper output rather
 * than the params builders so a change to those builders does not invalidate
 * stored fingerprints. LAST-MODIFIED and x_props are excluded; categories and
 * location are never written.
 */
export function importFingerprint(mapped: MapperOutput): string {
  const exclusions = mapped.exclusions
    .map(e => e.toObject())
    .sort((a, b) => String(a.start).localeCompare(String(b.start)));
  const payload = JSON.stringify({
    content: mapped.content.toObject(),
    schedule: mapped.schedule.toObject(),
    exclusions,
    externalUrl: mapped.external_url,
    ...(mapped.image_url ? { image_url: mapped.image_url } : {}),
  });
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * The prompt stored with an imported link. ICS carries none, and the event
 * service requires a link and its prompt to be set or cleared together.
 */
function importedUrlPrompt(mapped: MapperOutput): UrlPrompt | null {
  return mapped.external_url ? 'more_info' : null;
}

/**
 * Build the `createEvent` params from a mapper output + source linkage.
 *
 * The shape mirrors what EventService.createEvent expects when called from
 * user-path code: a `content` map keyed by language, a `schedules` array
 * already in `toObject` form. Origin-provenance fields (import_source_id,
 * external_uid, external_recurrence_id, source_last_modified, x_props) are
 * NOT passed through createEvent — they live on the sibling
 * EventImportOriginEntity and are written by stampImportOrigin in the same
 * transaction immediately after createEvent returns.
 */
export function buildEventParamsForCreate(
  source: ImportSourceEntity,
  mapped: MapperOutput,
  mediaId?: string,
): Record<string, unknown> {
  const lang = mapped.content.language || 'en';
  const schedules = [mapped.schedule.toObject(), ...mapped.exclusions.map(e => e.toObject())];
  return {
    calendarId: source.calendar_id,
    content: {
      [lang]: mapped.content.toObject(),
    },
    schedules,
    externalUrl: mapped.external_url,
    urlPrompt: importedUrlPrompt(mapped),
    ...(mediaId ? { mediaId } : {}),
  };
}

/**
 * Build the `updateEvent` params from a mapper output. Omits the identity
 * fields (id, calendarId) — those come from the existing event record.
 * Origin-provenance fields are NOT passed through updateEvent — they live on
 * the sibling EventImportOriginEntity and are refreshed by stampImportOrigin
 * in the same transaction immediately after updateEvent returns.
 *
 * `externalUrl` and `urlPrompt` are always sent, as null when the event has no
 * link, so a link removed at the source is cleared here too.
 *
 * `mediaId` is set only when supplied; the key is otherwise absent so
 * updateEvent leaves existing media untouched (import never clears media).
 */
export function buildEventParamsForUpdate(
  source: ImportSourceEntity,
  mapped: MapperOutput,
  mediaId?: string,
): Record<string, unknown> {
  const lang = mapped.content.language || 'en';
  const schedules = [mapped.schedule.toObject(), ...mapped.exclusions.map(e => e.toObject())];
  return {
    calendarId: source.calendar_id,
    content: {
      [lang]: mapped.content.toObject(),
    },
    schedules,
    externalUrl: mapped.external_url,
    urlPrompt: importedUrlPrompt(mapped),
    ...(mediaId ? { mediaId } : {}),
  };
}

export default SyncService;
