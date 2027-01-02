import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import request from 'supertest';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { ReportCategory, ReportStatus } from '@/common/model/report';
import AccountService from '@/server/accounts/service/account';
import { CalendarEntity } from '@/server/calendar/entity/calendar';
import { CalendarMemberEntity } from '@/server/calendar/entity/calendar_member';
import CalendarInterface from '@/server/calendar/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import ConfigurationInterface from '@/server/configuration/interface';
import { CalendarFundingPlanEntity } from '@/server/funding/entity/calendar_funding_plan';
import { ComplimentaryGrantEntity } from '@/server/funding/entity/complimentary_grant';
import { FundingPlanEntity } from '@/server/funding/entity/funding_plan';
import { FundingSettingsEntity } from '@/server/funding/entity/funding_settings';
import { ReportEntity } from '@/server/moderation/entity/report';
import SetupInterface from '@/server/setup/interface';

/**
 * The administrator's calendars list must agree with the widget endpoint about
 * which embeds are refused. Both are asked over HTTP here, so the real funding
 * service answers for each.
 *
 * No calendar is owned by an administrator: those are exempt from the gate.
 */
describe('GET /api/v1/admin/calendars: embeds without cover', () => {
  const password = 'testpassword';
  const adminEmail = 'embed-cover-admin@pavillion.dev';

  let env: TestEnvironment;
  let eventBus: EventEmitter;
  let adminToken: string;
  let ownerAccount: Account;

  let uncovered: Calendar;
  let granted: Calendar;
  let noDomain: Calendar;
  let lapsed: Calendar;

  async function list(query = '') {
    return env.authGet(adminToken, `/api/v1/admin/calendars${query}`);
  }

  async function widgetStatus(calendar: Calendar, domain: string): Promise<number> {
    const response = await request(env.app)
      .get(`/api/widget/v1/calendars/${calendar.urlName}`)
      .set('Origin', `https://${domain}`);
    return response.status;
  }

  async function openReport(calendar: Calendar) {
    await ReportEntity.create({
      id: uuidv4(),
      event_id: uuidv4(),
      calendar_id: calendar.id,
      category: ReportCategory.SPAM,
      description: 'A report',
      reporter_type: 'anonymous',
      status: ReportStatus.SUBMITTED,
    });
  }

  const ids = (response: any): string[] => response.body.items.map((row: any) => row.id).sort();

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    const calendarInterface = new CalendarInterface(eventBus);

    const admin = await env.createAdminAccount(adminEmail, password);
    adminToken = await env.login(adminEmail, password);

    const createOwned = async (urlName: string, domain: string | null) => {
      const { account } = await accountService._setupAccount(`${urlName}@pavillion.dev`, password);
      const calendar = await calendarInterface.createCalendar(account, urlName);
      // Written directly because the domain route is itself gated.
      await CalendarEntity.update({ widget_allowed_domain: domain }, { where: { id: calendar.id } });
      return { account, calendar };
    };

    const uncoveredOwned = await createOwned('uncovered-cal', 'uncovered.example.com');
    uncovered = uncoveredOwned.calendar;
    ownerAccount = uncoveredOwned.account;
    granted = (await createOwned('granted-cal', 'granted.example.com')).calendar;
    noDomain = (await createOwned('no-domain-cal', null)).calendar;
    const lapsedOwned = await createOwned('lapsed-cal', 'lapsed.example.com');
    lapsed = lapsedOwned.calendar;

    await FundingSettingsEntity.destroy({ where: {} });
    await FundingSettingsEntity.create({
      id: uuidv4(),
      enabled: true,
      monthly_price: 5.00,
      yearly_price: 50.00,
      currency: 'USD',
      pay_what_you_can: false,
      grace_period_days: 7,
    });

    await ComplimentaryGrantEntity.create({
      id: uuidv4(),
      account_id: admin.id,
      calendar_id: granted.id,
      granted_by: admin.id,
    });

    const day = 24 * 60 * 60 * 1000;
    const plan = await FundingPlanEntity.create({
      id: uuidv4(),
      account_id: lapsedOwned.account.id,
      provider_type: 'stripe',
      provider_subscription_id: `sub_${uuidv4()}`,
      status: 'cancelled',
      billing_cycle: 'monthly',
      amount: 5.00,
      currency: 'USD',
      current_period_start: new Date(Date.now() - 60 * day),
      current_period_end: new Date(Date.now() - 30 * day),
      cancelled_at: new Date(Date.now() - 30 * day),
    });
    await CalendarFundingPlanEntity.create({
      id: uuidv4(),
      funding_plan_id: plan.id,
      calendar_id: lapsed.id,
      amount: 5.00,
      end_time: null,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ReportEntity.destroy({ where: {} });
    await CalendarEntity.update({ widget_allowed_domain: null }, { where: { id: noDomain.id } });
  });

  afterAll(async () => {
    eventBus?.removeAllListeners();
    await env.cleanup();
  });

  it('returns each calendar with its embed domain, or null', async () => {
    const response = await list();

    expect(response.status).toBe(200);
    const domains = Object.fromEntries(
      response.body.items.map((row: any) => [row.urlName, row.widgetAllowedDomain]),
    );
    expect(domains).toEqual({
      'uncovered-cal': 'uncovered.example.com',
      'granted-cal': 'granted.example.com',
      'no-domain-cal': null,
      'lapsed-cal': 'lapsed.example.com',
    });
  });

  it('filters to exactly the embeds the widget endpoint refuses', async () => {
    const response = await list('?embeddedWithoutCover=true');

    expect(response.status).toBe(200);
    expect(ids(response)).toEqual([uncovered.id, lapsed.id].sort());
    expect(response.body.pagination.totalCount).toBe(2);

    expect(await widgetStatus(uncovered, 'uncovered.example.com')).toBe(402);
    expect(await widgetStatus(lapsed, 'lapsed.example.com')).toBe(402);
    expect(await widgetStatus(granted, 'granted.example.com')).toBe(200);
  });

  it('does not count an embedded calendar that has an editor and no owner', async () => {
    const orphan = await CalendarEntity.create({
      id: uuidv4(),
      url_name: 'orphan-cal',
      languages: 'en',
      widget_allowed_domain: 'orphan.example.com',
    });
    const editor = await CalendarMemberEntity.create({
      calendar_id: orphan.id,
      account_id: ownerAccount.id,
      role: 'editor',
    });

    try {
      const response = await list('?embeddedWithoutCover=true');

      expect(ids(response)).toEqual([uncovered.id, lapsed.id].sort());
      expect(response.body.embeddedWithoutCoverCount).toBe(2);
    }
    finally {
      await editor.destroy();
      await orphan.destroy();
    }
  });

  it('answers 400 for a sort key that is only an inherited property name', async () => {
    const response = await list('?sortBy=constructor');

    expect(response.status).toBe(400);
    expect(response.body.errorName).toBe('ValidationError');
  });

  it('refuses a calendar owner who is not an administrator, without naming a domain', async () => {
    const ownerToken = await env.login(ownerAccount.email, password);

    const response = await env.authGet(ownerToken, '/api/v1/admin/calendars');

    expect(response.status).toBe(403);
    expect(response.text).not.toContain('example.com');
  });

  it('reads an empty stored domain as no domain', async () => {
    await CalendarEntity.update({ widget_allowed_domain: '' }, { where: { id: noDomain.id } });

    const response = await list();

    const row = response.body.items.find((item: any) => item.id === noDomain.id);
    expect(row.widgetAllowedDomain).toBeNull();
    expect(response.body.embeddedWithoutCoverCount).toBe(2);
  });

  it.each([
    ['no search', '', 4],
    ['a search matching one calendar', '?search=granted', 1],
    ['a search matching nothing', '?search=zzz-no-match', 0],
  ])('counts every embed without cover with %s', async (_name, query, rows) => {
    const response = await list(query);

    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(rows);
    expect(response.body.embeddedWithoutCoverCount).toBe(2);
  });

  it('intersects with the open reports filter', async () => {
    await openReport(uncovered);
    await openReport(granted);

    const reported = await list('?hasOpenReports=true');
    expect(ids(reported)).toEqual([uncovered.id, granted.id].sort());

    const both = await list('?hasOpenReports=true&embeddedWithoutCover=true');
    expect(ids(both)).toEqual([uncovered.id]);
    expect(both.body.embeddedWithoutCoverCount).toBe(2);
  });

  it('still counts when no calendar has open reports', async () => {
    const response = await list('?hasOpenReports=true');

    expect(response.status).toBe(200);
    expect(response.body.items).toEqual([]);
    expect(response.body.embeddedWithoutCoverCount).toBe(2);
  });

  it('answers 500 to the filtered request only when cover cannot be read', async () => {
    vi.spyOn(CalendarFundingPlanEntity, 'findOne').mockRejectedValue(new Error('DB error'));

    const filtered = await list('?embeddedWithoutCover=true');
    expect(filtered.status).toBe(500);
    expect(filtered.body).toEqual({ error: 'Failed to list calendars' });

    const unfiltered = await list();
    expect(unfiltered.status).toBe(200);
    expect(unfiltered.body.items).toHaveLength(4);
    expect(unfiltered.body.embeddedWithoutCoverCount).toBeNull();
  });
});
