import { Model, Table, Column, PrimaryKey, ForeignKey, DataType } from 'sequelize-typescript';
import { FundingEvent } from '@/common/model/funding-plan';
import { FundingPlanEntity } from './funding_plan';
import db from '@/server/common/entity/db';

@Table({
  tableName: 'funding_event',
  indexes: [
    {
      // One row per provider event: the key processWebhookEvent dedupes on,
      // held by the database so a concurrent redelivery cannot slip past the
      // read-then-write check. Unscoped because Stripe event ids are globally
      // unique.
      unique: true,
      fields: ['provider_event_id'],
      name: 'idx_funding_event_one_per_provider_event',
    },
  ],
})
class FundingEventEntity extends Model {
  @PrimaryKey
  @Column({ type: DataType.UUID })
  declare id: string;

  /**
   * The local funding plan the event applied to. FundingService writes a row
   * only once a plan resolves, so new rows always carry one; the column stays
   * nullable because the migrated schema declares it so (with a real
   * REFERENCES constraint and ON DELETE CASCADE), and rows written before
   * that rule may hold NULL.
   */
  @ForeignKey(() => FundingPlanEntity)
  @Column({ type: DataType.UUID, allowNull: true })
  declare funding_plan_id: string | null;

  @Column({ type: DataType.STRING })
  declare event_type: string;

  @Column({ type: DataType.STRING })
  declare provider_event_id: string;

  /**
   * Minimal JSON summary of the provider event.
   *
   * Data minimization (DEC-004): never store the raw provider event graph
   * here. It carries customer, payment-method and billing-address objects
   * that Pavillion has no reason to retain. FundingService builds the summary
   * that gets written — see its summarizeProviderEvent.
   *
   * No row predates that rule: no instance has processed a provider event
   * yet, so the column has never held a raw event object and there is no
   * residue to backfill away. Whether the column itself survives a retention
   * policy is a separate question.
   */
  @Column({ type: DataType.JSON })
  declare payload: string; // JSON string

  @Column({ type: DataType.DATE, allowNull: true })
  declare processed_at: Date | null;

  /**
   * Convert entity to domain model
   */
  toModel(): FundingEvent {
    const event = new FundingEvent(this.id);
    event.fundingPlanId = this.funding_plan_id;
    event.eventType = this.event_type;
    event.providerEventId = this.provider_event_id;
    event.payload = typeof this.payload === 'string' ? this.payload : JSON.stringify(this.payload);
    event.processedAt = this.processed_at;
    return event;
  }

  /**
   * Convert domain model to entity
   */
  static fromModel(event: FundingEvent): FundingEventEntity {
    return FundingEventEntity.build({
      id: event.id,
      funding_plan_id: event.fundingPlanId,
      event_type: event.eventType,
      provider_event_id: event.providerEventId,
      payload: event.payload,
      processed_at: event.processedAt,
    });
  }
}

db.addModels([FundingEventEntity]);

export { FundingEventEntity };
