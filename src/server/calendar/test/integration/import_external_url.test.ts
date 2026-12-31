import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { EventContentEntity, EventEntity } from '@/server/calendar/entity/event';
import { EventImportOriginEntity } from '@/server/calendar/entity/event_import_origin';
import { IcsImportHarness, vcalendar, vevent } from '@/server/calendar/test/integration/helpers/ics_import_harness';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';

/**
 * ICS text through the real parser, the real mapper and the real EventService,
 * for both import paths. {@link IcsImportHarness} says what is replaced.
 */
describe('ICS import of event links and long titles', () => {
  let env: TestEnvironment;
  let harness: IcsImportHarness;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();
    harness = await IcsImportHarness.create('importlinks@pavillion.dev');
  });

  afterAll(async () => {
    harness?.eventBus.removeAllListeners();
    await env.cleanup();
  });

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

  it('imports every event of an uploaded file, keeping only the usable link', async () => {
    const calendar = await harness.createCalendar('linksfile');

    const { source, run } = await harness.uploadFile(calendar, linksCalendar, 'links.ics');

    expect(run.eventsCreated).toBe(4);
    expect(await storedLinks(source.id)).toStrictEqual(expectedLinks);
  });

  it('imports every event of a feed, keeping only the usable link', async () => {
    const calendar = await harness.createCalendar('linksfeed');
    const source = await harness.createVerifiedFeed(calendar);

    const result = await harness.syncFeed(source, linksCalendar);

    expect(result.outcome).toBe('success');
    expect(result.eventsCreated).toBe(4);
    expect(await storedLinks(source.id)).toStrictEqual(expectedLinks);
  });

  it('reports the events unchanged when the same file is uploaded again', async () => {
    const calendar = await harness.createCalendar('linksagain');
    await harness.uploadFile(calendar, linksCalendar, 'links.ics');

    const { run } = await harness.uploadFile(calendar, linksCalendar, 'links.ics');

    expect(run.eventsUnchanged).toBe(4);
    expect(run.eventsCreated).toBe(0);
    expect(run.eventsUpdated).toBe(0);
    expect(await EventEntity.count({ where: { calendar_id: calendar.id } })).toBe(4);
  });

  it('clears the link and its prompt when a later upload no longer has the link', async () => {
    const calendar = await harness.createCalendar('linksremoved');
    const withLink = vcalendar(vevent('loses-link', { url: 'https://example.com/e1' }));
    await harness.uploadFile(calendar, withLink, 'before.ics');

    const { run } = await harness.uploadFile(calendar, vcalendar(vevent('loses-link')), 'after.ics');

    expect(run.eventsUpdated).toBe(1);
    const [event] = await EventEntity.findAll({ where: { calendar_id: calendar.id } });
    expect(event.external_url).toBeNull();
    expect(event.url_prompt).toBeNull();
  });

  // SQLite does not enforce VARCHAR(255), so this shows that the shortened
  // title is what gets stored, not that PostgreSQL would refuse the full one.
  it('imports a 300-character title cut to 255 characters', async () => {
    const calendar = await harness.createCalendar('longtitle');

    const { run } = await harness.uploadFile(calendar, vcalendar(vevent('long-title', { summary: 'T'.repeat(300) })), 'title.ics');

    expect(run.eventsCreated).toBe(1);
    const [event] = await EventEntity.findAll({ where: { calendar_id: calendar.id } });
    const content = await EventContentEntity.findOne({ where: { event_id: event.id } });
    expect(content!.name).toBe('T'.repeat(255));
  });
});
