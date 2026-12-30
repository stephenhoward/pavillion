import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { waitFor } from '@/server/common/test/helpers/emit-and-settle';
import sinon from 'sinon';
import { DateTime } from 'luxon';
import { EventEmitter } from 'events';

import { Account } from '@/common/model/account';
import { Calendar } from '@/common/model/calendar';
import { CalendarEventContent, CalendarEventSchedule, language, EventFrequency } from '@/common/model/events';
import { EventLocation } from '@/common/model/location';
import { EventEntity, EventContentEntity, EventScheduleEntity } from '@/server/calendar/entity/event';
import { EventImportOriginEntity } from '@/server/calendar/entity/event_import_origin';
import { CalendarMemberEntity } from '@/server/calendar/entity/calendar_member';
import { LocationSpaceEntity } from '@/server/calendar/entity/location_space';
import { SpaceLocationMismatchError } from '@/common/exceptions/calendar';
import { ValidationError } from '@/common/exceptions/base';
import EventService from '@/server/calendar/service/events';
import type ActivityPubInterface from '@/server/activitypub/interface';
import { silentLifecycleRecorder } from '@/server/calendar/test/helpers/lifecycle-recorder';

describe('updateEvent with content', () => {
  let service: EventService;
  let sandbox = sinon.createSandbox();
  let getCalendarStub: sinon.SinonStub;
  let editableCalendarsStub: sinon.SinonStub;

  beforeEach(() => {
    service = new EventService(new EventEmitter());
    service.setEventLifecycleRecorder(silentLifecycleRecorder);
    // Stub the internal service instances created by EventService
    getCalendarStub = sandbox.stub(service['calendarService'], 'getCalendar');
    editableCalendarsStub = sandbox.stub(service['calendarService'], 'editableCalendarsForUser');
    // Stub the sibling origin lookup so user-context updateEvent's flip-check
    // does not hit the in-memory DB (the event_import_origin table is not
    // created in the shared test DB bootstrap).
    sandbox.stub(EventImportOriginEntity, 'findOne').resolves(null);
  });
  afterEach(() => {
    sandbox.restore();
  });

  it('should throw an error if event not found', async () => {
    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    findEventStub.resolves(undefined);

    await expect(service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      content: {
        en: {
          name: "testName",
          description: "description",
        },
      },
    })).rejects.toThrow('Event not found');
  });

  it('should throw an error if account does not own event', async () => {
    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    getCalendarStub.resolves(new Calendar('notTestCalendarId', 'testme'));
    editableCalendarsStub.resolves([]);
    findEventStub.resolves(new EventEntity({ calendar_id: 'testCalendarId' }));

    await expect(service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      content: {
        en: {
          name: "testName",
          description: "description",
        },
      },
    })).rejects.toThrow('Insufficient permissions to modify events in this calendar');
  });

  it('should update an event', async () => {
    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    let findEventContentStub = sandbox.stub(EventContentEntity, 'findOne');
    let saveEventStub = sandbox.stub(EventEntity.prototype, 'save');
    let saveContentStub = sandbox.stub(EventContentEntity.prototype, 'save');

    const cal = new Calendar('testCalendarId', 'testme');
    getCalendarStub.resolves(cal);
    editableCalendarsStub.resolves([cal]);
    findEventStub.resolves(EventEntity.build({ calendar_id: 'testCalendarId' }));
    findEventContentStub.resolves(EventContentEntity.build({ event_id: '11111111-1111-4111-8111-111111111111', language: 'en' }));

    let updatedEvent = await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      content: {
        en: {
          name: "updatedName",
          description: "updatedDescription",
        },
      },
    });

    expect(saveEventStub.called).toBe(true);
    expect(updatedEvent.content("en").name).toBe('updatedName');
    expect(updatedEvent.content("en").description).toBe('updatedDescription');
    expect(saveContentStub.called).toBe(true);
  });

  it('should delete event content if given empty data', async () => {
    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    let saveEventStub = sandbox.stub(EventEntity.prototype, 'save');
    let findEventContentStub = sandbox.stub(EventContentEntity, 'findOne');
    let destroyContentStub = sandbox.stub(EventContentEntity.prototype, 'destroy');

    const cal = new Calendar('testCalendarId', 'testme');
    getCalendarStub.resolves(cal);
    editableCalendarsStub.resolves([cal]);
    findEventStub.resolves(EventEntity.build({ calendar_id: 'testCalendarId' }));
    findEventContentStub.resolves(EventContentEntity.build({ event_id: '11111111-1111-4111-8111-111111111111', language: 'en' }));

    let updatedEvent = await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      content: {
        en: {},
      },
    });

    expect(saveEventStub.called).toBe(true);
    expect(updatedEvent.content("en").isEmpty()).toBe(true);
    expect(destroyContentStub.called).toBe(true);
  });

  it('should delete event content if given empty data except for language', async () => {
    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    let saveEventStub = sandbox.stub(EventEntity.prototype, 'save');
    let findEventContentStub = sandbox.stub(EventContentEntity, 'findOne');
    let destroyContentStub = sandbox.stub(EventContentEntity.prototype, 'destroy');

    const cal = new Calendar('testCalendarId', 'testme');
    getCalendarStub.resolves(cal);
    editableCalendarsStub.resolves([cal]);
    findEventStub.resolves(EventEntity.build({ calendar_id: 'testCalendarId' }));
    findEventContentStub.resolves(EventContentEntity.build({ event_id: '11111111-1111-4111-8111-111111111111', language: 'en' }));

    let updatedEvent = await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      content: {
        en: { language: 'en'},
      },
    });

    expect(saveEventStub.called).toBe(true);
    expect(updatedEvent.content("en").isEmpty()).toBe(true);
    expect(destroyContentStub.called).toBe(true);
  });

  it('should delete event content if given undefined data', async () => {
    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    let saveEventStub = sandbox.stub(EventEntity.prototype, 'save');
    let findEventContentStub = sandbox.stub(EventContentEntity, 'findOne');
    let destroyContentStub = sandbox.stub(EventContentEntity.prototype, 'destroy');

    const cal = new Calendar('testCalendarId', 'testme');
    getCalendarStub.resolves(cal);
    editableCalendarsStub.resolves([cal]);
    findEventStub.resolves(EventEntity.build({ calendar_id: 'testCalendarId' }));
    findEventContentStub.resolves(EventContentEntity.build({ event_id: '11111111-1111-4111-8111-111111111111', language: 'en' }));

    let updatedEvent = await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      content: {
        en: undefined,
      },
    });

    expect(saveEventStub.called).toBe(true);
    expect(updatedEvent.content("en").isEmpty()).toBe(true);
    expect(destroyContentStub.called).toBe(true);
  });

  it('should create event content if not found', async () => {
    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    let saveEventStub = sandbox.stub(EventEntity.prototype, 'save');
    let findEventContentStub = sandbox.stub(EventContentEntity, 'findOne');
    let createContentStub = sandbox.stub(service, 'createEventContent');

    const cal = new Calendar('testCalendarId', 'testme');
    getCalendarStub.resolves(cal);
    editableCalendarsStub.resolves([cal]);
    findEventStub.resolves(EventEntity.build({ calendar_id: 'testCalendarId' }));
    findEventContentStub.resolves(undefined);
    createContentStub.resolves(new CalendarEventContent(language.EN, 'updatedName', 'updatedDescription'));

    let updatedEvent = await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      content: {
        en: {
          name: "updatedName",
          description: "updatedDescription",
        },
      },
    });

    expect(saveEventStub.called).toBe(true);
    expect(updatedEvent.content("en").name).toBe('updatedName');
    expect(updatedEvent.content("en").description).toBe('updatedDescription');
    expect(createContentStub.called).toBe(true);
  });

});

describe('updateEvent with location', () => {
  let service: EventService;
  let sandbox = sinon.createSandbox();
  let getCalendarStub: sinon.SinonStub;
  let editableCalendarsStub: sinon.SinonStub;

  beforeEach(() => {
    service = new EventService(new EventEmitter());
    service.setEventLifecycleRecorder(silentLifecycleRecorder);
    // Stub the internal service instances created by EventService
    getCalendarStub = sandbox.stub(service['calendarService'], 'getCalendar');
    editableCalendarsStub = sandbox.stub(service['calendarService'], 'editableCalendarsForUser');
    const cal = new Calendar('testCalendarId', 'testme');
    getCalendarStub.resolves(cal);
    editableCalendarsStub.resolves([cal]);
    sandbox.stub(EventImportOriginEntity, 'findOne').resolves(null);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should add a location to an event', async () => {
    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    let saveEventStub = sandbox.stub(EventEntity.prototype, 'save');
    let findLocationStub = sandbox.stub(service['locationService'], 'findOrCreateLocation');

    findEventStub.resolves(EventEntity.build({ account_id: 'testAccountId', calendar_id: 'testCalendarId' }));
    findLocationStub.resolves(new EventLocation('testId','testLocation', 'testAddress'));

    let updatedEvent = await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      location: {
        name: "testLocation",
        address: "testAddress",
      },
    });

    expect(saveEventStub.called).toBe(true);
    expect(findLocationStub.called).toBe(true);
    expect(updatedEvent.location).toBeDefined();
    expect(updatedEvent.location?.id === 'testId');
  });

  it('should clear location from an event', async () => {

    let eventEntity = EventEntity.build({ account_id: 'testAccountId', calendar_id: 'testCalendarId', location_id: 'testLocationId' });

    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    let saveEventStub = sandbox.stub(EventEntity.prototype, 'save');
    let findLocationStub = sandbox.stub(service['locationService'], 'findOrCreateLocation');

    findEventStub.resolves(eventEntity);
    findLocationStub.resolves(new EventLocation('testId','testLocation', 'testAddress'));

    let updatedEvent = await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {});

    expect(saveEventStub.called).toBe(true);
    expect(findLocationStub.called).toBe(false);
    expect(updatedEvent.location).toBeNull();
    expect(eventEntity.location_id).toBeNull();
  });


});

describe('updateEvent Space/Place invariant', () => {
  let service: EventService;
  let sandbox = sinon.createSandbox();
  let getCalendarStub: sinon.SinonStub;
  let editableCalendarsStub: sinon.SinonStub;

  beforeEach(() => {
    service = new EventService(new EventEmitter());
    service.setEventLifecycleRecorder(silentLifecycleRecorder);
    getCalendarStub = sandbox.stub(service['calendarService'], 'getCalendar');
    editableCalendarsStub = sandbox.stub(service['calendarService'], 'editableCalendarsForUser');
    const cal = new Calendar('testCalendarId', 'testme');
    getCalendarStub.resolves(cal);
    editableCalendarsStub.resolves([cal]);
    sandbox.stub(EventImportOriginEntity, 'findOne').resolves(null);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('rejects event update with mismatched (locationId, spaceId)', async () => {
    // Place A has a Space; the update tries to attach that Space to Place B.
    const placeAId = '22222222-2222-4222-8222-222222222222';
    const placeBId = '33333333-3333-4333-8333-333333333333';
    const spaceUnderAId = '44444444-4444-4444-8444-444444444444';

    const findEventStub = sandbox.stub(EventEntity, 'findByPk');
    findEventStub.resolves(EventEntity.build({
      account_id: 'testAccountId',
      calendar_id: 'testCalendarId',
    }));

    // Caller-provided locationId points at Place B; resolving it succeeds.
    const findLocationByIdStub = sandbox.stub(service['locationService'], 'getLocationById');
    findLocationByIdStub.resolves(new EventLocation(placeBId, 'placeB', 'address'));

    // Space lookup returns a Space whose place_id is Place A — the mismatch.
    const findSpaceStub = sandbox.stub(LocationSpaceEntity, 'findByPk');
    findSpaceStub.resolves(LocationSpaceEntity.build({
      id: spaceUnderAId,
      place_id: placeAId,
    }) as unknown as LocationSpaceEntity);

    let thrown: unknown = null;
    try {
      await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
        locationId: placeBId,
        spaceId: spaceUnderAId,
      });
    }
    catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(SpaceLocationMismatchError);
    const err = thrown as SpaceLocationMismatchError;
    expect(err.spaceId).toBe(spaceUnderAId);
    expect(err.expectedPlaceId).toBe(placeBId);
    expect(err.actualPlaceId).toBe(placeAId);
  });

  it('rejects event update when spaceId is set but the Space row is missing', async () => {
    const placeBId = '33333333-3333-4333-8333-333333333333';
    const missingSpaceId = '55555555-5555-4555-8555-555555555555';

    const findEventStub = sandbox.stub(EventEntity, 'findByPk');
    findEventStub.resolves(EventEntity.build({
      account_id: 'testAccountId',
      calendar_id: 'testCalendarId',
    }));

    const findLocationByIdStub = sandbox.stub(service['locationService'], 'getLocationById');
    findLocationByIdStub.resolves(new EventLocation(placeBId, 'placeB', 'address'));

    const findSpaceStub = sandbox.stub(LocationSpaceEntity, 'findByPk');
    findSpaceStub.resolves(null);

    let thrown: unknown = null;
    try {
      await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
        locationId: placeBId,
        spaceId: missingSpaceId,
      });
    }
    catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(SpaceLocationMismatchError);
    const err = thrown as SpaceLocationMismatchError;
    expect(err.spaceId).toBe(missingSpaceId);
    expect(err.expectedPlaceId).toBe(placeBId);
    expect(err.actualPlaceId).toBe('unknown');
  });

  it('persists space_id when (locationId, spaceId) match', async () => {
    const placeId = '22222222-2222-4222-8222-222222222222';
    const spaceId = '33333333-3333-4333-8333-333333333333';

    const eventEntity = EventEntity.build({
      account_id: 'testAccountId',
      calendar_id: 'testCalendarId',
    });

    const findEventStub = sandbox.stub(EventEntity, 'findByPk');
    findEventStub.resolves(eventEntity);
    sandbox.stub(EventEntity.prototype, 'save').resolves();

    const findLocationByIdStub = sandbox.stub(service['locationService'], 'getLocationById');
    findLocationByIdStub.resolves(new EventLocation(placeId, 'place', 'address'));

    const findSpaceStub = sandbox.stub(LocationSpaceEntity, 'findByPk');
    findSpaceStub.resolves(LocationSpaceEntity.build({
      id: spaceId,
      place_id: placeId,
    }) as unknown as LocationSpaceEntity);

    await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      locationId: placeId,
      spaceId: spaceId,
    });

    expect(eventEntity.location_id).toBe(placeId);
    expect(eventEntity.space_id).toBe(spaceId);
  });

  it('clears space_id when locationId is changed and spaceId is omitted (whole-venue fallback on Place re-pick)', async () => {
    // Seed: event already has location_id=placeA and space_id=spaceUnderA.
    // Update: only locationId changes to placeB; spaceId is omitted from the
    // payload. Expected: persisted event has location_id=placeB, space_id=null.
    const placeAId = '22222222-2222-4222-8222-222222222222';
    const placeBId = '33333333-3333-4333-8333-333333333333';
    const spaceUnderAId = '44444444-4444-4444-8444-444444444444';

    const eventEntity = EventEntity.build({
      account_id: 'testAccountId',
      calendar_id: 'testCalendarId',
      location_id: placeAId,
      space_id: spaceUnderAId,
    });

    const findEventStub = sandbox.stub(EventEntity, 'findByPk');
    findEventStub.resolves(eventEntity);
    sandbox.stub(EventEntity.prototype, 'save').resolves();

    const findLocationByIdStub = sandbox.stub(service['locationService'], 'getLocationById');
    findLocationByIdStub.resolves(new EventLocation(placeBId, 'placeB', 'address'));

    await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      locationId: placeBId,
      // spaceId intentionally omitted
    });

    expect(eventEntity.location_id).toBe(placeBId);
    expect(eventEntity.space_id).toBeNull();
  });

  it('clears space_id when spaceId is explicitly null and locationId is unchanged', async () => {
    const placeAId = '22222222-2222-4222-8222-222222222222';
    const spaceUnderAId = '44444444-4444-4444-8444-444444444444';

    const eventEntity = EventEntity.build({
      account_id: 'testAccountId',
      calendar_id: 'testCalendarId',
      location_id: placeAId,
      space_id: spaceUnderAId,
    });

    const findEventStub = sandbox.stub(EventEntity, 'findByPk');
    findEventStub.resolves(eventEntity);
    sandbox.stub(EventEntity.prototype, 'save').resolves();

    const findLocationByIdStub = sandbox.stub(service['locationService'], 'getLocationById');
    findLocationByIdStub.resolves(new EventLocation(placeAId, 'placeA', 'address'));

    // Explicit locationId: placeAId keeps the location stable so we observe
    // the clear-only-space behaviour rather than the implicit "no location key
    // means clear location" path that already exists.
    await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      locationId: placeAId,
      spaceId: null,
    });

    expect(eventEntity.location_id).toBe(placeAId);
    expect(eventEntity.space_id).toBeNull();
  });

  // Regression — Wave 6 IDOR fix.
  // Before the fix, the (spaceId && effectiveLocationId) gate skipped
  // validation when spaceId was supplied without locationId AND the persisted
  // event had no location_id, allowing an attacker-supplied foreign spaceId
  // to be written to event.space_id without any parent-place check.
  it('rejects event update when spaceId is supplied and the event has no location at all', async () => {
    const orphanSpaceId = '88888888-8888-4888-8888-888888888888';

    // Event has no location_id. No locationId in payload. spaceId only.
    const eventEntity = EventEntity.build({
      account_id: 'testAccountId',
      calendar_id: 'testCalendarId',
    });

    const findEventStub = sandbox.stub(EventEntity, 'findByPk');
    findEventStub.resolves(eventEntity);
    sandbox.stub(EventEntity.prototype, 'save').resolves();

    // Stub Space lookup so we can assert it is NOT consulted (the early
    // reject must fire first, before any DB read on the supplied spaceId).
    const findSpaceStub = sandbox.stub(LocationSpaceEntity, 'findByPk');

    let thrown: unknown = null;
    try {
      await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
        spaceId: orphanSpaceId,
      });
    }
    catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(SpaceLocationMismatchError);
    const err = thrown as SpaceLocationMismatchError;
    expect(err.spaceId).toBe(orphanSpaceId);
    expect(findSpaceStub.called).toBe(false);
  });

  it('rejects spaceId-only update when the payload omits both locationId and embedded location (existing location is cleared first)', async () => {
    // Defense-in-depth case: the event already has location_id=placeA, but the
    // update supplies only spaceId (no locationId, no embedded location).
    // The pre-existing update logic clears the location in that scenario
    // (line 1016: `eventEntity.location_id && !eventParams.location` → null).
    // After the clear, no parent Place exists to validate spaceId against, so
    // the Space invariant must reject — preventing an attacker from attaching
    // an arbitrary spaceId by simply omitting location keys.
    const placeAId = '22222222-2222-4222-8222-222222222222';
    const orphanSpaceId = '99999999-9999-4999-8999-999999999999';

    const eventEntity = EventEntity.build({
      account_id: 'testAccountId',
      calendar_id: 'testCalendarId',
      location_id: placeAId,
    });

    const findEventStub = sandbox.stub(EventEntity, 'findByPk');
    findEventStub.resolves(eventEntity);
    sandbox.stub(EventEntity.prototype, 'save').resolves();

    // Stub Space lookup so we can assert it is NOT consulted (the early
    // reject must fire first, before any DB read on the supplied spaceId).
    const findSpaceStub = sandbox.stub(LocationSpaceEntity, 'findByPk');

    let thrown: unknown = null;
    try {
      await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
        spaceId: orphanSpaceId,
      });
    }
    catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(SpaceLocationMismatchError);
    const err = thrown as SpaceLocationMismatchError;
    expect(err.spaceId).toBe(orphanSpaceId);
    expect(findSpaceStub.called).toBe(false);
  });

  it('validates spaceId against embedded location.id when locationId is omitted', async () => {
    // Embedded location flows through findOrCreateLocation and updates
    // eventEntity.location_id. The Space invariant must run against that
    // resolved id even though the request did not supply locationId directly.
    const placeAId = '22222222-2222-4222-8222-222222222222';
    const placeBId = '33333333-3333-4333-8333-333333333333';
    const spaceUnderBId = '99999999-9999-4999-8999-999999999999';

    const eventEntity = EventEntity.build({
      account_id: 'testAccountId',
      calendar_id: 'testCalendarId',
    });

    const findEventStub = sandbox.stub(EventEntity, 'findByPk');
    findEventStub.resolves(eventEntity);
    sandbox.stub(EventEntity.prototype, 'save').resolves();

    const findOrCreateLocationStub = sandbox.stub(service['locationService'], 'findOrCreateLocation');
    findOrCreateLocationStub.resolves(new EventLocation(placeAId, 'placeA', 'address'));

    // Space belongs to Place B, but the resolved embedded location is Place A.
    const findSpaceStub = sandbox.stub(LocationSpaceEntity, 'findByPk');
    findSpaceStub.resolves(LocationSpaceEntity.build({
      id: spaceUnderBId,
      place_id: placeBId,
    }) as unknown as LocationSpaceEntity);

    let thrown: unknown = null;
    try {
      await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
        location: { name: 'placeA', address: 'address' },
        spaceId: spaceUnderBId,
      });
    }
    catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(SpaceLocationMismatchError);
    const err = thrown as SpaceLocationMismatchError;
    expect(err.spaceId).toBe(spaceUnderBId);
    expect(err.expectedPlaceId).toBe(placeAId);
    expect(err.actualPlaceId).toBe(placeBId);
  });
});

describe('updateEvent with schedules', () => {
  let service: EventService;
  let sandbox = sinon.createSandbox();
  let getCalendarStub: sinon.SinonStub;
  let editableCalendarsStub: sinon.SinonStub;

  beforeEach(() => {
    service = new EventService(new EventEmitter());
    service.setEventLifecycleRecorder(silentLifecycleRecorder);
    // Stub the internal service instances created by EventService
    getCalendarStub = sandbox.stub(service['calendarService'], 'getCalendar');
    editableCalendarsStub = sandbox.stub(service['calendarService'], 'editableCalendarsForUser');
    const cal = new Calendar('testCalendarId', 'testme');
    getCalendarStub.resolves(cal);
    editableCalendarsStub.resolves([cal]);
    sandbox.stub(EventImportOriginEntity, 'findOne').resolves(null);
  });
  afterEach(() => {
    sandbox.restore();
  });

  it('should add a schedule to an event', async () => {
    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    let saveEventStub = sandbox.stub(EventEntity.prototype, 'save');
    let createScheduleStub = sandbox.stub(service, 'createEventSchedule');
    let findSchedulesStub = sandbox.stub(EventScheduleEntity, 'findAll');

    findEventStub.resolves(EventEntity.build({ account_id: 'testAccountId', id: '11111111-1111-4111-8111-111111111111', calendar_id: 'testCalendarId' }));
    createScheduleStub.resolves(new CalendarEventSchedule('testScheduleId', DateTime.now(), DateTime.now().plus({days: 12})));
    findSchedulesStub.resolves([]);

    let updatedEvent = await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      schedules: [
        {
          start: new Date(),
          end: new Date(),
        },
      ],
    });

    expect(saveEventStub.called).toBe(true);
    expect(createScheduleStub.called).toBe(true);
    expect(updatedEvent.schedules.length).toBe(1);
  });

  it('should clear schedules from an event', async () => {

    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    let saveEventStub = sandbox.stub(EventEntity.prototype, 'save');
    let findSchedulesStub = sandbox.stub(EventScheduleEntity, 'findAll');
    let destroySchedulesStub = sandbox.stub(EventScheduleEntity, 'destroy');

    findEventStub.resolves(EventEntity.build({ account_id: 'testAccountId', id: '11111111-1111-4111-8111-111111111111', calendar_id: 'testCalendarId' }));
    findSchedulesStub.resolves([ EventScheduleEntity.build({ event_id: '11111111-1111-4111-8111-111111111111', id: 'testScheduleId' }) ]);

    let updatedEvent = await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      schedules: [],
    });

    expect(saveEventStub.called).toBe(true);
    expect(destroySchedulesStub.called).toBe(true);
    expect(updatedEvent.schedules.length).toBe(0);
  });

  it('should modify a schedule in an event', async () => {
    let scheduleEntity = EventScheduleEntity.build({
      id: 'testScheduleId',
      frequency: EventFrequency.WEEKLY as string,
      interval: 3,
    });

    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    let saveEventStub = sandbox.stub(EventEntity.prototype, 'save');
    let findSchedulesStub = sandbox.stub(EventScheduleEntity, 'findAll');
    let updateScheduleStub = sandbox.stub(EventScheduleEntity.prototype, 'update');

    findEventStub.resolves(EventEntity.build({ account_id: 'testAccountId', id: '11111111-1111-4111-8111-111111111111', calendar_id: 'testCalendarId' }));
    findSchedulesStub.resolves([ scheduleEntity ]);
    updateScheduleStub.callsFake(async (params) => {
      for (let key in params) {
        scheduleEntity.set(key, params[key]);
      }

      return scheduleEntity;
    });

    let updatedEvent = await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      schedules: [
        {
          id: 'testScheduleId',
          frequency: EventFrequency.DAILY,
        },
      ],
    });

    expect(saveEventStub.called).toBe(true);
    expect(findSchedulesStub.called).toBe(true);
    expect(updatedEvent.schedules.length).toBe(1);
    expect(updatedEvent.schedules[0].interval).toBe(3);
    expect(updatedEvent.schedules[0].frequency).toBe(EventFrequency.DAILY);
  });

  it('should update start_date when request sends "start" key (property name mapping)', async () => {
    let scheduleEntity = EventScheduleEntity.build({
      id: 'testScheduleId',
      start_date: new Date('2026-01-01T10:00:00Z'),
      end_date: new Date('2026-01-01T12:00:00Z'),
      timezone: 'America/Los_Angeles',
    });

    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    sandbox.stub(EventEntity.prototype, 'save');
    let findSchedulesStub = sandbox.stub(EventScheduleEntity, 'findAll');
    let updateScheduleStub = sandbox.stub(EventScheduleEntity.prototype, 'update');

    findEventStub.resolves(EventEntity.build({ account_id: 'testAccountId', id: '11111111-1111-4111-8111-111111111111', calendar_id: 'testCalendarId' }));
    findSchedulesStub.resolves([ scheduleEntity ]);
    updateScheduleStub.callsFake(async (params) => {
      for (let key in params) {
        scheduleEntity.set(key, params[key]);
      }
      return scheduleEntity;
    });

    await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      schedules: [{
        id: 'testScheduleId',
        start: '2026-06-15T14:00:00',
        end: '2026-06-15T16:00:00',
        eventEndTime: '2026-06-15T16:00:00',
      }],
    });

    const updateArgs = updateScheduleStub.firstCall.args[0];
    expect(updateArgs.start_date).toBeInstanceOf(Date);
    expect(updateArgs.start_date).not.toEqual(new Date('2026-01-01T10:00:00Z'));
    expect(updateArgs.end_date).toBeInstanceOf(Date);
  });

  it('should preserve end_date when "end" key is absent from request', async () => {
    const originalEndDate = new Date('2026-01-01T12:00:00Z');
    let scheduleEntity = EventScheduleEntity.build({
      id: 'testScheduleId',
      start_date: new Date('2026-01-01T10:00:00Z'),
      end_date: originalEndDate,
      timezone: 'UTC',
    });

    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    sandbox.stub(EventEntity.prototype, 'save');
    let findSchedulesStub = sandbox.stub(EventScheduleEntity, 'findAll');
    let updateScheduleStub = sandbox.stub(EventScheduleEntity.prototype, 'update');

    findEventStub.resolves(EventEntity.build({ account_id: 'testAccountId', id: '11111111-1111-4111-8111-111111111111', calendar_id: 'testCalendarId' }));
    findSchedulesStub.resolves([ scheduleEntity ]);
    updateScheduleStub.callsFake(async (params) => {
      for (let key in params) {
        scheduleEntity.set(key, params[key]);
      }
      return scheduleEntity;
    });

    await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      schedules: [{
        id: 'testScheduleId',
        frequency: EventFrequency.DAILY,
      }],
    });

    const updateArgs = updateScheduleStub.firstCall.args[0];
    expect(updateArgs.end_date).toEqual(originalEndDate);
  });

  it('should clear end_date when "end" key is explicitly null', async () => {
    let scheduleEntity = EventScheduleEntity.build({
      id: 'testScheduleId',
      start_date: new Date('2026-01-01T10:00:00Z'),
      end_date: new Date('2026-06-01T00:00:00Z'),
      count: 6,
      timezone: 'UTC',
    });

    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    sandbox.stub(EventEntity.prototype, 'save');
    let findSchedulesStub = sandbox.stub(EventScheduleEntity, 'findAll');
    let updateScheduleStub = sandbox.stub(EventScheduleEntity.prototype, 'update');

    findEventStub.resolves(EventEntity.build({ account_id: 'testAccountId', id: '11111111-1111-4111-8111-111111111111', calendar_id: 'testCalendarId' }));
    findSchedulesStub.resolves([ scheduleEntity ]);
    updateScheduleStub.callsFake(async (params) => {
      for (let key in params) {
        scheduleEntity.set(key, params[key]);
      }
      return scheduleEntity;
    });

    await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      schedules: [{
        id: 'testScheduleId',
        end: null,
        count: 0,
      }],
    });

    const updateArgs = updateScheduleStub.firstCall.args[0];
    expect(updateArgs.end_date).toBeNull();
    expect(updateArgs.count).toBe(0);
  });

  it('should remove an existing schedule and add a new one', async () => {
    let scheduleEntity = EventScheduleEntity.build({
      id: 'testScheduleId',
      frequency: EventFrequency.WEEKLY as string,
      interval: 3,
    });

    let findEventStub = sandbox.stub(EventEntity, 'findByPk');
    let saveEventStub = sandbox.stub(EventEntity.prototype, 'save');
    let createScheduleStub = sandbox.stub(service, 'createEventSchedule');
    let findSchedulesStub = sandbox.stub(EventScheduleEntity, 'findAll');
    let destroySchedulesStub = sandbox.stub(EventScheduleEntity, 'destroy');

    findEventStub.resolves(EventEntity.build({ account_id: 'testAccountId', id: '11111111-1111-4111-8111-111111111111', calendar_id: 'testCalendarId' }));
    findSchedulesStub.resolves([ scheduleEntity ]);
    createScheduleStub.resolves(new CalendarEventSchedule('otherTestScheduleId', DateTime.now(), DateTime.now().plus({days: 12})));

    let updatedEvent = await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      schedules: [ {
        start: new Date(),
        end: new Date(),
      } ],
    });

    expect(saveEventStub.called).toBe(true);
    expect(createScheduleStub.called).toBe(true);
    expect(destroySchedulesStub.called).toBe(true);
    expect(updatedEvent.schedules.length).toBe(1);
    expect(updatedEvent.schedules[0].id).toBe('otherTestScheduleId');

  });

});

describe('updateEvent exclusion preservation (reconcileSchedules)', () => {
  let service: EventService;
  let sandbox = sinon.createSandbox();
  let getCalendarStub: sinon.SinonStub;
  let editableCalendarsStub: sinon.SinonStub;
  const cal = new Calendar('testCalendarId', 'testme');
  const acct = new Account('testAccountId', 'testme', 'testme');
  const eventId = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    service = new EventService(new EventEmitter());
    service.setEventLifecycleRecorder(silentLifecycleRecorder);
    getCalendarStub = sandbox.stub(service['calendarService'], 'getCalendar');
    editableCalendarsStub = sandbox.stub(service['calendarService'], 'editableCalendarsForUser');
    getCalendarStub.resolves(cal);
    editableCalendarsStub.resolves([cal]);
    sandbox.stub(EventImportOriginEntity, 'findOne').resolves(null);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should preserve existing is_exclusion=true rows when payload contains only positive schedules (omit-case)', async () => {
    // An event with one positive schedule and one exclusion/cancellation row.
    const positiveEntity = EventScheduleEntity.build({
      id: 'positiveScheduleId',
      event_id: eventId,
      frequency: EventFrequency.WEEKLY as string,
      interval: 1,
      is_exclusion: false,
    });
    const exclusionEntity = EventScheduleEntity.build({
      id: 'exclusionScheduleId',
      event_id: eventId,
      is_exclusion: true,
      hide_from_public: false,
    });

    sandbox.stub(EventEntity, 'findByPk').resolves(
      EventEntity.build({ account_id: 'testAccountId', id: eventId, calendar_id: 'testCalendarId' }),
    );
    sandbox.stub(EventEntity.prototype, 'save');
    const findSchedulesStub = sandbox.stub(EventScheduleEntity, 'findAll');
    findSchedulesStub.resolves([positiveEntity, exclusionEntity]);
    const updateScheduleStub = sandbox.stub(EventScheduleEntity.prototype, 'update');
    updateScheduleStub.resolves();
    const destroyStub = sandbox.stub(EventScheduleEntity, 'destroy');

    const updated = await service.updateEvent(acct, eventId, {
      schedules: [
        { id: 'positiveScheduleId', frequency: EventFrequency.DAILY },
      ],
    });

    // Positive row was updated; destroy was not called because the payload
    // keeps the only existing positive. Exclusion row untouched.
    expect(updateScheduleStub.called).toBe(true);
    expect(destroyStub.called).toBe(false);

    // Returned model includes both the updated positive and the preserved
    // exclusion.
    expect(updated.schedules.length).toBe(2);
    const preservedExclusion = updated.schedules.find(s => s.isExclusion === true);
    expect(preservedExclusion).toBeDefined();
    expect(preservedExclusion?.id).toBe('exclusionScheduleId');
  });

  it('should destroy positives and the cancellations on them, each scoped to its class, when payload clears schedules', async () => {
    const positiveEntity = EventScheduleEntity.build({
      id: 'positiveScheduleId',
      event_id: eventId,
      start_date: new Date('2026-01-05T10:00:00Z'),
      timezone: 'UTC',
      frequency: EventFrequency.WEEKLY as string,
      interval: 1,
      is_exclusion: false,
    });
    // A cancellation on the series' second occurrence.
    const exclusionEntity = EventScheduleEntity.build({
      id: 'exclusionScheduleId',
      event_id: eventId,
      start_date: new Date('2026-01-12T10:00:00Z'),
      timezone: 'UTC',
      is_exclusion: true,
      hide_from_public: false,
    });

    sandbox.stub(EventEntity, 'findByPk').resolves(
      EventEntity.build({ account_id: 'testAccountId', id: eventId, calendar_id: 'testCalendarId' }),
    );
    sandbox.stub(EventEntity.prototype, 'save');
    sandbox.stub(EventScheduleEntity, 'findAll').resolves([positiveEntity, exclusionEntity]);
    const destroyStub = sandbox.stub(EventScheduleEntity, 'destroy');

    const updated = await service.updateEvent(acct, eventId, { schedules: [] });

    // Two destroys, each double-gated by event_id and its own is_exclusion
    // value: the positives the payload dropped, then the cancellation that
    // no longer lines up with any occurrence.
    expect(destroyStub.getCalls().map(c => c.args[0].where)).toEqual([
      { id: ['positiveScheduleId'], event_id: eventId, is_exclusion: false },
      { id: ['exclusionScheduleId'], event_id: eventId, is_exclusion: true },
    ]);

    // The removed cancellation is absent from the returned model.
    expect(updated.schedules).toEqual([]);
  });

  it('should re-key the exclusion row to the new start_date when a single event date is edited', async () => {
    // A single (non-recurring) event with one positive schedule and a
    // cancellation exclusion row keyed to the same occurrence. Editing the
    // event's date must move the exclusion to the new date so it stays
    // cancelled (cancellation-follows-event).
    //
    // The positive schedule uses a NON-UTC timezone so its resolved instant
    // diverges from its raw start_date column digits. Positive rows store
    // wall-clock digits reinterpreted via their `timezone` column
    // (keepLocalTime): raw 10:00 on 2026-01-01 in America/New_York (EST,
    // UTC-5) resolves to the instant 2026-01-01T15:00:00Z. The exclusion row
    // (no timezone → UTC convention) is keyed to that RESOLVED instant
    // (15:00Z), NOT the positive's raw 10:00 digits, because reconcileSchedules
    // matches the exclusion to the positive by resolved UTC instant — never by
    // raw column bytes.
    //
    // This divergence is the regression guard. The original bug matched/copied
    // raw start_date column bytes: here that compares 10:00Z (positive) against
    // 15:00Z (exclusion), which do NOT match, so a buggy implementation never
    // re-keys the exclusion at all. The correct implementation matches resolved
    // instants (15:00Z == 15:00Z) and re-keys. Because the divergence is built
    // into the fixture (not the runner's timezone), the guard discriminates on
    // any server timezone, including a UTC runner where the old fixture was
    // vacuous.
    const positiveRawStart = new Date('2026-01-01T10:00:00Z');
    const oldOccurrenceInstantMs = DateTime.fromISO('2026-01-01T15:00:00Z', { zone: 'UTC' }).toMillis();
    const positiveEntity = EventScheduleEntity.build({
      id: 'positiveScheduleId',
      event_id: eventId,
      start_date: positiveRawStart,
      timezone: 'America/New_York',
      is_exclusion: false,
    });
    const exclusionEntity = EventScheduleEntity.build({
      id: 'exclusionScheduleId',
      event_id: eventId,
      start_date: new Date('2026-01-01T15:00:00Z'),
      is_exclusion: true,
      hide_from_public: false,
    });

    sandbox.stub(EventEntity, 'findByPk').resolves(
      EventEntity.build({ account_id: 'testAccountId', id: eventId, calendar_id: 'testCalendarId' }),
    );
    sandbox.stub(EventEntity.prototype, 'save');
    sandbox.stub(EventScheduleEntity, 'findAll').resolves([positiveEntity, exclusionEntity]);
    const updateScheduleStub = sandbox.stub(EventScheduleEntity.prototype, 'update');
    updateScheduleStub.callsFake(async function(this: typeof positiveEntity, params: Record<string, unknown>) {
      for (const key in params) {
        this.set(key, params[key]);
      }
      return this;
    });
    // The exclusion moves through a scoped static update.
    const exclusionUpdateStub = sandbox.stub(EventScheduleEntity, 'update').resolves([1]);

    await service.updateEvent(acct, eventId, {
      schedules: [
        { id: 'positiveScheduleId', start: '2026-06-15T14:00:00', end: '2026-06-15T16:00:00' },
      ],
    });

    // The positive schedule moved to a new date.
    const positiveUpdate = updateScheduleStub.getCalls().find(c => c.thisValue === positiveEntity);
    expect(positiveUpdate).toBeDefined();
    const newStart = positiveUpdate?.args[0].start_date as Date;
    expect(newStart.getTime()).not.toBe(positiveRawStart.getTime());

    // The exclusion row was re-keyed onto the new occurrence. Positive
    // schedules and exclusion rows do NOT share a storage convention — positive
    // rows store wall-clock digits reinterpreted in their `timezone` column
    // (keepLocalTime), while exclusion rows are written as true UTC instants.
    // So the re-key is asserted by the resolved occurrence INSTANT via
    // toModel(), not by raw start_date column equality (which would only hold
    // on a UTC server).
    expect(exclusionUpdateStub.calledOnce).toBe(true);
    const [values, options] = exclusionUpdateStub.firstCall.args as [Record<string, unknown>, Record<string, any>];
    expect(options.where).toEqual({ id: 'exclusionScheduleId', event_id: eventId, is_exclusion: true });
    const reKeyedInstantMs = EventScheduleEntity.build({
      start_date: values.start_date as Date,
      timezone: exclusionEntity.timezone,
      is_exclusion: true,
    }).toModel().startDate?.toUTC().toMillis();
    expect(reKeyedInstantMs).toBe(positiveEntity.toModel().startDate?.toUTC().toMillis());
    // And it is genuinely the NEW occurrence, not the old one (15:00Z).
    expect(reKeyedInstantMs).not.toBe(oldOccurrenceInstantMs);
  });

  it('should remove a weekly series\' cancellation when the series moves to another date', async () => {
    // A recurring schedule's cancellations follow it by position only through
    // the shift gate, which requires the same wall date or the same instant.
    // Moving the series from January to June fails it, so the cancellation on
    // its first occurrence is removed rather than re-keyed.
    const oldStart = new Date('2026-01-01T10:00:00Z');
    const positiveEntity = EventScheduleEntity.build({
      id: 'positiveScheduleId',
      event_id: eventId,
      start_date: oldStart,
      frequency: EventFrequency.WEEKLY as string,
      interval: 1,
      timezone: 'UTC',
      is_exclusion: false,
    });
    const exclusionEntity = EventScheduleEntity.build({
      id: 'exclusionScheduleId',
      event_id: eventId,
      start_date: oldStart,
      is_exclusion: true,
      hide_from_public: false,
    });

    sandbox.stub(EventEntity, 'findByPk').resolves(
      EventEntity.build({ account_id: 'testAccountId', id: eventId, calendar_id: 'testCalendarId' }),
    );
    sandbox.stub(EventEntity.prototype, 'save');
    sandbox.stub(EventScheduleEntity, 'findAll').resolves([positiveEntity, exclusionEntity]);
    const updateScheduleStub = sandbox.stub(EventScheduleEntity.prototype, 'update');
    updateScheduleStub.callsFake(async function(this: typeof positiveEntity, params: Record<string, unknown>) {
      for (const key in params) {
        this.set(key, params[key]);
      }
      return this;
    });
    const staticUpdateStub = sandbox.stub(EventScheduleEntity, 'update').resolves([1]);
    const destroyStub = sandbox.stub(EventScheduleEntity, 'destroy').resolves(1);

    const updated = await service.updateEvent(acct, eventId, {
      schedules: [
        { id: 'positiveScheduleId', start: '2026-06-15T14:00:00' },
      ],
    });

    // Removed through the scoped destroy, never moved or written in place.
    expect(destroyStub.calledOnce).toBe(true);
    expect(destroyStub.firstCall.args[0].where).toEqual({ id: ['exclusionScheduleId'], event_id: eventId, is_exclusion: true });
    expect(staticUpdateStub.called).toBe(false);
    expect(updateScheduleStub.getCalls().some(c => c.thisValue === exclusionEntity)).toBe(false);
    expect(updated.schedules.some(s => s.isExclusion)).toBe(false);
  });

  /**
   * A weekly Monday 10:00 Los Angeles series from 2026-01-05 (raw wall-clock
   * digits, as positive rows store them) with two cancellations stored as UTC
   * instants: the 2nd Monday (shown) and the 4th (hidden), plus any extra
   * cancellation rows given.
   */
  function weeklySeriesWithCancellations(extraExclusions: Array<{ id: string; start: string; hidden: boolean }> = []) {
    const positiveEntity = EventScheduleEntity.build({
      id: 'positiveScheduleId',
      event_id: eventId,
      start_date: new Date('2026-01-05T10:00:00Z'),
      timezone: 'America/Los_Angeles',
      frequency: EventFrequency.WEEKLY as string,
      interval: 1,
      count: 0,
      by_day: '',
      is_exclusion: false,
    });
    const secondMonday = EventScheduleEntity.build({
      id: 'secondMondayId',
      event_id: eventId,
      start_date: new Date('2026-01-12T18:00:00Z'),
      timezone: 'UTC',
      is_exclusion: true,
      hide_from_public: false,
    });
    const fourthMonday = EventScheduleEntity.build({
      id: 'fourthMondayId',
      event_id: eventId,
      start_date: new Date('2026-01-26T18:00:00Z'),
      timezone: 'UTC',
      is_exclusion: true,
      hide_from_public: true,
    });
    sandbox.stub(EventEntity, 'findByPk').resolves(
      EventEntity.build({ account_id: 'testAccountId', id: eventId, calendar_id: 'testCalendarId' }),
    );
    sandbox.stub(EventEntity.prototype, 'save');
    const extras = extraExclusions.map(({ id, start, hidden }) => EventScheduleEntity.build({
      id,
      event_id: eventId,
      start_date: new Date(start),
      timezone: 'UTC',
      is_exclusion: true,
      hide_from_public: hidden,
    }));
    sandbox.stub(EventScheduleEntity, 'findAll').resolves([positiveEntity, secondMonday, fourthMonday, ...extras]);
    const instanceUpdate = sandbox.stub(EventScheduleEntity.prototype, 'update').callsFake(async function(this: typeof positiveEntity, params: Record<string, unknown>) {
      for (const key in params) {
        this.set(key, params[key]);
      }
      return this;
    });
    return {
      secondMonday,
      instanceUpdate,
      instanceSave: sandbox.stub(EventScheduleEntity.prototype, 'save').resolves(),
      staticUpdate: sandbox.stub(EventScheduleEntity, 'update').resolves([1]),
      destroy: sandbox.stub(EventScheduleEntity, 'destroy').resolves(1),
    };
  }

  it('should move and remove cancellations in the transaction when a schedule edit shifts them', async () => {
    const { staticUpdate, destroy } = weeklySeriesWithCancellations();
    let commit: () => void = () => {};
    const fakeTx = { afterCommit: (cb: () => void) => { commit = cb; } } as any;
    const emit = sandbox.spy(service['eventBus'], 'emit');

    // An hour later, and three occurrences: the 2nd Monday moves to 11:00 on
    // its own date, the 4th falls past the new end.
    const updated = await service.updateEvent(acct, eventId, {
      schedules: [
        { id: 'positiveScheduleId', start: '2026-01-05T11:00:00-08:00', timezone: 'America/Los_Angeles', count: 3 },
      ],
    }, undefined, fakeTx);

    expect(staticUpdate.calledOnce).toBe(true);
    const [values, updateOptions] = staticUpdate.firstCall.args as [Record<string, unknown>, Record<string, any>];
    expect((values.start_date as Date).toISOString()).toBe('2026-01-12T19:00:00.000Z');
    expect(values).not.toHaveProperty('hide_from_public');
    expect(updateOptions.where).toEqual({ id: 'secondMondayId', event_id: eventId, is_exclusion: true });
    expect(updateOptions.transaction).toBe(fakeTx);

    expect(destroy.calledOnce).toBe(true);
    const destroyOptions = destroy.firstCall.args[0] as Record<string, any>;
    expect(destroyOptions.where).toEqual({ id: ['fourthMondayId'], event_id: eventId, is_exclusion: true });
    expect(destroyOptions.transaction).toBe(fakeTx);

    commit();
    await new Promise(resolve => setImmediate(resolve));
    const payload = emit.getCalls().find(c => c.args[0] === 'eventUpdated')?.args[1] as { event: { schedules: CalendarEventSchedule[] } };
    for (const schedules of [updated.schedules, payload.event.schedules]) {
      const exclusions = schedules.filter(s => s.isExclusion);
      expect(exclusions.map(s => s.id)).toEqual(['secondMondayId']);
      expect(exclusions[0].startDate?.toUTC().toISO()).toBe('2026-01-12T19:00:00.000Z');
      expect(exclusions[0].hideFromPublic).toBe(false);
    }
  });

  it('should keep a moved hidden cancellation hidden in the emitted eventUpdated payload', async () => {
    weeklySeriesWithCancellations();
    const emit = sandbox.spy(service['eventBus'], 'emit');

    await service.updateEvent(acct, eventId, {
      schedules: [
        { id: 'positiveScheduleId', start: '2026-01-05T11:00:00-08:00', timezone: 'America/Los_Angeles' },
      ],
    });

    // The emit rides the update's own transaction's afterCommit.
    await waitFor(() => emit.getCalls().some(c => c.args[0] === 'eventUpdated'));
    const payload = emit.getCalls().find(c => c.args[0] === 'eventUpdated')?.args[1] as { event: { schedules: CalendarEventSchedule[] } };
    const fourth = payload.event.schedules.find(s => s.id === 'fourthMondayId');
    expect(fourth?.startDate?.toUTC().toISO()).toBe('2026-01-26T19:00:00.000Z');
    expect(fourth?.hideFromPublic).toBe(true);
  });

  it('should write hide_from_public on the survivor, scoped to its row, when a hidden mover collides with it', async () => {
    // A shown row already at 11:00 on the 4th Monday; the hidden 10:00 row
    // that day shifts onto it.
    const { staticUpdate, destroy } = weeklySeriesWithCancellations([
      { id: 'shownAtElevenId', start: '2026-01-26T19:00:00Z', hidden: false },
    ]);

    await service.updateEvent(acct, eventId, {
      schedules: [
        { id: 'positiveScheduleId', start: '2026-01-05T11:00:00-08:00', timezone: 'America/Los_Angeles' },
      ],
    });

    const survivorWrite = staticUpdate.getCalls().find(c => (c.args[1] as Record<string, any>).where.id === 'shownAtElevenId');
    expect(survivorWrite).toBeDefined();
    const [values, options] = survivorWrite!.args as [Record<string, unknown>, Record<string, any>];
    expect(values.hide_from_public).toBe(true);
    expect((values.start_date as Date).toISOString()).toBe('2026-01-26T19:00:00.000Z');
    expect(options.where).toEqual({ id: 'shownAtElevenId', event_id: eventId, is_exclusion: true });

    expect(destroy.calledOnce).toBe(true);
    expect((destroy.firstCall.args[0] as Record<string, any>).where).toEqual({ id: ['fourthMondayId'], event_id: eventId, is_exclusion: true });
  });

  it('should not update or destroy any cancellation on a description-only edit', async () => {
    const { staticUpdate, destroy } = weeklySeriesWithCancellations();
    sandbox.stub(EventContentEntity, 'findOne').resolves(EventContentEntity.build({ event_id: eventId, language: 'en' }));
    sandbox.stub(EventContentEntity.prototype, 'save');

    // The editor sends the unchanged schedule back with every save.
    await service.updateEvent(acct, eventId, {
      content: { en: { name: 'Standup', description: 'New description' } },
      schedules: [
        { id: 'positiveScheduleId', start: '2026-01-05T10:00:00-08:00', timezone: 'America/Los_Angeles', frequency: 'weekly', interval: 1 },
      ],
    });

    expect(staticUpdate.called).toBe(false);
    expect(destroy.called).toBe(false);
  });

  it('should accept an echoed cancellation without writing it', async () => {
    const { secondMonday, instanceUpdate, instanceSave, staticUpdate, destroy } = weeklySeriesWithCancellations();
    sandbox.stub(EventContentEntity, 'findOne').resolves(EventContentEntity.build({ event_id: eventId, language: 'en' }));
    sandbox.stub(EventContentEntity.prototype, 'save');

    // A client that saves the GET body back: the unchanged positive, plus the
    // cancellation by id — here with a tampered start that must be ignored.
    const updated = await service.updateEvent(acct, eventId, {
      content: { en: { name: 'Standup', description: 'New description' } },
      schedules: [
        { id: 'positiveScheduleId', start: '2026-01-05T10:00:00-08:00', timezone: 'America/Los_Angeles', frequency: 'weekly', interval: 1 },
        { id: 'secondMondayId', start: '2026-02-02T18:00:00Z', timezone: 'UTC', isException: true, hideFromPublic: true },
      ],
    });

    expect(instanceUpdate.getCalls().some(c => c.thisValue === secondMonday)).toBe(false);
    expect(instanceSave.called).toBe(false);
    expect(staticUpdate.called).toBe(false);
    expect(destroy.called).toBe(false);

    const echoed = updated.schedules.find(s => s.id === 'secondMondayId');
    expect(echoed?.isExclusion).toBe(true);
    expect(echoed?.startDate?.toUTC().toISO()).toBe('2026-01-12T18:00:00.000Z');
    expect(echoed?.hideFromPublic).toBe(false);
  });

  it.each([
    ['has no id', { start: '2026-02-02T18:00:00Z', isException: true }],
    ['has no id and a string flag', { start: '2026-02-02T18:00:00Z', isException: 'true' }],
    ['has no id and a numeric flag', { start: '2026-02-02T18:00:00Z', isException: 1 }],
    ['has an unknown id', { id: '22222222-2222-4222-8222-222222222222', isException: true }],
    ['has an unknown id with no flag', { id: '22222222-2222-4222-8222-222222222222' }],
    ['carries a positive row\'s id', { id: 'positiveScheduleId', isException: true }],
    ['carries a cancellation\'s id flagged as positive', { id: 'secondMondayId', isException: false }],
    ['carries a cancellation\'s id with no flag', { id: 'secondMondayId' }],
  ])('should reject a schedule entry that %s before any write', async (_label, entry) => {
    const { instanceUpdate, instanceSave, staticUpdate, destroy } = weeklySeriesWithCancellations();

    // A valid positive edit precedes the bad entry, so a write would run
    // first if the guard did not partition the whole payload up front.
    const result = service.updateEvent(acct, eventId, {
      schedules: [
        { id: 'positiveScheduleId', start: '2026-01-05T11:00:00-08:00', timezone: 'America/Los_Angeles' },
        entry,
      ],
    });

    await expect(result).rejects.toBeInstanceOf(ValidationError);
    await expect(result).rejects.toThrow('Exclusion schedules cannot be created or modified through updateEvent');
    expect(instanceUpdate.called).toBe(false);
    expect(instanceSave.called).toBe(false);
    expect(staticUpdate.called).toBe(false);
    expect(destroy.called).toBe(false);
  });

  it.each([
    ['a string', 'not-a-list'],
    ['a list with a null entry', [
      { id: 'positiveScheduleId', start: '2026-01-05T11:00:00-08:00', timezone: 'America/Los_Angeles' },
      null,
    ]],
  ])('should reject a schedules payload that is %s before any write', async (_label, schedules) => {
    const { instanceUpdate, instanceSave, staticUpdate, destroy } = weeklySeriesWithCancellations();

    const result = service.updateEvent(acct, eventId, { schedules });

    await expect(result).rejects.toBeInstanceOf(ValidationError);
    await expect(result).rejects.toThrow('Exclusion schedules cannot be created or modified through updateEvent');
    expect(instanceUpdate.called).toBe(false);
    expect(instanceSave.called).toBe(false);
    expect(staticUpdate.called).toBe(false);
    expect(destroy.called).toBe(false);
  });

  it('should update a positive that carries isException: false without touching is_exclusion', async () => {
    const { instanceUpdate } = weeklySeriesWithCancellations();

    await service.updateEvent(acct, eventId, {
      schedules: [
        { id: 'positiveScheduleId', start: '2026-01-05T11:00:00-08:00', timezone: 'America/Los_Angeles', isException: false },
      ],
    });

    expect(instanceUpdate.calledOnce).toBe(true);
    const call = instanceUpdate.firstCall;
    expect((call.thisValue as EventScheduleEntity).id).toBe('positiveScheduleId');
    expect(call.args[0]).not.toHaveProperty('is_exclusion');
    expect((call.thisValue as EventScheduleEntity).is_exclusion).toBe(false);
  });

  it('should create an id-less positive that carries isException: false as a positive row', async () => {
    const { instanceSave } = weeklySeriesWithCancellations();

    await service.updateEvent(acct, eventId, {
      schedules: [
        { start: '2026-01-05T11:00:00-08:00', timezone: 'America/Los_Angeles', frequency: 'weekly', interval: 1, isException: false },
      ],
    });

    expect(instanceSave.calledOnce).toBe(true);
    expect((instanceSave.firstCall.thisValue as EventScheduleEntity).is_exclusion).toBe(false);
  });

  it('should clear positives for an echo-only payload exactly as for an empty one', async () => {
    // Recorded contract, not a guard: an echoed cancellation is skipped, so a
    // payload holding nothing else has no positive in it, like schedules: [].
    // Both destroy the positives and, with them, every cancellation that lined
    // up with one. The writes are stubbed and leave the loaded rows as they
    // were, so both runs can share the fixture; each run's writes are the
    // calls it adds.
    const { instanceUpdate, instanceSave, staticUpdate, destroy } = weeklySeriesWithCancellations();
    const writesFor = async (schedules: unknown[]) => {
      const before = [instanceUpdate, instanceSave, staticUpdate, destroy].map(s => s.callCount);
      await service.updateEvent(acct, eventId, { schedules });
      return {
        instanceUpdates: instanceUpdate.callCount - before[0],
        instanceSaves: instanceSave.callCount - before[1],
        staticUpdates: staticUpdate.getCalls().slice(before[2]).map(c => c.args),
        destroys: destroy.getCalls().slice(before[3]).map(c => (c.args[0] as Record<string, any>).where),
      };
    };

    const empty = await writesFor([]);
    const echoOnly = await writesFor([
      { id: 'secondMondayId', start: '2026-01-12T18:00:00Z', timezone: 'UTC', isException: true },
    ]);

    expect(empty.destroys).toEqual([
      { id: ['positiveScheduleId'], event_id: eventId, is_exclusion: false },
      { id: ['secondMondayId', 'fourthMondayId'], event_id: eventId, is_exclusion: true },
    ]);
    expect(echoOnly).toEqual(empty);
  });

  it('should move a cancellation when an import replaces the lone schedule with an id-less one', async () => {
    const { instanceSave, staticUpdate, destroy } = weeklySeriesWithCancellations();

    // The shape buildEventParamsForUpdate sends: a positive with no id, an
    // hour later than the stored series.
    const imported = new CalendarEventSchedule(undefined, DateTime.fromISO('2026-01-05T11:00:00', { zone: 'America/Los_Angeles' }));
    imported.frequency = EventFrequency.WEEKLY;
    imported.interval = 1;

    await service.updateEvent(acct, eventId, { schedules: [imported.toObject()] });

    // The replacement is created and the old positive destroyed, positive-scoped.
    expect(instanceSave.calledOnce).toBe(true);
    const positiveDestroy = destroy.getCalls().find(c => (c.args[0] as Record<string, any>).where.is_exclusion === false);
    expect((positiveDestroy?.args[0] as Record<string, any>).where).toEqual({ id: ['positiveScheduleId'], event_id: eventId, is_exclusion: false });

    const moveWrite = staticUpdate.getCalls().find(c => (c.args[1] as Record<string, any>).where.id === 'secondMondayId');
    expect(moveWrite).toBeDefined();
    const [values, options] = moveWrite!.args as [Record<string, unknown>, Record<string, any>];
    expect(options.where).toEqual({ id: 'secondMondayId', event_id: eventId, is_exclusion: true });
    expect((values.start_date as Date).toISOString()).toBe('2026-01-12T19:00:00.000Z');
  });

  it('should leave exclusions deleted after a restore (edit unrelated field post-restore)', async () => {
    // Scenario: a cancellation was restored elsewhere (the exclusion row was
    // deleted). Editing an unrelated field (e.g. content) must not recreate
    // the exclusion, and the positive schedule must still update cleanly.
    const positiveEntity = EventScheduleEntity.build({
      id: 'positiveScheduleId',
      event_id: eventId,
      frequency: EventFrequency.WEEKLY as string,
      is_exclusion: false,
    });

    sandbox.stub(EventEntity, 'findByPk').resolves(
      EventEntity.build({ account_id: 'testAccountId', id: eventId, calendar_id: 'testCalendarId' }),
    );
    sandbox.stub(EventEntity.prototype, 'save');
    // No exclusion row returned — it has been deleted by the restore flow.
    sandbox.stub(EventScheduleEntity, 'findAll').resolves([positiveEntity]);
    const destroyStub = sandbox.stub(EventScheduleEntity, 'destroy');
    const findContentStub = sandbox.stub(EventContentEntity, 'findOne');
    findContentStub.resolves(EventContentEntity.build({ event_id: eventId, language: 'en' }));
    sandbox.stub(EventContentEntity.prototype, 'save');

    // Editing content only — no schedules key in the payload at all. The
    // reconcileSchedules helper is not invoked.
    const updated = await service.updateEvent(acct, eventId, {
      content: {
        en: { name: 'newName', description: 'newDescription' },
      },
    });

    expect(destroyStub.called).toBe(false);
    // No exclusions are fabricated by the edit; schedules list is untouched.
    expect(updated.schedules.some(s => s.isExclusion === true)).toBe(false);
  });
});

describe('updateEvent with mediaId', () => {
  let service: EventService;
  let sandbox = sinon.createSandbox();
  let getCalendarStub: sinon.SinonStub;
  let editableCalendarsStub: sinon.SinonStub;
  let mockMediaInterface: { getMediaById: sinon.SinonStub };
  const cal = new Calendar('testCalendarId', 'testme');
  const acct = new Account('testAccountId', 'testme', 'testme');

  beforeEach(async () => {
    const { Media: _Media } = await import('@/common/model/media');
    const _MediaInterface = (await import('@/server/media/interface')).default;

    service = new EventService(new EventEmitter());
    service.setEventLifecycleRecorder(silentLifecycleRecorder);
    getCalendarStub = sandbox.stub(service['calendarService'], 'getCalendar');
    editableCalendarsStub = sandbox.stub(service['calendarService'], 'editableCalendarsForUser');
    getCalendarStub.resolves(cal);
    editableCalendarsStub.resolves([cal]);
    sandbox.stub(EventImportOriginEntity, 'findOne').resolves(null);

    mockMediaInterface = { getMediaById: sandbox.stub() };
    service.setMediaInterface(mockMediaInterface as unknown as InstanceType<typeof MediaInterface>);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should attach media when mediaId belongs to the same calendar', async () => {
    const { Media } = await import('@/common/model/media');
    const media = new Media('mediaId1', 'testCalendarId', 'abc123', 'photo.jpg', 'image/jpeg', 1024);
    mockMediaInterface.getMediaById.resolves(media);

    sandbox.stub(EventEntity, 'findByPk').resolves(EventEntity.build({ calendar_id: 'testCalendarId' }));
    sandbox.stub(EventEntity.prototype, 'save').resolves();

    const updatedEvent = await service.updateEvent(acct, '11111111-1111-4111-8111-111111111111', {
      mediaId: 'mediaId1',
    });

    expect(mockMediaInterface.getMediaById.calledWith('mediaId1')).toBe(true);
    expect(updatedEvent.media).toBe(media);
  });

  it('should throw an error when updating with a mediaId from a different calendar', async () => {
    const { Media } = await import('@/common/model/media');
    const media = new Media('mediaId1', 'otherCalendarId', 'abc123', 'photo.jpg', 'image/jpeg', 1024);
    mockMediaInterface.getMediaById.resolves(media);

    sandbox.stub(EventEntity, 'findByPk').resolves(EventEntity.build({ calendar_id: 'testCalendarId' }));
    sandbox.stub(EventEntity.prototype, 'save').resolves();

    await expect(service.updateEvent(acct, '11111111-1111-4111-8111-111111111111', {
      mediaId: 'mediaId1',
    })).rejects.toThrow('Media not found or does not belong to this calendar');
  });

  it('should throw an error when updating with a mediaId that is not found', async () => {
    mockMediaInterface.getMediaById.resolves(null);

    sandbox.stub(EventEntity, 'findByPk').resolves(EventEntity.build({ calendar_id: 'testCalendarId' }));
    sandbox.stub(EventEntity.prototype, 'save').resolves();

    await expect(service.updateEvent(acct, '11111111-1111-4111-8111-111111111111', {
      mediaId: 'nonexistentMediaId',
    })).rejects.toThrow('Media not found or does not belong to this calendar');
  });

});

describe('updateEvent on a remote calendar', () => {
  const sandbox = sinon.createSandbox();

  afterEach(() => {
    sandbox.restore();
  });

  it('leaves the audience out of the params sent to the owning instance', async () => {
    const service = new EventService(new EventEmitter());
    const publishEventUpdate = sandbox.stub().resolves();
    service.setActivityPubInterface({
      ...silentLifecycleRecorder,
      findCalendarActorByCalendarId: sandbox.stub().resolves({ id: 'actor-id' }),
      publishEventUpdate,
    } as unknown as ActivityPubInterface);
    sandbox.stub(service['calendarService'], 'getCalendar').resolves(null);
    sandbox.stub(service['calendarService'], 'editableCalendarsForUser').resolves([]);
    sandbox.stub(CalendarMemberEntity, 'findOne').resolves({
      calendarActor: { toModel: () => ({ id: 'actor-id' }) },
    } as unknown as CalendarMemberEntity);
    sandbox.stub(EventEntity, 'findByPk').resolves(null);

    await service.updateEvent(new Account('testAccountId', 'testme', 'testme'), '11111111-1111-4111-8111-111111111111', {
      calendarId: 'remote-calendar-id',
      content: { en: { name: 'Staff meeting' } },
      audience: 'not_open',
    });

    expect(publishEventUpdate.calledOnce).toBe(true);
    expect(publishEventUpdate.firstCall.args[1].eventParams).toEqual({
      calendarId: 'remote-calendar-id',
      content: { en: { name: 'Staff meeting' } },
    });
  });
});
