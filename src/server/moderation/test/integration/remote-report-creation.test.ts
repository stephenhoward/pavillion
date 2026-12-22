import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import sinon from 'sinon';
import config from 'config';

import { ReportEntity } from '@/server/moderation/entity/report';
import ModerationService from '@/server/moderation/service/moderation';
import { ReportCategory, ReportStatus } from '@/common/model/report';
import { FederatedReportRateLimitError } from '@/common/exceptions/report';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

/**
 * Integration tests that verify a report row with `calendar_id === null`
 * (the row shape produced when a beta admin files a report against an
 * alpha-hosted remote event, per pv-o3ay.7) round-trips through the
 * database cleanly.
 *
 * Service-level branching is covered by the service unit tests; route
 * dispatch is covered by the admin-report API tests. This file fills the
 * persistence-tier gap: prove that the column is in fact nullable on the
 * actual sequelize-synced schema, and that a null-calendar_id row can be
 * created, read back, and read out via `ReportEntity.toModel()` with
 * `Report.calendarId === null`.
 */
describe('Remote-event admin report persistence (integration)', () => {
  let env: TestEnvironment;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();
  });

  afterAll(async () => {
    await env.cleanup();
  });

  afterEach(async () => {
    await ReportEntity.destroy({ where: {} });
  });

  it('persists a report with calendar_id === null and reads it back via toModel', async () => {
    const reportId = uuidv4();
    const eventId = uuidv4();
    const adminId = uuidv4();

    await ReportEntity.create({
      id: reportId,
      event_id: eventId,
      calendar_id: null,
      category: ReportCategory.SPAM,
      description: 'Reported a remote event',
      reporter_type: 'administrator',
      admin_id: adminId,
      admin_priority: 'high',
      status: ReportStatus.SUBMITTED,
    });

    const refetched = await ReportEntity.findByPk(reportId);
    expect(refetched).not.toBeNull();
    expect(refetched!.calendar_id).toBeNull();

    const model = refetched!.toModel();
    expect(model.id).toBe(reportId);
    expect(model.eventId).toBe(eventId);
    expect(model.calendarId).toBeNull();
    expect(model.reporterType).toBe('administrator');
    expect(model.adminId).toBe(adminId);
    expect(model.adminPriority).toBe('high');
    expect(model.status).toBe(ReportStatus.SUBMITTED);
  });

  it('preserves null calendar_id through an entity update', async () => {
    // Verifies that the nullable column survives a partial update without
    // being coerced back to a non-null value (e.g. a default applied by
    // an ORM-level type misconfiguration).
    const reportId = uuidv4();

    await ReportEntity.create({
      id: reportId,
      event_id: uuidv4(),
      calendar_id: null,
      category: ReportCategory.SPAM,
      description: 'Initial description',
      reporter_type: 'administrator',
      admin_id: uuidv4(),
      admin_priority: 'medium',
      status: ReportStatus.SUBMITTED,
    });

    const entity = await ReportEntity.findByPk(reportId);
    expect(entity).not.toBeNull();
    await entity!.update({ owner_notes: 'Reviewed' });

    const refetched = await ReportEntity.findByPk(reportId);
    expect(refetched!.calendar_id).toBeNull();
    expect(refetched!.owner_notes).toBe('Reviewed');
  });
});

/**
 * The per-instance cap on federated reports, against a real database: it
 * counts every report about the event whose sending host shares the incoming
 * host's registrable domain, so a peer cannot mint subdomains for fresh
 * budgets. Concurrency is covered at unit level (see the service test).
 */
describe('Federated report cap by registrable domain (integration)', () => {
  const MAX_PER_INSTANCE = config.get<number>('rateLimit.moderation.federatedReportByInstance.max');
  const WINDOW_MS = config.get<number>('rateLimit.moderation.federatedReportByInstance.windowMs');
  let env: TestEnvironment;
  let service: ModerationService;
  let eventId: string;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();
  });

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(() => {
    eventId = uuidv4();
    service = new ModerationService(new EventEmitter(), {
      getEventById: sinon.stub().resolves({ id: eventId, calendarId: uuidv4() }),
    } as any);
  });

  afterEach(async () => {
    await ReportEntity.destroy({ where: {} });
  });

  /** Files one federated report about the test's event from `host`. */
  const receiveFrom = (host: string) => service.receiveRemoteReport({
    eventId,
    category: ReportCategory.SPAM,
    description: 'Federated report',
    forwardedFromInstance: host,
    forwardedReportId: `https://${host}/flags/${uuidv4()}`,
  });

  /** Writes a federation report row directly, optionally backdated. */
  const seedReport = async (host: string, createdAt?: Date) => {
    const id = uuidv4();
    await ReportEntity.create({
      id,
      event_id: eventId,
      calendar_id: uuidv4(),
      category: ReportCategory.SPAM,
      description: 'Seeded federated report',
      reporter_type: 'federation',
      forwarded_from_instance: host,
      status: ReportStatus.SUBMITTED,
    });
    if (createdAt) {
      // Sequelize sets created_at on create; backdate it afterwards.
      await ReportEntity.update({ created_at: createdAt }, { where: { id }, silent: true });
    }
  };

  it('counts reports from sibling subdomains against one budget', async () => {
    const hosts = ['a1.evil.example', 'a2.evil.example', 'evil.example'];
    for (let i = 0; i < MAX_PER_INSTANCE; i++) {
      await receiveFrom(hosts[i % hosts.length]);
    }

    await expect(receiveFrom('a3.evil.example')).rejects.toBeInstanceOf(FederatedReportRateLimitError);
    expect(await ReportEntity.count({ where: { event_id: eventId } })).toBe(MAX_PER_INSTANCE);
  });

  it('counts reports from hosts with hyphen-edged labels against their registrable domain\'s budget', async () => {
    // The URL parser accepts hosts that strict DNS validation rejects.
    for (let i = 0; i < MAX_PER_INSTANCE; i++) {
      await receiveFrom(`a${i}-.evil.example`);
    }

    await expect(receiveFrom('-b.evil.example')).rejects.toBeInstanceOf(FederatedReportRateLimitError);
    expect(await ReportEntity.count({ where: { event_id: eventId } })).toBe(MAX_PER_INSTANCE);
  });

  it('keeps separate budgets for tenants of a listed private suffix', async () => {
    for (let i = 0; i < MAX_PER_INSTANCE; i++) {
      await receiveFrom('alice.github.io');
    }
    await expect(receiveFrom('alice.github.io')).rejects.toBeInstanceOf(FederatedReportRateLimitError);

    await receiveFrom('bob.github.io');

    expect(await ReportEntity.count({
      where: { event_id: eventId, forwarded_from_instance: 'bob.github.io' },
    })).toBe(1);
  });

  it('counts an in-window row stored with a trailing dot, but not an out-of-window one', async () => {
    // A row stored before hosts were normalized still occupies the budget,
    // so deploying the key change opens no fresh window.
    const expired = new Date(Date.now() - WINDOW_MS - 60_000);
    await seedReport('evil.example.', expired);
    for (let i = 0; i < MAX_PER_INSTANCE - 1; i++) {
      await seedReport('evil.example.');
    }

    await receiveFrom('a1.evil.example');

    await expect(receiveFrom('a1.evil.example')).rejects.toBeInstanceOf(FederatedReportRateLimitError);
  });

  it('stores the sending host, not the registrable-domain key', async () => {
    const report = await receiveFrom('a1.evil.example');

    const stored = await ReportEntity.findByPk(report.id);
    expect(stored!.forwarded_from_instance).toBe('a1.evil.example');
  });
});
