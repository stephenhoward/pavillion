import * as fs from 'fs';
import config from 'config';
import { BackupEntity } from '@/server/housekeeping/entity/backup';
import { logError } from '@/server/common/helper/error-logger';
import { createLogger } from '@/server/common/helper/logger';
import DiskMonitorService from '@/server/housekeeping/service/disk-monitor';

const logger = createLogger('housekeeping');

/**
 * Storage statistics for backup storage volume
 */
export interface StorageStats {
  totalSize: number;      // Total size of all backups in bytes
  count: number;          // Number of backups
  freeSpace: number;      // Bytes available to unprivileged users (bavail), as df's Avail
  totalSpace: number;     // Total space on volume in bytes
  usedPercent: number;    // Used percentage as df reports it: used / (used + avail)
  freeSpacePercent: number; // 100 - usedPercent
}

/**
 * Storage service for managing backup files and storage statistics.
 *
 * Provides operations for listing, retrieving, and deleting backup files,
 * as well as monitoring storage usage on the backup volume.
 */
export default class StorageService {
  private backupPath: string;

  constructor() {
    this.backupPath = config.get<string>('housekeeping.backup.path');
  }

  /**
   * Lists all backup metadata, sorted by creation date descending.
   *
   * @returns Array of backup entities
   */
  async listBackups(): Promise<BackupEntity[]> {
    return await BackupEntity.findAll({
      order: [['created_at', 'DESC']],
    });
  }

  /**
   * Gets details for a single backup by ID.
   *
   * @param id - Backup ID
   * @returns Backup entity or null if not found
   */
  async getBackup(id: string): Promise<BackupEntity | null> {
    return await BackupEntity.findByPk(id);
  }

  /**
   * Deletes a backup file from the filesystem.
   *
   * This is a low-level operation that only handles file deletion.
   * Metadata updates should be handled by the caller.
   *
   * @param filename - Full path to backup file
   */
  async deleteBackupFile(filename: string): Promise<void> {
    try {
      if (fs.existsSync(filename)) {
        fs.unlinkSync(filename);
        logger.info({ filename }, 'Deleted backup file');
      }
      else {
        logger.warn({ filename }, 'Backup file not found, skipping deletion');
      }
    }
    catch (error) {
      logError(error, `[Housekeeping] Failed to delete backup file ${filename}`);
      throw error;
    }
  }

  /**
   * Gets storage statistics for the backup volume.
   *
   * @returns Storage statistics including total size, count, and free space
   */
  async getStorageStats(): Promise<StorageStats> {
    try {
      // Get all backups to calculate total size
      const backups = await BackupEntity.findAll();

      const totalSize = backups.reduce((sum, backup) => sum + Number(backup.size_bytes), 0);
      const count = backups.length;

      // Same figures the disk alert and admin status panel report
      const usage = await new DiskMonitorService().checkDiskUsage(this.backupPath);

      const totalSpace = Number(usage.totalBytes);
      const freeSpace = Number(usage.freeBytes);
      const usedPercent = usage.percentageUsed;
      const freeSpacePercent = 100 - usedPercent;

      return {
        totalSize,
        count,
        freeSpace,
        totalSpace,
        usedPercent,
        freeSpacePercent,
      };
    }
    catch (error) {
      logError(error, '[Housekeeping] Failed to get storage stats');
      throw error;
    }
  }
}
