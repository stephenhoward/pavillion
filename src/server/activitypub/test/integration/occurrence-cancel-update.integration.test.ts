/**
 * Cancelling or restoring one date of a repeating event sends followers an
 * Update(Event) and a paired Update(Note). Both must describe the whole event
 * as it stands after the change: its content, location, categories and link,
 * and its current cancellations.
 *
 * The cases share one event and run in order, each building on the
 * cancellations the previous one left. Every case looks only at the outbox rows
 * its own action added.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { EventEmitter } from 'events';
import { DateTime } from 'luxon';
import { v4 as uuidv4 } from 'uuid';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEvent, EventFrequency } from '@/common/model/events';
import { EventCategory } from '@/common/model/event_category';
import CalendarInterface from '@/server/calendar/interface';
import CalendarEventHandlers from '@/server/calendar/events';
import { EventCategoryAssignmentEntity } from '@/server/calendar/entity/event_category_assignment';
import AccountsInterface from '@/server/accounts/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import EmailInterface from '@/server/email/interface';
import ActivityPubInterface from '@/server/activitypub/interface';
import ActivityPubEventHandlers from '@/server/activitypub/events';
import { ActivityPubActor } from '@/server/activitypub/model/base';
import { CalendarActorEntity } from '@/server/activitypub/entity/calendar_actor';
import { ActivityPubOutboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import { AccountEntity } from '@/server/common/entity/account';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { waitFor } from '@/server/common/test/lib/test_polling';

const OWNER_EMAIL = 'occurrence-owner@pavillion.dev';
const OWNER_USERNAME = 'distinctiveownerhandle';
const EXTERNAL_URL = 'https://tickets.example.org/pottery';

// Mondays at 18:00 in New York.
const ZONE = 'America/New_York';
const FIRST_START = DateTime.fromISO('2027-01-04T18:00:00', { zone: ZONE });

/** Start of the occurrence `weeks` after the first, at the same local time. */
const occurrence = (weeks: number): DateTime => FIRST_START.plus({ weeks });

type UpdatePair = {
  rows: ActivityPubOutboxMessageEntity[];
  event: Record<string, any>;
  note: Record<string, any>;
};

describe('Outbound Update when one date is cancelled or restored', () => {
  let env: TestEnvironment;
  let calendarInterface: CalendarInterface;
  let owner: Account;
  let calendar: Calendar;
  let event: CalendarEvent;
  let ownCategory: EventCategory;
  let reposterCategory: EventCategory;

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    await configurationInterface.setSetting('registrationMode', 'open');
    const emailInterface = new EmailInterface();
    const accountsInterface = new AccountsInterface(
      eventBus, configurationInterface, new SetupInterface(configurationInterface), emailInterface,
    );
    calendarInterface = new CalendarInterface(eventBus, accountsInterface, emailInterface);
    const apInterface = new ActivityPubInterface(eventBus, calendarInterface, accountsInterface);
    calendarInterface.setActivityPubInterface(apInterface);

    owner = await accountsInterface.registerNewAccount(OWNER_EMAIL) as Account;
    // A new account's username is empty, and every string contains ''.
    const ownerEntity = await AccountEntity.findByPk(owner.id);
    await ownerEntity!.update({ username: OWNER_USERNAME });
    calendar = await calendarInterface.createCalendar(owner, 'potterystudio');
    await CalendarActorEntity.create({
      id: uuidv4(),
      actor_type: 'local',
      calendar_id: calendar.id,
      actor_uri: ActivityPubActor.actorUrl(calendar),
    });

    const reposter = await accountsInterface.registerNewAccount('occurrence-reposter@pavillion.dev') as Account;
    const repostingCalendar = await calendarInterface.createCalendar(reposter, 'citylistings');

    event = await calendarInterface.createEvent(owner, {
      calendarId: calendar.id,
      content: {
        en: { name: 'Pottery Night', description: 'Open wheel session' },
        es: { name: 'Noche de Ceramica', description: 'Sesion de torno abierta' },
      },
      location: { name: 'Clay House', address: '12 Kiln Street' },
      externalUrl: EXTERNAL_URL,
      urlPrompt: 'tickets',
      schedules: [{
        start: FIRST_START.toISO(),
        eventEndTime: FIRST_START.plus({ hours: 2 }).toISO(),
        timezone: ZONE,
        frequency: EventFrequency.WEEKLY,
        interval: 1,
        count: 0,
        byDay: ['MO'],
      }],
    });

    ownCategory = await calendarInterface.createCategory(owner, calendar.id, { name: 'Crafts', language: 'en' });
    await calendarInterface.assignCategoryToEvent(owner, event.id, ownCategory.id);
    // A repost leaves the reposting calendar's category on the same event.
    reposterCategory = await calendarInterface.createCategory(
      reposter, repostingCalendar.id, { name: 'City Picks', language: 'en' },
    );
    await EventCategoryAssignmentEntity.create({ event_id: event.id, category_id: reposterCategory.id });

    // Installed last, so nothing delivers the rows creating the fixtures
    // recorded; they are removed because the suite waits for an empty outbox.
    await ActivityPubOutboxMessageEntity.destroy({ where: {} });
    new CalendarEventHandlers(calendarInterface).install(eventBus);
    new ActivityPubEventHandlers(
      apInterface, calendarInterface, { publishJob: async () => {} } as any,
    ).install(eventBus);
  });

  afterAll(async () => {
    await waitFor(
      async () => await ActivityPubOutboxMessageEntity.count({ where: { processed_time: null } }) === 0,
      { label: 'outbox drain' },
    );
    await env.cleanup();
  });

  /**
   * Runs an action and waits for the Update(Event) and Update(Note) it adds.
   *
   * @param action - the change to make
   * @returns every row added since the action began, and the pair's objects
   */
  async function updatesFrom(action: () => Promise<void>): Promise<UpdatePair> {
    const before = await ActivityPubOutboxMessageEntity.findAll({ where: { calendar_id: calendar.id } });
    const knownIds = new Set(before.map(row => row.id));

    await action();

    return waitFor(async () => {
      const all = await ActivityPubOutboxMessageEntity.findAll({ where: { calendar_id: calendar.id } });
      const rows = all.filter(row => !knownIds.has(row.id));
      const objectOf = (type: string) => rows
        .map(row => row.type === 'Update' ? (row.message as Record<string, any>).object : null)
        .find(object => object?.type === type);
      const updatedEvent = objectOf('Event');
      const updatedNote = objectOf('Note');
      return updatedEvent && updatedNote ? { rows, event: updatedEvent, note: updatedNote } : null;
    }, { label: 'Update(Event) and Update(Note)' });
  }

  /** The cancellations an outgoing Event carries, keyed by instant. */
  function cancellations(object: Record<string, any>): { at: number; hideFromPublic: boolean }[] {
    return object['pavillion:schedules']
      .filter((schedule: Record<string, any>) => schedule.isException)
      .map((schedule: Record<string, any>) => ({
        at: DateTime.fromISO(schedule.start).toMillis(),
        hideFromPublic: schedule.hideFromPublic,
      }))
      .sort((a: { at: number }, b: { at: number }) => a.at - b.at);
  }

  it('sends the whole event with the new cancellation when a date is cancelled', async () => {
    const update = await updatesFrom(
      () => calendarInterface.cancelOccurrenceByDate(owner, event.id, occurrence(1), false),
    );

    expect(update.event.name).toBe('Pottery Night');
    expect(update.event.nameMap).toEqual({ en: 'Pottery Night', es: 'Noche de Ceramica' });
    expect(update.event.summary).toBe('Open wheel session');
    expect(update.event.summaryMap).toEqual({ en: 'Open wheel session', es: 'Sesion de torno abierta' });
    expect(update.event.location.name).toBe('Clay House');
    expect(update.event.attachment[0].href).toBe(EXTERNAL_URL);

    // The owner's category only, not the one the reposting calendar assigned.
    expect(update.event['pavillion:categories']).toEqual([expect.stringMatching(new RegExp(`/${ownCategory.id}$`))]);
    expect(JSON.stringify(update.event)).not.toContain(reposterCategory.id);

    expect(cancellations(update.event)).toEqual([
      { at: occurrence(1).toMillis(), hideFromPublic: false },
    ]);

    expect(update.note.name).toBe('Pottery Night');

    expect(update.rows).toHaveLength(2);
    for (const row of update.rows) {
      expect((row.message as Record<string, any>).actor).toBe(ActivityPubActor.actorUrl(calendar));
      const serialized = JSON.stringify(row.message);
      expect(serialized).not.toContain(owner.id);
      expect(serialized).not.toContain(OWNER_EMAIL);
      expect(serialized).not.toContain(OWNER_USERNAME);
    }
  });

  it('marks a hidden cancellation and keeps the earlier one', async () => {
    const update = await updatesFrom(
      () => calendarInterface.cancelOccurrenceByDate(owner, event.id, occurrence(2), true),
    );

    expect(cancellations(update.event)).toEqual([
      { at: occurrence(1).toMillis(), hideFromPublic: false },
      { at: occurrence(2).toMillis(), hideFromPublic: true },
    ]);
  });

  it('drops only the restored date when a date is restored', async () => {
    const update = await updatesFrom(
      () => calendarInterface.restoreOccurrenceByDate(owner, event.id, occurrence(1)),
    );

    expect(cancellations(update.event)).toEqual([
      { at: occurrence(2).toMillis(), hideFromPublic: true },
    ]);
    expect(update.event.name).toBe('Pottery Night');
    expect(update.event.location.name).toBe('Clay House');
    expect(update.note.name).toBe('Pottery Night');
  });

  it('sends nothing when a cancel is repeated', async () => {
    await updatesFrom(
      () => calendarInterface.cancelOccurrenceByDate(owner, event.id, occurrence(3), false),
    );

    // An absence cannot be waited for: a further cancellation is the marker
    // that shows the repeat had its chance to write.
    const update = await updatesFrom(async () => {
      await calendarInterface.cancelOccurrenceByDate(owner, event.id, occurrence(3), false);
      await calendarInterface.cancelOccurrenceByDate(owner, event.id, occurrence(4), false);
    });

    expect(update.rows).toHaveLength(2);
    expect(cancellations(update.event)).toEqual([
      { at: occurrence(2).toMillis(), hideFromPublic: true },
      { at: occurrence(3).toMillis(), hideFromPublic: false },
      { at: occurrence(4).toMillis(), hideFromPublic: false },
    ]);
  });
});
