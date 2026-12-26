import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { DateTime } from 'luxon';
import BackupService from '@/server/housekeeping/service/backup';
import config from 'config';
import * as fs from 'fs';
import * as path from 'path';

// createLogger returns a new pino child per call, and pino is silent under
// test, so the module is mocked to record what would have been logged.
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

import type OffsiteCopyService from '@/server/housekeeping/service/offsite-copy';
import OffsiteCopyStateService from '@/server/housekeeping/service/offsite-copy-state';
import { BackupEntity } from '@/server/housekeeping/entity/backup';
import { BackupCreateError } from '@/common/exceptions/housekeeping';

// Mock fs (a non-built-in wrapper that can be mocked) and the database entity.
// Note: child_process is a Node.js built-in and cannot be mocked via vi.mock() in
// ESM environments. Instead, we spy on BackupService.executeCommand() directly,
// which is a protected method exposed for exactly this purpose.
vi.mock('fs', async (importOriginal) => {
  // vitest 4 no longer automocks a Node builtin from a bare vi.mock('fs');
  // rebuild the automock so every fs function is an inert vi.fn().
  const actual = await importOriginal<typeof import('fs')>();
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [name, typeof value === 'function' ? vi.fn() : value]),
  );
});
vi.mock('@/server/housekeeping/entity/backup', () => ({
  BackupEntity: {
    create: vi.fn(),
  },
}));

describe('BackupService', () => {
  let service: BackupService;

  beforeEach(() => {
    service = new BackupService();
    vi.clearAllMocks();
    logCalls.length = 0;

    // Spy on the protected executeCommand method to prevent real execFile calls.
    // This avoids the need to mock the Node.js child_process built-in module, which
    // is non-configurable in ESM environments and cannot be replaced via vi.mock().
    // In the SQLite test environment this spy is not invoked (writeFileSync is used
    // instead), but it guards against accidental pg_dump invocations.
    vi.spyOn(service as any, 'executeCommand').mockResolvedValue(undefined);

    // Stub writeFileSync so the SQLite stub-file write is a no-op in tests
    vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.statSync).mockReturnValue({ size: 5000 } as any);
    vi.mocked(BackupEntity.create).mockResolvedValue({} as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('createBackup', () => {
    it('should write stub file for SQLite without calling executeCommand', async () => {
      const execSpy = vi.spyOn(service as any, 'executeCommand').mockResolvedValue(undefined);

      const result = await service.createBackup('manual');

      // SQLite path: executeCommand (pg_dump) must never be invoked
      expect(execSpy).not.toHaveBeenCalled();
      // A stub file must be written directly via fs.writeFileSync
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringMatching(/\.dump$/),
        'test backup',
      );
      expect(result.filename).toMatch(/^pavillion_\d{8}_\d{6}_manual\.dump$/);
      expect(result.type).toBe('manual');
    });

    it('should generate filename with timestamp and type', async () => {
      const result = await service.createBackup('scheduled');

      // Verify filename format: pavillion_YYYYMMDD_HHMMSS_<type>.dump
      expect(result.filename).toMatch(/^pavillion_\d{8}_\d{6}_scheduled\.dump$/);

      // Should be today's date
      const now = DateTime.now();
      const datePrefix = now.toFormat('yyyyMMdd');
      expect(result.filename).toContain(datePrefix);
    });

    it('should generate filenames the restore drill can date', () => {
      // scripts/restore-drill.sh reads a dump's age from its filename with this
      // exact pattern (DUMP_FILENAME_PATTERN). A format change that breaks it
      // would fail every drill's dump-fresh check.
      const drillPattern = /^pavillion_[0-9]{8}_[0-9]{6}_[a-z]+\.dump$/;
      const timestamp = DateTime.fromISO('2026-03-15T02:00:00');

      for (const type of ['manual', 'scheduled']) {
        const filename = (service as any).generateFilename(timestamp, type);
        expect(filename).toMatch(drillPattern);
        expect(filename).toBe(`pavillion_20260315_020000_${type}.dump`);
      }
    });

    it('should categorize backup correctly based on date', async () => {
      // Test monthly (1st of month)
      const now = DateTime.now().set({ day: 1, hour: 12 });
      const category = service.categorizeBackup(now);
      expect(category).toBe('monthly');
    });

    it('should verify backup file exists and has minimum size', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockReturnValue({ size: 5000 } as any);

      const result = await service.createBackup('manual');
      expect(result.verified).toBe(true);
      expect(result.size_bytes).toBe(5000);
    });

    it('should mark as unverified if file does not exist', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      const result = await service.createBackup('manual');
      expect(result.verified).toBe(false);
    });

    it('should mark as unverified if file size is below minimum threshold', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockReturnValue({ size: 500 } as any); // Below 1KB minimum

      const result = await service.createBackup('manual');
      expect(result.verified).toBe(false);
    });

    describe('error wrapping', () => {
      it('should wrap pg_dump (executeCommand) failures in BackupCreateError', async () => {
        // Force the PostgreSQL code path so executeCommand is invoked
        const buildArgsSpy = vi.spyOn(service as any, 'buildPgDumpArgs').mockReturnValue({
          file: 'pg_dump',
          args: ['-Fc', '-f', '/tmp/x'],
          env: process.env,
        });
        const originalError = new Error('pg_dump exited with code 1');
        vi.spyOn(service as any, 'executeCommand').mockRejectedValue(originalError);

        let caught: unknown;
        try {
          await service.createBackup('scheduled');
        }
        catch (e) {
          caught = e;
        }

        expect(caught).toBeInstanceOf(BackupCreateError);
        const wrapped = caught as BackupCreateError;
        expect(wrapped.message).toBe('pg_dump exited with code 1');
        expect(wrapped.filename).toMatch(/^pavillion_\d{8}_\d{6}_scheduled\.dump$/);
        expect(wrapped.cause).toBe(originalError);

        buildArgsSpy.mockRestore();
      });

      it('should wrap fs.writeFileSync failures in BackupCreateError (SQLite path)', async () => {
        const originalError = new Error('EACCES: permission denied');
        vi.mocked(fs.writeFileSync).mockImplementation(() => {
          throw originalError;
        });

        let caught: unknown;
        try {
          await service.createBackup('manual');
        }
        catch (e) {
          caught = e;
        }

        expect(caught).toBeInstanceOf(BackupCreateError);
        const wrapped = caught as BackupCreateError;
        expect(wrapped.message).toBe('EACCES: permission denied');
        expect(wrapped.filename).toMatch(/^pavillion_\d{8}_\d{6}_manual\.dump$/);
        expect(wrapped.cause).toBe(originalError);
      });

      it('should wrap BackupEntity.create failures in BackupCreateError', async () => {
        const originalError = new Error('database connection lost');
        vi.mocked(BackupEntity.create).mockRejectedValue(originalError);

        let caught: unknown;
        try {
          await service.createBackup('scheduled');
        }
        catch (e) {
          caught = e;
        }

        expect(caught).toBeInstanceOf(BackupCreateError);
        const wrapped = caught as BackupCreateError;
        expect(wrapped.message).toBe('database connection lost');
        expect(wrapped.filename).toMatch(/^pavillion_\d{8}_\d{6}_scheduled\.dump$/);
        expect(wrapped.cause).toBe(originalError);
      });
    });

    it('should record backup metadata', async () => {
      const result = await service.createBackup('manual');

      // Verify metadata structure
      expect(result).toHaveProperty('id');
      expect(result).toHaveProperty('filename');
      expect(result).toHaveProperty('size_bytes');
      expect(result).toHaveProperty('created_at');
      expect(result).toHaveProperty('type');
      expect(result).toHaveProperty('category');
      expect(result).toHaveProperty('verified');
      expect(result).toHaveProperty('storage_location');

      expect(result.type).toBe('manual');
      expect(result.storage_location).toBe(config.get('housekeeping.backup.path'));

      // Verify database save was called
      expect(BackupEntity.create).toHaveBeenCalledWith({
        id: expect.any(String),
        filename: expect.stringMatching(/^pavillion_\d{8}_\d{6}_manual\.dump$/),
        size_bytes: 5000,
        created_at: expect.any(Date),
        type: 'manual',
        category: expect.stringMatching(/^(daily|weekly|monthly)$/),
        verified: true,
        storage_location: config.get('housekeeping.backup.path'),
      });
    });

    describe('off-host copy', () => {
      let copy: ReturnType<typeof vi.fn>;
      let copyingService: BackupService;
      let recordSuccess: MockInstance<OffsiteCopyStateService['recordSuccess']>;

      beforeEach(() => {
        copy = vi.fn().mockResolvedValue(true);
        recordSuccess = vi.spyOn(OffsiteCopyStateService.prototype, 'recordSuccess').mockResolvedValue(undefined);
        copyingService = new BackupService({ copy } as unknown as OffsiteCopyService);
        vi.spyOn(copyingService as any, 'executeCommand').mockResolvedValue(undefined);
      });

      it('should copy a verified backup once, by its full path, after saving its row', async () => {
        const result = await copyingService.createBackup('scheduled');

        expect(result.verified).toBe(true);
        expect(copy).toHaveBeenCalledTimes(1);
        expect(copy).toHaveBeenCalledWith(path.join(config.get<string>('housekeeping.backup.path'), result.filename));
        expect(vi.mocked(BackupEntity.create).mock.invocationCallOrder[0])
          .toBeLessThan(copy.mock.invocationCallOrder[0]);
      });

      it('should never copy an unverified backup', async () => {
        vi.mocked(fs.statSync).mockReturnValue({ size: 500 } as any);

        const result = await copyingService.createBackup('manual');

        expect(result.verified).toBe(false);
        expect(copy).not.toHaveBeenCalled();
      });

      it('should resolve the same metadata, keeping the row and the file, when the copy fails', async () => {
        copy.mockResolvedValue(false);

        const result = await copyingService.createBackup('manual');

        expect(result).toMatchObject({ verified: true, size_bytes: 5000, type: 'manual' });
        expect(BackupEntity.create).toHaveBeenCalledTimes(1);
        expect(BackupEntity.create).toHaveBeenCalledWith(expect.objectContaining({ id: result.id, filename: result.filename }));
        expect(fs.unlinkSync).not.toHaveBeenCalled();
        expect(fs.rmSync).not.toHaveBeenCalled();
      });

      it('should resolve the same metadata, keeping the row and the file, when the copier throws', async () => {
        copy.mockRejectedValue(new Error('logger exploded'));

        const result = await copyingService.createBackup('manual');

        expect(result).toMatchObject({ verified: true, size_bytes: 5000, type: 'manual' });
        expect(BackupEntity.create).toHaveBeenCalledTimes(1);
        expect(fs.unlinkSync).not.toHaveBeenCalled();
        expect(fs.rmSync).not.toHaveBeenCalled();
      });

      it('should not copy when saving the row fails', async () => {
        vi.mocked(BackupEntity.create).mockRejectedValue(new Error('database connection lost'));

        await expect(copyingService.createBackup('manual')).rejects.toBeInstanceOf(BackupCreateError);
        expect(copy).not.toHaveBeenCalled();
      });

      describe('success state', () => {
        const startedAt = new Date('2026-11-14T02:00:00Z');
        const copyDurationMs = 90_000;

        beforeEach(() => {
          vi.useFakeTimers({ now: startedAt, toFake: ['Date'] });
        });

        afterEach(() => {
          vi.useRealTimers();
        });

        it('should record a successful copy once, at the time the copy finished', async () => {
          copy.mockImplementation(async () => {
            vi.setSystemTime(startedAt.getTime() + copyDurationMs);
            return true;
          });

          const result = await copyingService.createBackup('scheduled');

          expect(result.created_at).toEqual(startedAt);
          expect(recordSuccess).toHaveBeenCalledTimes(1);
          expect(recordSuccess).toHaveBeenCalledWith(new Date(startedAt.getTime() + copyDurationMs));
        });

        it('should record nothing when the copy fails', async () => {
          copy.mockResolvedValue(false);

          await copyingService.createBackup('scheduled');

          expect(copy).toHaveBeenCalledTimes(1);
          expect(recordSuccess).not.toHaveBeenCalled();
        });

        it('should record nothing when the copier throws', async () => {
          copy.mockRejectedValue(new Error('logger exploded'));

          await copyingService.createBackup('scheduled');

          expect(recordSuccess).not.toHaveBeenCalled();
        });

        it('should resolve the same metadata, and log only the error name, when the state write throws', async () => {
          recordSuccess.mockRejectedValue(new Error('INSERT failed: marker-query-text'));

          const result = await copyingService.createBackup('manual');

          expect(recordSuccess).toHaveBeenCalledTimes(1);
          expect(BackupEntity.create).toHaveBeenCalledTimes(1);
          expect(BackupEntity.create).toHaveBeenCalledWith(result);
          expect(result).toMatchObject({ verified: true, size_bytes: 5000, type: 'manual', created_at: startedAt });
          // The whole list, so a 'copy threw' line or a logged error object fails here.
          expect(logCalls.filter(([level]) => level !== 'info')).toStrictEqual([
            ['warn', { errorName: 'Error' }, 'Recording the off-host copy threw; backup and copy kept'],
          ]);
          expect(logCalls.flat()).not.toContain('Off-host backup copy threw; backup kept');
          expect(JSON.stringify(logCalls)).not.toContain('marker-query-text');
        });
      });
    });
  });

  describe('categorizeBackup', () => {
    it('should categorize as monthly on 1st of month', () => {
      const firstOfMonth = DateTime.now().set({ day: 1 });
      const category = service.categorizeBackup(firstOfMonth);
      expect(category).toBe('monthly');
    });

    it('should categorize as weekly on Sunday', () => {
      // Find next Sunday
      let sunday = DateTime.now();
      while (sunday.weekday !== 7) { // 7 is Sunday in Luxon
        sunday = sunday.plus({ days: 1 });
      }

      // Make sure it's not the 1st (which would be monthly)
      if (sunday.day !== 1) {
        const category = service.categorizeBackup(sunday);
        expect(category).toBe('weekly');
      }
      else {
        // If Sunday is the 1st, test with next Sunday
        const nextSunday = sunday.plus({ days: 7 });
        const category = service.categorizeBackup(nextSunday);
        expect(category).toBe('weekly');
      }
    });

    it('should categorize as daily for regular days', () => {
      // Find a day that's not Sunday and not 1st of month
      let regularDay = DateTime.now();
      while (regularDay.weekday === 7 || regularDay.day === 1) {
        regularDay = regularDay.plus({ days: 1 });
      }

      const category = service.categorizeBackup(regularDay);
      expect(category).toBe('daily');
    });
  });
});
