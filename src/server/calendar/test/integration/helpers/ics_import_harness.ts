import { EventEmitter } from 'events';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { ImportSourceEntity } from '@/server/calendar/entity/import_source';
import { Fetcher } from '@/server/calendar/service/import/fetcher';
import { SyncRateLimiter, type SyncResult } from '@/server/calendar/service/import/sync';
import CalendarInterface from '@/server/calendar/interface';
import AccountService from '@/server/accounts/service/account';
import ConfigurationInterface from '@/server/configuration/interface';
import EmailInterface from '@/server/email/interface';
import SetupInterface from '@/server/setup/interface';

const FEED_URL = 'https://feeds.example.test/events.ics';

/** Any public address: the fetcher checks it, and nothing connects to it. */
const FEED_ADDRESS = '93.184.216.34';

/** Folds a content line at 75 characters, as RFC 5545 exporters do. */
function fold(line: string): string {
  return line.match(/.{1,74}/g)!.join('\r\n ');
}

export interface VeventOptions {
  /** Defaults to the UID. */
  summary?: string;
  url?: string;
  /**
   * The event's date and rule content lines, replacing the default one-hour
   * event on 2026-04-22. An empty list leaves the event without a DTSTART.
   */
  when?: string[];
}

/**
 * One VEVENT as ICS text.
 *
 * @param uid - The event's UID, or null to leave the property out
 * @param opts - Properties that differ from the default event
 */
export function vevent(uid: string | null, opts: VeventOptions = {}): string {
  return [
    'BEGIN:VEVENT',
    ...(uid === null ? [] : [`UID:${uid}`]),
    'DTSTAMP:20260422T100000Z',
    ...(opts.when ?? ['DTSTART:20260422T100000Z', 'DTEND:20260422T110000Z']),
    `SUMMARY:${opts.summary ?? uid ?? ''}`,
    ...(opts.url ? [`URL:${opts.url}`] : []),
    'END:VEVENT',
  ].map(fold).join('\r\n');
}

/** A VCALENDAR holding the given events and calendar-level content lines. */
export function vcalendar(...parts: string[]): Buffer {
  return Buffer.from([
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//pavillion//test//EN',
    ...parts,
    'END:VCALENDAR',
    '',
  ].join('\r\n'));
}

/**
 * Runs ICS text through both import paths with the real parser, mapper,
 * fetcher and EventService. Only the feed's DNS lookup and HTTP request, and
 * the ActivityPub lookup, are replaced.
 *
 * The caller prepares the database first.
 */
export class IcsImportHarness {
  private constructor(
    readonly eventBus: EventEmitter,
    readonly calendarInterface: CalendarInterface,
    readonly account: Account,
  ) {}

  /**
   * @param email - Address of the account that owns the harness's calendars
   */
  static async create(email: string): Promise<IcsImportHarness> {
    const eventBus = new EventEmitter();
    const calendarInterface = new CalendarInterface(eventBus);
    calendarInterface.setActivityPubInterface({
      getSharedEventStatusMap: async () => new Map(),
    } as never);

    const configurationInterface = new ConfigurationInterface();
    const accountService = new AccountService(
      eventBus,
      configurationInterface,
      new SetupInterface(configurationInterface),
      new EmailInterface(),
    );
    const { account } = await accountService._setupAccount(email, 'testpassword');
    return new IcsImportHarness(eventBus, calendarInterface, account);
  }

  createCalendar(urlName: string): Promise<Calendar> {
    return this.calendarInterface.createCalendar(this.account, urlName);
  }

  uploadFile(calendar: Calendar, body: Buffer, filename: string = 'events.ics') {
    return this.calendarInterface.createImportSourceFromFile(this.account, calendar.id, body, filename);
  }

  /** A feed source on the calendar, verified for the next 30 days. */
  createVerifiedFeed(calendar: Calendar): Promise<ImportSourceEntity> {
    const now = new Date();
    return ImportSourceEntity.create({
      calendar_id: calendar.id,
      url: FEED_URL,
      enabled: true,
      verification_type: 'dns-txt',
      verification_state: 'verified',
      verified_at: now,
      verification_expires_at: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
    });
  }

  /**
   * Syncs a feed whose server answers with the given body. Each call has its
   * own rate limiter, so a test may sync as often as it needs to.
   *
   * @param source - The feed to sync
   * @param body - What the feed's server returns
   * @param now - The time the sync runs at; the real time when omitted
   */
  syncFeed(source: ImportSourceEntity, body: Buffer, now?: Date): Promise<SyncResult> {
    const fetcher = new Fetcher({
      dnsLookup: async () => [FEED_ADDRESS],
      request: async () => ({
        statusCode: 200,
        headers: { 'content-type': 'text/calendar' },
        body: (async function* () { yield body; })(),
      }),
    });
    return this.calendarInterface
      .createSyncService({
        fetcher,
        rateLimiter: new SyncRateLimiter(),
        ...(now ? { now: () => now } : {}),
      })
      .syncSource({ account: this.account, importSourceId: source.id });
  }
}
