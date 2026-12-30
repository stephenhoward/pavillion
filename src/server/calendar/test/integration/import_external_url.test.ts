import { createHash } from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { EventContentEntity, EventEntity } from '@/server/calendar/entity/event';
import { EventImportOriginEntity } from '@/server/calendar/entity/event_import_origin';
import { ImportSourceEntity } from '@/server/calendar/entity/import_source';
import { Fetcher } from '@/server/calendar/service/import/fetcher';
import { SyncRateLimiter } from '@/server/calendar/service/import/sync';
import CalendarInterface from '@/server/calendar/interface';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { silentLifecycleRecorder } from '@/server/calendar/test/helpers/lifecycle-recorder';

/**
 * ICS text through the real parser, the real mapper and the real EventService,
 * for both import paths. Only the feed's HTTP fetch and the ActivityPub lookup
 * are stubbed.
 */
describe('ICS import of event links and long titles', () => {
  let env: TestEnvironment;
  let eventBus: EventEmitter;
  let calendarInterface: CalendarInterface;
  let account: Account;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    eventBus = new EventEmitter();
    calendarInterface = new CalendarInterface(eventBus);
    calendarInterface.setActivityPubInterface({
      ...silentLifecycleRecorder,
      getSharedEventStatusMap: async () => new Map(),
    } as never);

    const accountService = new AccountService(eventBus, new ConfigurationInterface(), new SetupInterface());
    const accountInfo = await accountService._setupAccount('importlinks@pavillion.dev', 'testpassword');
    account = accountInfo.account;
  });

  afterAll(async () => {
    eventBus?.removeAllListeners();
    await env.cleanup();
  });

  /** Folds a content line at 75 characters, as RFC 5545 exporters do. */
  function fold(line: string): string {
    return line.match(/.{1,74}/g)!.join('\r\n ');
  }

  function vevent(uid: string, opts: { summary?: string; url?: string } = {}): string {
    return [
      'BEGIN:VEVENT',
      `UID:${uid}`,
      'DTSTAMP:20260422T100000Z',
      'DTSTART:20260422T100000Z',
      'DTEND:20260422T110000Z',
      `SUMMARY:${opts.summary ?? uid}`,
      ...(opts.url ? [`URL:${opts.url}`] : []),
      'END:VEVENT',
    ].map(fold).join('\r\n');
  }

  function vcalendar(...vevents: string[]): Buffer {
    return Buffer.from([
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//pavillion//test//EN',
      ...vevents,
      'END:VCALENDAR',
      '',
    ].join('\r\n'));
  }

  const linksCalendar = vcalendar(
    vevent('https-link', { url: 'https://example.com/e1' }),
    vevent('webcal-link', { url: 'webcal://example.com/c.ics' }),
    vevent('long-link', { url: `https://example.com/${'a'.repeat(2100)}` }),
    vevent('no-link'),
  );

  /** The stored link and prompt of every event a source brought in, by UID. */
  async function storedLinks(sourceId: string): Promise<Record<string, unknown>> {
    const origins = await EventImportOriginEntity.findAll({ where: { import_source_id: sourceId } });
    const entries = await Promise.all(origins.map(async origin => {
      const event = await EventEntity.findByPk(origin.event_id);
      return [origin.external_uid, { url: event!.external_url, prompt: event!.url_prompt }];
    }));
    return Object.fromEntries(entries);
  }

  const expectedLinks = {
    'https-link': { url: 'https://example.com/e1', prompt: 'more_info' },
    'webcal-link': { url: null, prompt: null },
    'long-link': { url: null, prompt: null },
    'no-link': { url: null, prompt: null },
  };

  async function createVerifiedFeed(calendar: Calendar): Promise<ImportSourceEntity> {
    const now = new Date();
    return ImportSourceEntity.create({
      calendar_id: calendar.id,
      url: 'https://feeds.example.test/events.ics',
      enabled: true,
      verification_type: 'dns-txt',
      verification_state: 'verified',
      verified_at: now,
      verification_expires_at: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
    });
  }

  /** Syncs a feed whose server answers with the given body. */
  function syncFeed(source: ImportSourceEntity, body: Buffer) {
    const fetcher = sinon.createStubInstance(Fetcher);
    fetcher.fetch.resolves({
      outcome: 'ok',
      httpStatus: 200,
      body,
      contentHash: createHash('sha256').update(body).digest('hex'),
      contentType: 'text/calendar',
      bytesReceived: body.length,
    });
    return calendarInterface
      .createSyncService({ fetcher: fetcher as unknown as Fetcher, rateLimiter: new SyncRateLimiter() })
      .syncSource({ account, importSourceId: source.id });
  }

  it('imports every event of an uploaded file, keeping only the usable link', async () => {
    const calendar = await calendarInterface.createCalendar(account, 'linksfile');

    const { source, run } = await calendarInterface.createImportSourceFromFile(
      account, calendar.id, linksCalendar, 'links.ics',
    );

    expect(run.eventsCreated).toBe(4);
    expect(await storedLinks(source.id)).toStrictEqual(expectedLinks);
  });

  it('imports every event of a feed, keeping only the usable link', async () => {
    const calendar = await calendarInterface.createCalendar(account, 'linksfeed');
    const source = await createVerifiedFeed(calendar);

    const result = await syncFeed(source, linksCalendar);

    expect(result.outcome).toBe('success');
    expect(result.eventsCreated).toBe(4);
    expect(await storedLinks(source.id)).toStrictEqual(expectedLinks);
  });

  it('reports the events unchanged when the same file is uploaded again', async () => {
    const calendar = await calendarInterface.createCalendar(account, 'linksagain');
    await calendarInterface.createImportSourceFromFile(account, calendar.id, linksCalendar, 'links.ics');

    const { run } = await calendarInterface.createImportSourceFromFile(
      account, calendar.id, linksCalendar, 'links.ics',
    );

    expect(run.eventsUnchanged).toBe(4);
    expect(run.eventsCreated).toBe(0);
    expect(run.eventsUpdated).toBe(0);
    expect(await EventEntity.count({ where: { calendar_id: calendar.id } })).toBe(4);
  });

  it('clears the link and its prompt when a later upload no longer has the link', async () => {
    const calendar = await calendarInterface.createCalendar(account, 'linksremoved');
    const withLink = vcalendar(vevent('loses-link', { url: 'https://example.com/e1' }));
    await calendarInterface.createImportSourceFromFile(account, calendar.id, withLink, 'before.ics');

    const { run } = await calendarInterface.createImportSourceFromFile(
      account, calendar.id, vcalendar(vevent('loses-link')), 'after.ics',
    );

    expect(run.eventsUpdated).toBe(1);
    const [event] = await EventEntity.findAll({ where: { calendar_id: calendar.id } });
    expect(event.external_url).toBeNull();
    expect(event.url_prompt).toBeNull();
  });

  // SQLite does not enforce VARCHAR(255), so this shows that the shortened
  // title is what gets stored, not that PostgreSQL would refuse the full one.
  it('imports a 300-character title cut to 255 characters', async () => {
    const calendar = await calendarInterface.createCalendar(account, 'longtitle');

    const { run } = await calendarInterface.createImportSourceFromFile(
      account, calendar.id, vcalendar(vevent('long-title', { summary: 'T'.repeat(300) })), 'title.ics',
    );

    expect(run.eventsCreated).toBe(1);
    const [event] = await EventEntity.findAll({ where: { calendar_id: calendar.id } });
    const content = await EventContentEntity.findOne({ where: { event_id: event.id } });
    expect(content!.name).toBe('T'.repeat(255));
  });
});
