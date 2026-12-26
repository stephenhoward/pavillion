import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import config from 'config';
import StatusService from '@/server/housekeeping/service/status';
import DiskSnapshotService, { BACKUP_PATH_STAT_KEY } from '@/server/housekeeping/service/disk-snapshot';
import DrillService from '@/server/housekeeping/service/drill';
import OffsiteCopyStateService from '@/server/housekeeping/service/offsite-copy-state';
import { BackupEntity } from '@/server/housekeeping/entity/backup';

vi.mock('@/server/housekeeping/entity/backup');

// Disk usage reaches the dashboard through the worker-written snapshot, not
// through a statfs in this process: the app container does not mount the
// backup volume.
const healthySnapshot = {
  statKey: BACKUP_PATH_STAT_KEY,
  path: '/backups',
  totalBytes: 100000000000,
  usedBytes: 50000000000,
  freeBytes: 50000000000,
  percentageUsed: 50.0,
  writtenAt: new Date('2026-01-13T03:00:00.000Z'),
};

describe('StatusService', () => {
  let service: StatusService;

  beforeEach(() => {
    service = new StatusService();
    vi.clearAllMocks();
    vi.spyOn(DrillService.prototype, 'getLastSuccessful').mockResolvedValue(null);
    vi.spyOn(OffsiteCopyStateService.prototype, 'getState').mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('assembles backup, disk, alert, and retention sections', async () => {
    vi.mocked(BackupEntity.findOne).mockResolvedValue({
      created_at: new Date('2026-01-13T02:00:00.000Z'),
      size_bytes: 1024000,
      type: 'scheduled',
    } as any);
    vi.mocked(BackupEntity.count).mockResolvedValue(3);
    vi.spyOn(DiskSnapshotService.prototype, 'getSnapshot').mockResolvedValue(healthySnapshot);

    const status = await service.getStatus();

    expect(status.lastBackup).toEqual({
      date: '2026-01-13T02:00:00.000Z',
      size: 1024000,
      type: 'scheduled',
    });
    expect(status.diskUsage).toEqual({
      percentageUsed: 50.0,
      totalBytes: '100000000000',
      usedBytes: '50000000000',
      freeBytes: '50000000000',
      measuredAt: '2026-01-13T03:00:00.000Z',
    });
    expect(status.alerts).toEqual(['ok']);
    expect(status.retentionStats.daily).toEqual({
      current: 3,
      target: config.get<number>('housekeeping.backup.retention.daily'),
    });
    // Schedule is "0 2 * * *", so the next backup is the next 02:00 boundary.
    expect(status.nextBackup).not.toBeNull();
    expect(status.nextBackup).toMatch(/T02:00:00/);
  });

  it('reports a null disk usage and an ok alert before the worker writes a snapshot', async () => {
    vi.mocked(BackupEntity.findOne).mockResolvedValue(null);
    vi.mocked(BackupEntity.count).mockResolvedValue(0);
    vi.spyOn(DiskSnapshotService.prototype, 'getSnapshot').mockResolvedValue(null);

    const status = await service.getStatus();

    expect(status.diskUsage).toBeNull();
    expect(status.alerts).toEqual(['ok']);
    expect(status.retentionStats.weekly.current).toBe(0);
  });

  it('reports a null last backup when the backup lookup fails', async () => {
    vi.mocked(BackupEntity.findOne).mockRejectedValue(new Error('connection refused'));
    vi.mocked(BackupEntity.count).mockResolvedValue(0);
    vi.spyOn(DiskSnapshotService.prototype, 'getSnapshot').mockResolvedValue(healthySnapshot);

    const status = await service.getStatus();

    expect(status.lastBackup).toBeNull();
    expect(status.diskUsage).not.toBeNull();
  });

  it('falls back to zeroed retention counts when the count query fails', async () => {
    vi.mocked(BackupEntity.findOne).mockResolvedValue(null);
    vi.mocked(BackupEntity.count).mockRejectedValue(new Error('connection refused'));
    vi.spyOn(DiskSnapshotService.prototype, 'getSnapshot').mockResolvedValue(healthySnapshot);

    const status = await service.getStatus();

    expect(status.retentionStats).toEqual({
      daily: { current: 0, target: config.get<number>('housekeeping.backup.retention.daily') },
      weekly: { current: 0, target: config.get<number>('housekeeping.backup.retention.weekly') },
      monthly: { current: 0, target: config.get<number>('housekeeping.backup.retention.monthly') },
    });
  });

  it('raises a critical alert when disk usage passes the critical threshold', async () => {
    vi.mocked(BackupEntity.findOne).mockResolvedValue(null);
    vi.mocked(BackupEntity.count).mockResolvedValue(0);
    vi.spyOn(DiskSnapshotService.prototype, 'getSnapshot').mockResolvedValue({
      ...healthySnapshot,
      usedBytes: 92000000000,
      freeBytes: 8000000000,
      percentageUsed: 92.0,
    });

    const status = await service.getStatus();

    expect(status.alerts).toEqual(['critical']);
  });

  describe('lastSuccessfulDrill', () => {
    beforeEach(() => {
      vi.mocked(BackupEntity.findOne).mockResolvedValue(null);
      vi.mocked(BackupEntity.count).mockResolvedValue(0);
      vi.spyOn(DiskSnapshotService.prototype, 'getSnapshot').mockResolvedValue(null);
    });

    it('maps the newest passing drill to an ISO date and filename', async () => {
      vi.spyOn(DrillService.prototype, 'getLastSuccessful').mockResolvedValue({
        id: 'drill-1',
        backupFilename: 'pavillion_20260113_020000_scheduled.dump',
        ranAt: new Date('2026-01-14T04:30:00.000Z'),
        passed: true,
        detail: null,
      });

      const status = await service.getStatus();

      expect(status.lastSuccessfulDrill).toEqual({
        date: '2026-01-14T04:30:00.000Z',
        backupFilename: 'pavillion_20260113_020000_scheduled.dump',
        checksSkipped: false,
      });
    });

    it('flags a pass whose detail records skipped checks', async () => {
      vi.spyOn(DrillService.prototype, 'getLastSuccessful').mockResolvedValue({
        id: 'drill-2',
        backupFilename: 'pavillion_20260113_020000_scheduled.dump',
        ranAt: new Date('2026-01-14T04:30:00.000Z'),
        passed: true,
        detail: 'skipped: application checks',
      });

      const status = await service.getStatus();

      expect(status.lastSuccessfulDrill?.checksSkipped).toBe(true);
    });

    it('does not flag a pass whose detail merely mentions skipping', async () => {
      vi.spyOn(DrillService.prototype, 'getLastSuccessful').mockResolvedValue({
        id: 'drill-3',
        backupFilename: 'pavillion_20260113_020000_scheduled.dump',
        ranAt: new Date('2026-01-14T04:30:00.000Z'),
        passed: true,
        detail: 'nothing skipped:',
      });

      const status = await service.getStatus();

      expect(status.lastSuccessfulDrill?.checksSkipped).toBe(false);
    });

    it('reports null when no drill has ever passed', async () => {
      const status = await service.getStatus();

      expect(status.lastSuccessfulDrill).toBeNull();
    });

    it('reports null without failing the status when the drill lookup throws', async () => {
      vi.spyOn(DrillService.prototype, 'getLastSuccessful').mockRejectedValue(new Error('relation "backup_drill" does not exist'));

      const status = await service.getStatus();

      expect(status.lastSuccessfulDrill).toBeNull();
      expect(status.alerts).toEqual(['ok']);
    });
  });

  describe('offsiteCopy', () => {
    const writtenAt = new Date('2026-01-14T00:00:00.000Z');
    const lastSuccessAt = new Date('2026-01-13T02:05:00.000Z');

    beforeEach(() => {
      vi.mocked(BackupEntity.findOne).mockResolvedValue(null);
      vi.mocked(BackupEntity.count).mockResolvedValue(0);
      vi.spyOn(DiskSnapshotService.prototype, 'getSnapshot').mockResolvedValue(null);
    });

    it.each([
      ['an ISO date after a successful copy', { enabled: true, lastSuccessAt, writtenAt }, { date: '2026-01-13T02:05:00.000Z' }],
      ['a null date when configured but no copy has succeeded', { enabled: true, lastSuccessAt: null, writtenAt }, { date: null }],
      ['null when copies are off, even if one succeeded earlier', { enabled: false, lastSuccessAt, writtenAt }, null],
      ['null when the worker has recorded no state', null, null],
    ])('reports %s', async (_label, state, expected) => {
      vi.spyOn(OffsiteCopyStateService.prototype, 'getState').mockResolvedValue(state);

      const status = await service.getStatus();

      expect(status.offsiteCopy).toEqual(expected);
    });

    it('reports null without failing the status when the state read throws', async () => {
      vi.spyOn(OffsiteCopyStateService.prototype, 'getState').mockRejectedValue(new Error('connection refused'));

      const status = await service.getStatus();

      expect(status.offsiteCopy).toBeNull();
      expect(status.alerts).toEqual(['ok']);
    });
  });
});
