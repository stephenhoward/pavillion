import { OffsiteCopyStateEntity, OFFSITE_COPY_STATE_KEY } from '@/server/housekeeping/entity/offsite-copy-state';
import { createLogger } from '@/server/common/helper/logger';

const logger = createLogger('housekeeping');

/** Off-host backup copy state as read back by the web process. */
export interface OffsiteCopyState {
  /** Whether off-host copies are configured on this instance. */
  enabled: boolean;
  /**
   * When a copy last succeeded; null when none has. Kept while copies are
   * turned off, so ignore it when `enabled` is false.
   */
  lastSuccessAt: Date | null;
  /** When the worker last wrote this state. */
  writtenAt: Date;
}

/**
 * Reads and writes the off-host backup copy state.
 *
 * The worker writes it; the metrics endpoint and the admin status panel read
 * it from the web process.
 *
 * Neither write ever rejects: this is bookkeeping around a backup, and a
 * failure to record a copy must not fail the backup or the worker's startup.
 */
export default class OffsiteCopyStateService {
  /**
   * Records whether off-host copies are configured.
   *
   * Leaves the last success alone, so turning copies off and on again keeps
   * the history.
   *
   * @param enabled - Whether off-host copies are configured
   */
  async recordConfigured(enabled: boolean): Promise<void> {
    await this.write({ enabled }, ['enabled', 'written_at']);
  }

  /**
   * Records a successful off-host copy.
   *
   * Leaves an existing row's `enabled` alone. If there is no row, because the
   * startup write failed, it creates one as enabled: a copy that succeeded was
   * configured.
   *
   * @param at - When the copy completed
   */
  async recordSuccess(at: Date): Promise<void> {
    await this.write({ enabled: true, last_success_at: at }, ['last_success_at', 'written_at']);
  }

  /**
   * Reads the current state. Database errors reach the caller, which decides
   * how to degrade.
   *
   * @returns The state, or null when the worker has never recorded one
   */
  async getState(): Promise<OffsiteCopyState | null> {
    const row = await OffsiteCopyStateEntity.findByPk(OFFSITE_COPY_STATE_KEY);
    if (!row) {
      return null;
    }

    return {
      enabled: row.enabled,
      lastSuccessAt: row.last_success_at,
      writtenAt: row.written_at,
    };
  }

  /**
   * Upserts the single row, logging a failure instead of throwing it.
   *
   * @param values - Column values for a newly created row
   * @param updateColumns - The columns to overwrite when the row already exists
   */
  private async write(
    values: { enabled: boolean; last_success_at?: Date },
    updateColumns: (keyof OffsiteCopyStateEntity)[],
  ): Promise<void> {
    try {
      await OffsiteCopyStateEntity.upsert({
        state_key: OFFSITE_COPY_STATE_KEY,
        written_at: new Date(),
        ...values,
      }, {
        fields: updateColumns,
      });
    }
    catch (error) {
      // Only the name: a Sequelize error can carry the query text.
      logger.warn(
        { errorName: error instanceof Error ? error.name : 'Unknown' },
        'Off-host copy state not recorded',
      );
    }
  }
}
