import { describe, it, expect, beforeEach } from 'vitest';
import { EventEntity } from '../entity/event';
import { CalendarEvent, EVENT_AUDIENCE_VALUES, EVENT_STATUS_VALUES } from '@/common/model/events';

describe('EventEntity Schema - Calendar ID Support', () => {
  let uuidIdentifier: string;
  let eventId: string;

  beforeEach(() => {
    uuidIdentifier = '123e4567-e89b-12d3-a456-426614174000';
    eventId = '987e6543-e21b-45d3-b789-426614174999';
  });

  it('should create EventEntity with UUID calendar_id for local events', async () => {
    const event = new CalendarEvent(eventId, uuidIdentifier, '/testcalendar/event-1');
    const eventEntity = EventEntity.fromModel(event);

    expect(eventEntity.calendar_id).toBe(uuidIdentifier);
    expect(typeof eventEntity.calendar_id).toBe('string');
    expect(eventEntity.calendar_id).toMatch(/^[0-9a-f-]+$/i);
  });

  it('should create EventEntity with null calendar_id for remote events', async () => {
    const event = new CalendarEvent(eventId, null, 'https://remote.example.com/events/123');
    const eventEntity = EventEntity.fromModel(event);

    expect(eventEntity.calendar_id).toBeNull();
  });

  it('should allow building EventEntity with UUID calendar_id', async () => {
    const built = EventEntity.build({
      id: eventId,
      calendar_id: uuidIdentifier,
      event_source_url: '/testcalendar/event-1',
    });

    expect(built.calendar_id).toBe(uuidIdentifier);
    expect(built.id).toBe(eventId);
  });

  it('should allow building EventEntity with null calendar_id (remote event)', async () => {
    const built = EventEntity.build({
      id: eventId,
      calendar_id: null,
      event_source_url: 'https://remote.example.com/events/123',
    });

    expect(built.calendar_id).toBeNull();
    expect(built.id).toBe(eventId);
  });

  it('should convert toModel with UUID calendar_id', () => {
    const eventEntity = EventEntity.build({
      id: eventId,
      calendar_id: uuidIdentifier,
      event_source_url: '/testcalendar/event-1',
    });

    const model = eventEntity.toModel();

    expect(model.calendarId).toBe(uuidIdentifier);
    expect(model.id).toBe(eventId);
    expect(model.isLocal()).toBe(true);
    expect(model.isRemote()).toBe(false);
  });

  it('should convert toModel with null calendar_id (remote event)', () => {
    const eventEntity = EventEntity.build({
      id: eventId,
      calendar_id: null,
      event_source_url: 'https://remote.example.com/events/123',
    });

    const model = eventEntity.toModel();

    expect(model.calendarId).toBeNull();
    expect(model.id).toBe(eventId);
    expect(model.isLocal()).toBe(false);
    expect(model.isRemote()).toBe(true);
  });

  it('should round-trip externalUrl and urlPrompt from model through entity back to model', () => {
    const event = new CalendarEvent(eventId, uuidIdentifier, '/testcalendar/event-1');
    event.externalUrl = 'https://example.com/tickets';
    event.urlPrompt = 'tickets';

    const entity = EventEntity.fromModel(event);
    expect(entity.external_url).toBe('https://example.com/tickets');
    expect(entity.url_prompt).toBe('tickets');

    const roundTripped = entity.toModel();
    expect(roundTripped.externalUrl).toBe('https://example.com/tickets');
    expect(roundTripped.urlPrompt).toBe('tickets');
  });

  it('should round-trip null externalUrl and urlPrompt', () => {
    const event = new CalendarEvent(eventId, uuidIdentifier, '/testcalendar/event-1');

    const entity = EventEntity.fromModel(event);
    expect(entity.external_url ?? null).toBeNull();
    expect(entity.url_prompt ?? null).toBeNull();

    const roundTripped = entity.toModel();
    expect(roundTripped.externalUrl).toBeNull();
    expect(roundTripped.urlPrompt).toBeNull();
  });

  it.each(EVENT_STATUS_VALUES)('should round-trip status %s from model through entity back to model', (status) => {
    const event = new CalendarEvent(eventId, uuidIdentifier, '/testcalendar/event-1');
    event.status = status;

    const entity = EventEntity.fromModel(event);
    expect(entity.status).toBe(status);
    expect(entity.toModel().status).toBe(status);
  });

  it('should default status to scheduled, and read an unknown stored value as scheduled', () => {
    const entity = EventEntity.build({ id: eventId, calendar_id: uuidIdentifier });
    expect(entity.status).toBe('scheduled');

    entity.status = 'postponed';
    expect(entity.toModel().status).toBe('scheduled');
  });

  it.each(EVENT_AUDIENCE_VALUES)('should round-trip audience %s from model through entity back to model', (audience) => {
    const event = new CalendarEvent(eventId, uuidIdentifier, '/testcalendar/event-1');
    event.audience = audience;

    const entity = EventEntity.fromModel(event);
    expect(entity.audience).toBe(audience);
    expect(entity.toModel().audience).toBe(audience);
  });

  it('should default audience to open, and read an unknown stored value as open', () => {
    const entity = EventEntity.build({ id: eventId, calendar_id: uuidIdentifier });
    expect(entity.audience).toBe('open');

    entity.audience = 'members';
    expect(entity.toModel().audience).toBe('open');
  });
});
