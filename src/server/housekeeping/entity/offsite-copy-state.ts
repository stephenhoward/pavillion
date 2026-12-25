import { Model, Column, Table, DataType, PrimaryKey } from 'sequelize-typescript';
import db from '@/server/common/entity/db';

/** The `state_key` of the table's only row. */
export const OFFSITE_COPY_STATE_KEY = 'offsite_copy';

/**
 * Off-host backup copy state written by the worker process.
 *
 * The table is a single-row upsert, not an append log: only a successful copy
 * writes `last_success_at`, so overwriting the row loses nothing a consumer
 * reads, and a growing table would need its own retention job.
 *
 * It is deliberately not a column on `backup_metadata`. GFS retention prunes
 * backup rows, so if copies stopped, the last copied backup would eventually be
 * pruned and take its timestamp with it. That turns a stale signal into an
 * absent one, which a monitor would read as "off". Retention never touches this
 * row.
 */
@Table({ tableName: 'backup_offsite_copy_state', timestamps: false })
class OffsiteCopyStateEntity extends Model {

  /** Always `OFFSITE_COPY_STATE_KEY`. */
  @PrimaryKey
  @Column({ type: DataType.STRING, allowNull: false })
  declare state_key: string;

  /** Whether off-host copies are configured on this instance. */
  @Column({ type: DataType.BOOLEAN, allowNull: false })
  declare enabled: boolean;

  /** When a copy last succeeded; null when none has. */
  @Column({ type: DataType.DATE, allowNull: true })
  declare last_success_at: Date | null;

  /** When this row was last written, at worker startup or after a successful copy. */
  @Column({ type: DataType.DATE, allowNull: false })
  declare written_at: Date;
}

db.addModels([OffsiteCopyStateEntity]);

export { OffsiteCopyStateEntity };
