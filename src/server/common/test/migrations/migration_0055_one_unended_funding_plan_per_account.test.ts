import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Sequelize, DataTypes } from 'sequelize';
import migration from '../../../../../migrations/0055_one_unended_funding_plan_per_account';

const ACCOUNT_INDEX = 'idx_funding_plan_one_unended_per_account';
const SUBSCRIPTION_INDEX = 'idx_funding_plan_one_per_provider_subscription';
const EVENT_INDEX = 'idx_funding_event_one_per_provider_event';

/**
 * Migration 0055 adds the three funding uniqueness indexes: one unended plan
 * per account, one plan per provider subscription, one event row per provider
 * event.
 *
 * The entities already declare these indexes, so a synced schema would refuse
 * the duplicate rows this test needs to seed. The pre-migration tables are
 * built by hand, carrying only the columns the migration reads plus a few
 * distinctive values (status, amount, customer id) used to prove the refusal
 * names ids and nothing else — its text lands in deploy logs.
 *
 * The pre-flight is the part the entity declarations cannot reach: which of
 * two live plans an account keeps is a billing judgement, so the migration
 * must refuse, name the rows, and add no index rather than pick one.
 */
describe('Migration 0055: one unended funding plan per account', () => {
  let sequelize: Sequelize;

  beforeEach(async () => {
    sequelize = new Sequelize({
      dialect: 'sqlite',
      storage: ':memory:',
      logging: false,
    });

    const queryInterface = sequelize.getQueryInterface();
    await queryInterface.createTable('funding_plan', {
      id: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
      account_id: { type: DataTypes.UUID, allowNull: true },
      provider_subscription_id: { type: DataTypes.STRING, allowNull: true },
      provider_customer_id: { type: DataTypes.STRING, allowNull: true },
      status: { type: DataTypes.STRING, allowNull: true },
      amount: { type: DataTypes.INTEGER, allowNull: true },
    });
    await queryInterface.createTable('funding_event', {
      id: { type: DataTypes.UUID, primaryKey: true, allowNull: false },
      funding_plan_id: { type: DataTypes.UUID, allowNull: true },
      provider_event_id: { type: DataTypes.STRING, allowNull: true },
      event_type: { type: DataTypes.STRING, allowNull: true },
    });
  });

  afterEach(async () => {
    await sequelize.close();
  });

  /**
   * Insert one funding plan row. The customer id and amount are distinctive
   * so a refusal message can be checked for leaking them.
   *
   * @param row - Plan identity, owner, provider subscription and status
   */
  async function insertPlan(row: {
    id: string;
    accountId: string | null;
    subscriptionId: string | null;
    status: string | null;
  }): Promise<void> {
    await sequelize.query(
      `INSERT INTO funding_plan
         (id, account_id, provider_subscription_id, provider_customer_id, status, amount)
       VALUES ($id, $accountId, $subscriptionId, 'cus_private_customer', $status, 987654)`,
      {
        bind: {
          id: row.id,
          accountId: row.accountId,
          subscriptionId: row.subscriptionId,
          status: row.status,
        },
      },
    );
  }

  /**
   * Insert one funding event row.
   *
   * @param row - Event identity and its provider event id
   */
  async function insertEvent(row: { id: string; providerEventId: string | null }): Promise<void> {
    await sequelize.query(
      `INSERT INTO funding_event (id, funding_plan_id, provider_event_id, event_type)
       VALUES ($id, NULL, $providerEventId, 'invoice.payment_failed')`,
      { bind: { id: row.id, providerEventId: row.providerEventId } },
    );
  }

  /**
   * Names of every index on the two funding tables.
   */
  async function indexNames(): Promise<string[]> {
    const queryInterface = sequelize.getQueryInterface();
    const planIndexes = await queryInterface.showIndex('funding_plan') as { name: string }[];
    const eventIndexes = await queryInterface.showIndex('funding_event') as { name: string }[];
    return [...planIndexes, ...eventIndexes].map((ix) => ix.name);
  }

  /**
   * Run up() expecting a refusal and return its message.
   */
  async function refusalMessage(): Promise<string> {
    const error = await migration.up({ context: sequelize }).then(
      () => { throw new Error('expected the migration to refuse'); },
      (err: Error) => err,
    );
    return error.message;
  }

  /**
   * Assert a refusal message carries none of the non-id fields seeded on the
   * rows: no amount, customer id, event type or plan status.
   *
   * @param message - The refusal message
   */
  function expectIdsOnly(message: string): void {
    expect(message).not.toContain('987654');
    expect(message).not.toContain('cus_private_customer');
    expect(message).not.toContain('invoice.payment_failed');
    expect(message).not.toContain('past_due');
    expect(message).not.toContain('suspended');
  }

  describe('clean data', () => {
    it('should add all three indexes', async () => {
      await insertPlan({ id: 'p1', accountId: 'acct-1', subscriptionId: 'sub_1', status: 'active' });
      await insertPlan({ id: 'p2', accountId: 'acct-2', subscriptionId: 'sub_2', status: 'past_due' });
      await insertEvent({ id: 'e1', providerEventId: 'evt_1' });

      await migration.up({ context: sequelize });

      const names = await indexNames();
      expect(names).toContain(ACCOUNT_INDEX);
      expect(names).toContain(SUBSCRIPTION_INDEX);
      expect(names).toContain(EVENT_INDEX);
    });

    it('should admit any number of cancelled plans beside one unended plan per account', async () => {
      // Cancelled is terminal, so an account's history may hold several; only
      // the unended plans are held to one.
      await insertPlan({ id: 'p1', accountId: 'acct-1', subscriptionId: 'sub_1', status: 'cancelled' });
      await insertPlan({ id: 'p2', accountId: 'acct-1', subscriptionId: 'sub_2', status: 'cancelled' });
      await insertPlan({ id: 'p3', accountId: 'acct-1', subscriptionId: 'sub_3', status: 'active' });

      await migration.up({ context: sequelize });

      await insertPlan({ id: 'p4', accountId: 'acct-1', subscriptionId: 'sub_4', status: 'cancelled' });
      await expect(
        insertPlan({ id: 'p5', accountId: 'acct-1', subscriptionId: 'sub_5', status: 'suspended' }),
      ).rejects.toThrow();
    });

    it('should skip NULL provider ids and NULL account ids', async () => {
      // NULLs compare as distinct in a unique index, so they never collide —
      // the pre-flight must not count them as duplicates either.
      await insertPlan({ id: 'p1', accountId: null, subscriptionId: null, status: 'active' });
      await insertPlan({ id: 'p2', accountId: null, subscriptionId: null, status: 'active' });
      await insertEvent({ id: 'e1', providerEventId: null });
      await insertEvent({ id: 'e2', providerEventId: null });

      await migration.up({ context: sequelize });

      expect(await indexNames()).toContain(ACCOUNT_INDEX);
    });

    it('should be safe to run twice', async () => {
      await migration.up({ context: sequelize });
      await migration.up({ context: sequelize });

      const names = await indexNames();
      expect(names.filter((name) => name === ACCOUNT_INDEX)).toHaveLength(1);
    });
  });

  describe('pre-flight refusal', () => {
    it('should refuse an account holding two unended plans, naming the account', async () => {
      await insertPlan({ id: 'p1', accountId: 'acct-dup', subscriptionId: 'sub_1', status: 'past_due' });
      await insertPlan({ id: 'p2', accountId: 'acct-dup', subscriptionId: 'sub_2', status: 'suspended' });
      await insertPlan({ id: 'p3', accountId: 'acct-ok', subscriptionId: 'sub_3', status: 'active' });

      const message = await refusalMessage();

      expect(message).toContain('acct-dup');
      expect(message).not.toContain('acct-ok');
      expectIdsOnly(message);
      expect(await indexNames()).not.toContain(ACCOUNT_INDEX);
    });

    it('should refuse a provider subscription held by two plans, naming the subscription', async () => {
      await insertPlan({ id: 'p1', accountId: 'acct-1', subscriptionId: 'sub_dup', status: 'cancelled' });
      await insertPlan({ id: 'p2', accountId: 'acct-2', subscriptionId: 'sub_dup', status: 'active' });

      const message = await refusalMessage();

      expect(message).toContain('sub_dup');
      expectIdsOnly(message);
      expect(await indexNames()).not.toContain(SUBSCRIPTION_INDEX);
    });

    it('should refuse a provider event recorded twice, naming the event', async () => {
      await insertEvent({ id: 'e1', providerEventId: 'evt_dup' });
      await insertEvent({ id: 'e2', providerEventId: 'evt_dup' });

      const message = await refusalMessage();

      expect(message).toContain('evt_dup');
      expectIdsOnly(message);
      expect(await indexNames()).not.toContain(EVENT_INDEX);
    });

    it('should refuse a plan with no status, naming the plan', async () => {
      // A NULL status escapes the partial index (NULL <> 'cancelled' is not
      // true), so such a plan would sit beside any later plan unchecked.
      await insertPlan({ id: 'plan-no-status', accountId: 'acct-1', subscriptionId: 'sub_1', status: null });

      const message = await refusalMessage();

      expect(message).toContain('plan-no-status');
      expectIdsOnly(message);
      expect(await indexNames()).not.toContain(ACCOUNT_INDEX);
    });

    it('should add no index at all when only one invariant is broken', async () => {
      // The event duplicate alone must not let the two plan indexes through.
      await insertPlan({ id: 'p1', accountId: 'acct-1', subscriptionId: 'sub_1', status: 'active' });
      await insertEvent({ id: 'e1', providerEventId: 'evt_dup' });
      await insertEvent({ id: 'e2', providerEventId: 'evt_dup' });

      await expect(migration.up({ context: sequelize })).rejects.toThrow();

      const names = await indexNames();
      expect(names).not.toContain(ACCOUNT_INDEX);
      expect(names).not.toContain(SUBSCRIPTION_INDEX);
      expect(names).not.toContain(EVENT_INDEX);
    });

    it('should name every broken invariant in one error', async () => {
      await insertPlan({ id: 'p1', accountId: 'acct-dup', subscriptionId: 'sub_dup', status: 'active' });
      await insertPlan({ id: 'p2', accountId: 'acct-dup', subscriptionId: 'sub_dup', status: 'past_due' });
      await insertEvent({ id: 'e1', providerEventId: 'evt_dup' });
      await insertEvent({ id: 'e2', providerEventId: 'evt_dup' });

      const message = await refusalMessage();

      expect(message).toContain('acct-dup');
      expect(message).toContain('sub_dup');
      expect(message).toContain('evt_dup');
    });

    it('should say the choice is a manual billing decision with the provider as source of truth', async () => {
      await insertPlan({ id: 'p1', accountId: 'acct-dup', subscriptionId: 'sub_1', status: 'active' });
      await insertPlan({ id: 'p2', accountId: 'acct-dup', subscriptionId: 'sub_2', status: 'active' });

      const message = await refusalMessage();

      expect(message).toMatch(/billing decision/i);
      expect(message).toMatch(/by hand/i);
      expect(message).toMatch(/provider's own records are the source of truth/i);
    });

    it('should leave the offending rows untouched', async () => {
      await insertPlan({ id: 'p1', accountId: 'acct-dup', subscriptionId: 'sub_1', status: 'active' });
      await insertPlan({ id: 'p2', accountId: 'acct-dup', subscriptionId: 'sub_2', status: 'past_due' });

      await expect(migration.up({ context: sequelize })).rejects.toThrow();

      const [rows] = await sequelize.query('SELECT id, status FROM funding_plan ORDER BY id');
      expect(rows).toEqual([
        { id: 'p1', status: 'active' },
        { id: 'p2', status: 'past_due' },
      ]);
    });
  });

  describe('down()', () => {
    it('should remove all three indexes', async () => {
      await migration.up({ context: sequelize });
      await migration.down({ context: sequelize });

      const names = await indexNames();
      expect(names).not.toContain(ACCOUNT_INDEX);
      expect(names).not.toContain(SUBSCRIPTION_INDEX);
      expect(names).not.toContain(EVENT_INDEX);
    });
  });
});
