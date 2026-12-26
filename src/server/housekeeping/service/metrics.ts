import path from 'path';
import config from 'config';
import db from '@/server/common/entity/db';
import { BackupEntity } from '@/server/housekeeping/entity/backup';
import DiskMonitorService from '@/server/housekeeping/service/disk-monitor';
import DiskSnapshotService, { BACKUP_PATH_STAT_KEY } from '@/server/housekeeping/service/disk-snapshot';
import OffsiteCopyStateService from '@/server/housekeeping/service/offsite-copy-state';
import JobQueueService from '@/server/housekeeping/service/job-queue';
import DrillService from '@/server/housekeeping/service/drill';
import { createLogger } from '@/server/common/helper/logger';

const logger = createLogger('housekeeping');

/**
 * Queues reported on by the operational metrics endpoint.
 *
 * A fixed, statically enumerable list that mirrors the queues the worker
 * registers in `src/server/worker.ts`. It is deliberately not derived from
 * pg-boss at runtime: a queue label must never be per-entity or attacker
 * influenced, and an operator's alert rules should not silently gain or lose
 * series because a queue row appeared in the database.
 */
export const MONITORED_QUEUES = [
  'backup:create',
  'backup:daily',
  'disk:check',
  'moderation:ip-cleanup',
  'moderation:unverified-report-cleanup',
  'notifications:cleanup',
  'inbox:cleanup',
  'instances:refresh',
  'activitypub:follow:backfill',
] as const;

/**
 * Window used for the per-queue failed-job count. pg-boss deletes job rows a
 * day after creation, so nothing older than this is observable anyway.
 */
export const FAILED_JOB_WINDOW_HOURS = 24;

/**
 * Label values for the `volume` dimension of the `pavillion_disk_*` family.
 *
 * Fixed constants emitted directly into the exposition, never values read
 * back from storage. That is what keeps "every label value comes from a set
 * enumerable in the code" literally true rather than transitively true, and it
 * keeps the snapshot table's `stat_key` column vocabulary out of a frozen
 * operator contract.
 */
export const BACKUP_VOLUME_LABEL = 'backups';
export const MEDIA_VOLUME_LABEL = 'media';

/**
 * Label values for the `direction` dimension of the `pavillion_federation_*`
 * family. In-code constants, not table names, so storage vocabulary stays out
 * of the operator contract.
 */
export const FEDERATION_INBOUND_LABEL = 'inbound';
export const FEDERATION_OUTBOUND_LABEL = 'outbound';

/**
 * Where the federation backlog is read from. Satisfied by ActivityPub's
 * interface; declared here so housekeeping depends on a shape, not a domain.
 */
export interface FederationBacklogSource {
  getUnprocessedActivityStats(): Promise<{
    direction: 'inbound' | 'outbound';
    count: number;
    oldestStoredAt: Date | null;
  }[]>;
}

/** Last verified backup. Absent when no verified backup exists yet. */
export interface BackupMetrics {
  /** Unix seconds at which the backup was created. */
  lastSuccessTimestampSeconds: number;
  lastSuccessSizeBytes: number;
}

/**
 * Last passing restore drill. Absent when no drill has ever passed.
 *
 * Carries the timestamp only. The drilled dump's filename is untrusted input
 * from whoever can write to the backup volume, so it never reaches the
 * exposition, as a label or otherwise.
 */
export interface RestoreDrillMetrics {
  /** Unix seconds at which the most recent passing drill ran. */
  lastSuccessTimestampSeconds: number;
}

/**
 * Off-host backup copy state. Absent when copies are turned off or the worker
 * has never recorded a state, so its presence means copies are enabled.
 */
export interface OffsiteCopyMetrics {
  /** Unix seconds at which a copy last succeeded; null when none has. */
  lastSuccessTimestampSeconds: number | null;
  /** Unix seconds at which the worker last wrote this state. */
  stateWrittenTimestampSeconds: number;
}

/**
 * Usage for one filesystem.
 *
 * `volume` becomes the series label, so monitoring another filesystem adds a
 * label value rather than changing the identity of an already-published
 * series. The shape is the same whichever process took the reading: family
 * membership follows what a series measures, never who measured it, so a
 * volume that later moves worker-side keeps its series names.
 */
export interface VolumeMetrics {
  /** Volume label value, from the fixed set of `*_VOLUME_LABEL` constants. */
  volume: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  /**
   * Unix seconds at which a worker snapshot measured this volume. Absent for
   * a volume the web process measures live, which simply has no timestamp
   * series for its label value — the ordinary absent-series rule.
   */
  snapshotTimestampSeconds?: number;
}

/** Aggregate job counts for one queue. Counts only, never job detail. */
export interface QueueMetrics {
  queue: string;
  depth: number;
  failedJobs: number;
}

/** Unprocessed federation activities in one direction. */
export interface FederationBacklogMetrics {
  /** Direction label value, from the fixed `FEDERATION_*_LABEL` constants. */
  direction: string;
  count: number;
  /** Unix seconds at which the oldest waiting row was stored; absent when none waits. */
  oldestStoredTimestampSeconds?: number;
}

/**
 * The complete set of operational values the metrics endpoint may expose.
 *
 * Every family is independently nullable, and null means "emit no series".
 * A metric with no underlying data — and a metric whose source failed — is an
 * absent series, never a defaulted zero, because a zero an operator alerts on
 * must mean the instance measured zero.
 */
export interface OperationalMetrics {
  backup: BackupMetrics | null;
  /** Null when no drill has ever passed, or the drill record could not be read. */
  restoreDrill: RestoreDrillMetrics | null;
  /** Null when off-host copies are off, no state is recorded, or its read failed. */
  offsiteCopy: OffsiteCopyMetrics | null;
  /**
   * Volumes are separate fields rather than one list so a failure in either
   * source stays isolated to its own label value; the exposition joins them
   * into a single labelled family.
   */
  backupVolume: VolumeMetrics | null;
  mediaVolume: VolumeMetrics | null;
  databaseSizeBytes: number | null;
  /** Null when queue state could not be read at all; never a partial list. */
  queues: QueueMetrics[] | null;
  /** Null when the federation source is unwired (CLI, worker) or its read failed. */
  federation: FederationBacklogMetrics[] | null;
}

/**
 * Collects the housekeeping values exposed by the operational metrics
 * endpoint.
 *
 * Each metric family is gathered independently and failure-isolated: a source
 * that throws yields null for its own family and leaves its siblings intact,
 * so one unmounted volume or one unreachable schema cannot blank the whole
 * scrape.
 */
export default class MetricsService {
  private diskMonitor: DiskMonitorService;
  private diskSnapshots: DiskSnapshotService;
  private offsiteCopyState: OffsiteCopyStateService;
  private federationSource: FederationBacklogSource | null = null;

  constructor() {
    this.diskMonitor = new DiskMonitorService();
    this.diskSnapshots = new DiskSnapshotService();
    this.offsiteCopyState = new OffsiteCopyStateService();
  }

  /**
   * Late-binds the federation backlog source. Housekeeping is constructed
   * before ActivityPub, so the source arrives after construction; processes
   * that never set it report the family as absent.
   */
  setFederationSource(source: FederationBacklogSource): void {
    this.federationSource = source;
  }

  /**
   * Gathers every metric family.
   *
   * @param now - Reference time for the failed-job window; defaults to now
   * @returns The operational metric values, with an absent family as null
   */
  async collect(now: Date = new Date()): Promise<OperationalMetrics> {
    const [
      backup, restoreDrill, offsiteCopy, backupVolume, databaseSizeBytes, mediaVolume, queues, federation,
    ] = await Promise.all([
      this.isolate('backup', () => this.getBackupMetrics()),
      this.isolate('restoreDrill', () => this.getRestoreDrillMetrics()),
      this.isolate('offsiteCopy', () => this.getOffsiteCopyMetrics()),
      this.isolate('backupVolume', () => this.getBackupVolumeMetrics()),
      this.isolate('databaseSize', () => this.getDatabaseSizeBytes()),
      this.isolate('mediaVolume', () => this.getMediaVolumeMetrics()),
      this.isolate('queues', () => this.getQueueMetrics(now)),
      this.isolate('federation', () => this.getFederationMetrics()),
    ]);

    return { backup, restoreDrill, offsiteCopy, backupVolume, mediaVolume, databaseSizeBytes, queues, federation };
  }

  /**
   * Runs one metric source, converting a throw into an absent family.
   *
   * Logged at warn rather than error: an unmounted volume or a SQLite
   * development database is an expected shape of "no data", not a fault.
   *
   * @param family - Metric family name, for the log line only
   * @param source - The collector to run
   * @returns The collected value, or null if the source failed
   */
  private async isolate<T>(family: string, source: () => Promise<T | null>): Promise<T | null> {
    try {
      return await source();
    }
    catch (error) {
      logger.warn({ err: error, family }, 'Metric source unavailable; omitting series');
      return null;
    }
  }

  /**
   * Reads the most recent verified backup.
   *
   * Uses the same criteria as StatusService's `lastBackup` so the metric and
   * the admin status panel cannot disagree about which backup is current.
   */
  private async getBackupMetrics(): Promise<BackupMetrics | null> {
    const lastBackup = await BackupEntity.findOne({
      where: { verified: true },
      order: [['created_at', 'DESC']],
    });

    if (!lastBackup) {
      return null;
    }

    return {
      lastSuccessTimestampSeconds: Math.floor(lastBackup.created_at.getTime() / 1000),
      lastSuccessSizeBytes: Number(lastBackup.size_bytes),
    };
  }

  /**
   * Reads the most recent passing restore drill.
   *
   * Goes through the same accessor `HousekeepingInterface.getLastSuccessfulDrill`
   * does. Failed drills are ignored by that accessor, so a failure never
   * advances (or hides) the timestamp.
   */
  private async getRestoreDrillMetrics(): Promise<RestoreDrillMetrics | null> {
    const drill = await new DrillService().getLastSuccessful();

    if (!drill) {
      return null;
    }

    return { lastSuccessTimestampSeconds: Math.floor(drill.ranAt.getTime() / 1000) };
  }

  /**
   * Reads the off-host copy state the worker records.
   *
   * A disabled row can still hold an old success. Reporting it would raise a
   * staleness alert for copies the operator turned off, so it counts as absent.
   */
  private async getOffsiteCopyMetrics(): Promise<OffsiteCopyMetrics | null> {
    const state = await this.offsiteCopyState.getState();

    if (!state?.enabled) {
      return null;
    }

    return {
      lastSuccessTimestampSeconds: state.lastSuccessAt ? Math.floor(state.lastSuccessAt.getTime() / 1000) : null,
      stateWrittenTimestampSeconds: Math.floor(state.writtenAt.getTime() / 1000),
    };
  }

  /**
   * Reads backup-volume usage from the worker-written snapshot.
   *
   * The web process cannot statfs the backup path — the volume is mounted
   * into the worker container only — so the snapshot table is the only source.
   */
  private async getBackupVolumeMetrics(): Promise<VolumeMetrics | null> {
    const snapshot = await this.diskSnapshots.getSnapshot(BACKUP_PATH_STAT_KEY);
    if (!snapshot) {
      return null;
    }

    return {
      // The in-code constant, not anything read back from the row. Neither
      // `snapshot.statKey` (storage vocabulary that would leak a column name
      // into a frozen contract) nor `snapshot.path` (host filesystem layout,
      // which is not telemetry) belongs in a published label.
      volume: BACKUP_VOLUME_LABEL,
      totalBytes: snapshot.totalBytes,
      freeBytes: snapshot.freeBytes,
      usedBytes: snapshot.usedBytes,
      snapshotTimestampSeconds: Math.floor(snapshot.writtenAt.getTime() / 1000),
    };
  }

  /**
   * Reads the on-disk size of the application database.
   *
   * PostgreSQL-only by construction: `pg_database_size` does not exist on
   * SQLite, so a development instance throws here and the series is absent.
   */
  private async getDatabaseSizeBytes(): Promise<number | null> {
    const [rows] = await db.query('SELECT pg_database_size(current_database()) AS size_bytes');
    const sizeBytes = (rows as { size_bytes: string | number }[])[0]?.size_bytes;

    return sizeBytes === undefined ? null : Number(sizeBytes);
  }

  /**
   * Measures the media volume, which does mount on the app container.
   *
   * Read live here rather than from a snapshot, which is why this volume
   * carries no `snapshotTimestampSeconds` — an implementation difference that
   * deliberately does not reach the series names. Should media ever move
   * worker-side it keeps its series and gains a timestamp for its label value.
   *
   * Returns null for object-storage deployments: there is no local volume to
   * report on, and a zero would misrepresent that as an empty disk. The
   * `volume="media"` label value simply does not appear.
   */
  private async getMediaVolumeMetrics(): Promise<VolumeMetrics | null> {
    if (config.get<string>('media.storage.driver') !== 'local') {
      return null;
    }

    const basePath = config.get<string>('media.storage.basePath');
    const resolved = path.isAbsolute(basePath) ? basePath : path.join(process.cwd(), basePath);
    const usage = await this.diskMonitor.checkDiskUsage(resolved);

    return {
      volume: MEDIA_VOLUME_LABEL,
      totalBytes: Number(usage.totalBytes),
      freeBytes: Number(usage.freeBytes),
      usedBytes: Number(usage.usedBytes),
    };
  }

  /**
   * Reads per-queue depth and recent failure counts.
   *
   * A queue with no rows at all is reported as zero rather than omitted: when
   * the query succeeds we genuinely know the count is zero, and "no failures"
   * is the signal an operator most needs to be able to see.
   *
   * @param now - Reference time for the failed-job window
   */
  private async getQueueMetrics(now: Date): Promise<QueueMetrics[]> {
    const failedSince = new Date(now.getTime() - FAILED_JOB_WINDOW_HOURS * 60 * 60 * 1000);
    const queueNames = [...MONITORED_QUEUES];

    const stats = await new JobQueueService().getQueueStats(queueNames, failedSince);
    const byQueue = new Map(stats.map((entry) => [entry.queue, entry]));

    return queueNames.map((queue) => ({
      queue,
      depth: byQueue.get(queue)?.depth ?? 0,
      failedJobs: byQueue.get(queue)?.failed ?? 0,
    }));
  }

  /**
   * Reads the unprocessed federation backlog per direction.
   *
   * A successful count of zero is reported as zero, as queue depth is. Null
   * when no source is wired, which is the CLI and worker shape.
   */
  private async getFederationMetrics(): Promise<FederationBacklogMetrics[] | null> {
    if (!this.federationSource) {
      return null;
    }

    const stats = await this.federationSource.getUnprocessedActivityStats();

    return stats.map((stat) => ({
      direction: stat.direction === 'inbound' ? FEDERATION_INBOUND_LABEL : FEDERATION_OUTBOUND_LABEL,
      count: stat.count,
      ...(stat.oldestStoredAt ? { oldestStoredTimestampSeconds: Math.floor(stat.oldestStoredAt.getTime() / 1000) } : {}),
    }));
  }
}
