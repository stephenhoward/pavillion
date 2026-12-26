import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import config from 'config';
import BackupService, { BACKUP_JOB_EXPIRE_SECONDS } from '@/server/housekeeping/service/backup';
import OffsiteCopyService from '@/server/housekeeping/service/offsite-copy';
import OffsiteCopyStateService from '@/server/housekeeping/service/offsite-copy-state';
import RetentionService from '@/server/housekeeping/service/retention';
import AlertsService from '@/server/housekeeping/service/alerts';
import IpCleanupService from '@/server/moderation/service/ip-cleanup';
import UnverifiedReportCleanupService from '@/server/moderation/service/unverified-report-cleanup';
import NotificationRetentionCleanupService from '@/server/notifications/service/retention-cleanup';
import DiskMonitorService from '@/server/housekeeping/service/disk-monitor';
import CalendarInterface from '@/server/calendar/interface';
import { BackupCreateError } from '@/common/exceptions/housekeeping';
import { JobHandler, JobMeta, JobPublishOptions } from '@/server/housekeeping/service/job-queue';
import { MONITORED_QUEUES } from '@/server/housekeeping/service/metrics';
import { registerJobHandlers } from '@/server/worker';

/**
 * Captures handlers registered with `subscribe` and `schedule` so they can be
 * invoked directly with simulated retry metadata. Stands in for a real
 * `JobQueueService` but performs no I/O.
 */
class FakeJobQueueService {
  public handlers: Record<string, JobHandler<any>> = {};
  public schedules: Record<string, string> = {};
  public scheduleOptions: Record<string, JobPublishOptions | undefined> = {};

  async subscribe<T>(jobName: string, handler: JobHandler<T>): Promise<void> {
    this.handlers[jobName] = handler;
  }

  async schedule<T>(
    jobName: string,
    cron: string,
    handler: JobHandler<T>,
    _data?: T,
    options?: JobPublishOptions,
  ): Promise<void> {
    this.handlers[jobName] = handler;
    this.schedules[jobName] = cron;
    this.scheduleOptions[jobName] = options;
  }
}

describe('Worker backup-job retry-storm alerting', () => {
  let sandbox: sinon.SinonSandbox;
  let createBackupStub: sinon.SinonStub;
  let enforceRetentionStub: sinon.SinonStub;
  let sendBackupFailedStub: sinon.SinonStub;
  let recordConfiguredStub: sinon.SinonStub;
  let queue: FakeJobQueueService;

  beforeEach(async () => {
    sandbox = sinon.createSandbox();

    // Stub BackupService.createBackup; tests will override the rejection per-call
    createBackupStub = sandbox.stub(BackupService.prototype, 'createBackup');

    // Retention should never be reached on the failure path, but stub it
    // defensively so the test does not accidentally hit the real DB if the
    // failure path ever changes.
    enforceRetentionStub = sandbox.stub(RetentionService.prototype, 'enforceRetention').resolves();

    // Track sendBackupFailed calls
    sendBackupFailedStub = sandbox.stub(AlertsService.prototype, 'sendBackupFailed').resolves();

    // registerJobHandlers records the off-host copy state at startup
    recordConfiguredStub = sandbox.stub(OffsiteCopyStateService.prototype, 'recordConfigured').resolves();

    // Stub other handlers so registerJobHandlers can run without side effects
    sandbox.stub(IpCleanupService.prototype, 'cleanupExpiredIpData').resolves({ hashCleared: 0, subnetCleared: 0 });
    sandbox.stub(UnverifiedReportCleanupService.prototype, 'cleanupExpiredUnverifiedReports').resolves({ reportsDeleted: 0, reporterRowsDeleted: 0 });
    // The worker's notifications:cleanup handler calls
    // NotificationRetentionCleanupService.cleanupExpiredNotifications — stub
    // it so registerJobHandlers can register handlers without hitting the DB.
    sandbox.stub(NotificationRetentionCleanupService.prototype, 'cleanupExpiredNotifications').resolves({
      recipientsDeleted: 0,
      activitiesDeleted: 0,
    });
    sandbox.stub(DiskMonitorService.prototype, 'checkDiskUsage').resolves({
      totalBytes: 1,
      usedBytes: 0,
      freeBytes: 1,
      percentageUsed: 0,
    });

    queue = new FakeJobQueueService();
    await registerJobHandlers(queue as any);
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('backup:daily handler', () => {
    it('should dispatch sendBackupFailed exactly once across a 3-attempt retry storm and re-throw each time', async () => {
      const handler = queue.handlers['backup:daily'];
      expect(handler).toBeDefined();

      const failure = new BackupCreateError(
        'Failed to create backup file: pavillion-backup-2026-05-06_02-00-00.sql.gz',
        'pavillion-backup-2026-05-06_02-00-00.sql.gz',
        new Error('disk full'),
      );
      createBackupStub.rejects(failure);

      // Simulate three retry attempts: retryCount 0, 1, 2 with retryLimit 2
      const attempts: JobMeta[] = [
        { retryCount: 0, retryLimit: 2 },
        { retryCount: 1, retryLimit: 2 },
        { retryCount: 2, retryLimit: 2 },
      ];

      for (const meta of attempts) {
        await expect(handler({}, meta)).rejects.toBe(failure);
      }

      // Alert dispatched only on the final attempt
      expect(sendBackupFailedStub.callCount).toBe(1);

      const [backupType, filename, errorMessage, occurredAt] = sendBackupFailedStub.firstCall.args;
      expect(backupType).toBe('scheduled');
      expect(filename).toBe('pavillion-backup-2026-05-06_02-00-00.sql.gz');
      expect(errorMessage).toBe('disk full');
      expect(occurredAt).toBeInstanceOf(Date);

      // Retention is never reached on the failure path
      expect(enforceRetentionStub.callCount).toBe(0);
    });

    it('should not dispatch sendBackupFailed on non-final attempts (retryCount < retryLimit)', async () => {
      const handler = queue.handlers['backup:daily'];
      const failure = new BackupCreateError('boom', 'f.sql.gz', new Error('x'));
      createBackupStub.rejects(failure);

      await expect(handler({}, { retryCount: 0, retryLimit: 2 })).rejects.toBe(failure);
      await expect(handler({}, { retryCount: 1, retryLimit: 2 })).rejects.toBe(failure);

      expect(sendBackupFailedStub.callCount).toBe(0);
    });

    it('should use "unknown" filename and the error\'s own message when the failure is not a BackupCreateError', async () => {
      const handler = queue.handlers['backup:daily'];
      const failure = new Error('something else broke');
      createBackupStub.rejects(failure);

      await expect(handler({}, { retryCount: 2, retryLimit: 2 })).rejects.toBe(failure);

      expect(sendBackupFailedStub.callCount).toBe(1);
      const [, filename, errorMessage] = sendBackupFailedStub.firstCall.args;
      expect(filename).toBe('unknown');
      expect(errorMessage).toBe('something else broke');
    });
  });

  describe('backup:create handler', () => {
    it('should dispatch sendBackupFailed exactly once across a 3-attempt retry storm and re-throw each time', async () => {
      const handler = queue.handlers['backup:create'];
      expect(handler).toBeDefined();

      const failure = new BackupCreateError(
        'Failed to create backup file: pavillion-backup-manual.sql.gz',
        'pavillion-backup-manual.sql.gz',
        new Error('permission denied'),
      );
      createBackupStub.rejects(failure);

      const attempts: JobMeta[] = [
        { retryCount: 0, retryLimit: 2 },
        { retryCount: 1, retryLimit: 2 },
        { retryCount: 2, retryLimit: 2 },
      ];

      for (const meta of attempts) {
        await expect(handler({ type: 'manual' }, meta)).rejects.toBe(failure);
      }

      expect(sendBackupFailedStub.callCount).toBe(1);

      const [backupType, filename, errorMessage, occurredAt] = sendBackupFailedStub.firstCall.args;
      expect(backupType).toBe('manual');
      expect(filename).toBe('pavillion-backup-manual.sql.gz');
      expect(errorMessage).toBe('permission denied');
      expect(occurredAt).toBeInstanceOf(Date);
    });

    it('should forward data.type as the backupType when set to "scheduled"', async () => {
      const handler = queue.handlers['backup:create'];
      const failure = new BackupCreateError('boom', 'f.sql.gz', new Error('x'));
      createBackupStub.rejects(failure);

      await expect(handler({ type: 'scheduled' }, { retryCount: 2, retryLimit: 2 })).rejects.toBe(failure);

      expect(sendBackupFailedStub.callCount).toBe(1);
      expect(sendBackupFailedStub.firstCall.args[0]).toBe('scheduled');
    });

    it('should not dispatch sendBackupFailed on non-final attempts (retryCount < retryLimit)', async () => {
      const handler = queue.handlers['backup:create'];
      const failure = new BackupCreateError('boom', 'f.sql.gz', new Error('x'));
      createBackupStub.rejects(failure);

      await expect(handler({ type: 'manual' }, { retryCount: 0, retryLimit: 2 })).rejects.toBe(failure);
      await expect(handler({ type: 'manual' }, { retryCount: 1, retryLimit: 2 })).rejects.toBe(failure);

      expect(sendBackupFailedStub.callCount).toBe(0);
    });
  });

  describe('backup job expiry', () => {
    it('schedules backup:daily with the backup job expiry, not the 60s queue default', () => {
      expect(queue.schedules['backup:daily']).toBe('0 2 * * *');
      expect(queue.scheduleOptions['backup:daily']).toEqual({ expireInSeconds: BACKUP_JOB_EXPIRE_SECONDS });
    });
  });

  describe('off-host copy wiring', () => {
    const metadata = {
      id: 'b-1',
      filename: 'pavillion_20261114_020000_scheduled.dump',
      size_bytes: 5000,
      created_at: new Date(),
      type: 'scheduled' as const,
      category: 'daily' as const,
      verified: true,
      storage_location: '/backups',
    };

    it('hands the copier built at startup to the BackupService both backup handlers use', async () => {
      const fakeCopier = { logStartup: sandbox.stub(), copy: sandbox.stub().resolves(false) };
      sandbox.stub(OffsiteCopyService, 'fromConfig').returns(fakeCopier as unknown as OffsiteCopyService);
      createBackupStub.resolves(metadata);

      const wiredQueue = new FakeJobQueueService();
      await registerJobHandlers(wiredQueue as any);
      await wiredQueue.handlers['backup:create']({ type: 'manual' }, { retryCount: 0, retryLimit: 2 });
      await wiredQueue.handlers['backup:daily']({}, { retryCount: 0, retryLimit: 2 });

      expect(fakeCopier.logStartup.callCount).toBe(1);
      expect(createBackupStub.callCount).toBe(2);
      const [manualService, dailyService] = createBackupStub.thisValues;
      expect(manualService).toBe(dailyService);
      expect((manualService as any).offsiteCopy).toBe(fakeCopier);
      // With a copier that resolves false, retention still runs after each createBackup that resolves.
      expect(enforceRetentionStub.callCount).toBe(2);
    });

    it('builds no copier and logs no startup line when no destination is configured', async () => {
      sandbox.stub(OffsiteCopyService, 'fromConfig').returns(null);
      const logStartup = sandbox.spy(OffsiteCopyService.prototype, 'logStartup');
      createBackupStub.resolves(metadata);

      const unwiredQueue = new FakeJobQueueService();
      await registerJobHandlers(unwiredQueue as any);
      await unwiredQueue.handlers['backup:daily']({}, { retryCount: 0, retryLimit: 2 });

      expect(logStartup.called).toBe(false);
      expect((createBackupStub.firstCall.thisValue as any).offsiteCopy).toBeNull();
    });

    it.each([
      { name: 'true when a destination is configured', copier: { configError: null }, expected: true },
      // A misconfigured copier fails every copy. Recorded as off, that would
      // never look stale and nobody would be told.
      { name: 'true when the destination is misconfigured', copier: { configError: 'bad prefix' }, expected: true },
      { name: 'false when no destination is configured', copier: null, expected: false },
    ])('records at startup: $name', async ({ copier, expected }) => {
      const service = copier && { ...copier, logStartup: sandbox.stub(), copy: sandbox.stub() };
      sandbox.stub(OffsiteCopyService, 'fromConfig').returns(service as unknown as OffsiteCopyService | null);
      // beforeEach already registered handlers once
      recordConfiguredStub.resetHistory();

      await registerJobHandlers(new FakeJobQueueService() as any);

      expect(recordConfiguredStub.args).toEqual([[expected]]);
    });
  });

  describe('instances:refresh handler', () => {
    it('is scheduled on the configured housekeeping.instances.schedule', () => {
      expect(queue.handlers['instances:refresh']).toBeDefined();
      expect(queue.schedules['instances:refresh']).toBe(config.get<string>('housekeeping.instances.schedule'));
    });

    it('refreshes every event instance through the calendar interface', async () => {
      const refresh = sandbox.stub(CalendarInterface.prototype, 'refreshAllEventInstances')
        .resolves({ refreshed: 3, failed: 1 });

      await queue.handlers['instances:refresh']({});

      expect(refresh.callCount).toBe(1);
    });

    it('re-throws a failure of the run so pg-boss records it', async () => {
      const failure = new Error('database unavailable');
      sandbox.stub(CalendarInterface.prototype, 'refreshAllEventInstances').rejects(failure);

      await expect(queue.handlers['instances:refresh']({})).rejects.toBe(failure);
    });
  });

  describe('moderation:unverified-report-cleanup', () => {
    it('is scheduled daily at 3:30 AM and runs the cleanup', async () => {
      expect(queue.schedules['moderation:unverified-report-cleanup']).toBe('30 3 * * *');

      await queue.handlers['moderation:unverified-report-cleanup']({});

      expect(UnverifiedReportCleanupService.prototype.cleanupExpiredUnverifiedReports.callCount).toBe(1);
    });

    it('re-throws a failure of the run so pg-boss records it', async () => {
      const failure = new Error('database unavailable');
      (UnverifiedReportCleanupService.prototype.cleanupExpiredUnverifiedReports as sinon.SinonStub).rejects(failure);

      await expect(queue.handlers['moderation:unverified-report-cleanup']({})).rejects.toBe(failure);
    });
  });

  describe('monitored queue inventory', () => {
    it('reports exactly the queues the worker registers', () => {
      // MONITORED_QUEUES is a hand-maintained copy of the worker's
      // registrations, and the metrics endpoint zero-fills any queue in it
      // that pg-boss has no rows for. A queue dropped from the worker but left
      // in the list would therefore publish `failed_jobs 0` forever and the
      // operator's alert would never fire — the one case where zero-filling
      // becomes a genuinely fake zero. Anchor the copy to its source.
      expect([...MONITORED_QUEUES].sort()).toEqual(Object.keys(queue.handlers).sort());
    });
  });
});
