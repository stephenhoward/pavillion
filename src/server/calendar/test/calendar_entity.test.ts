import { describe, it, expect } from 'vitest';

import { Calendar } from '@/common/model/calendar';
import { EVENT_AUDIENCE_VALUES } from '@/common/model/events';
import { CalendarEntity } from '@/server/calendar/entity/calendar';

describe('CalendarEntity default_event_audience', () => {
  const calendarId = '123e4567-e89b-12d3-a456-426614174000';

  it.each(EVENT_AUDIENCE_VALUES)('round-trips %s from model through entity back to model', (audience) => {
    const calendar = new Calendar(calendarId, 'test-calendar');
    calendar.defaultEventAudience = audience;

    const entity = CalendarEntity.fromModel(calendar);
    expect(entity.default_event_audience).toBe(audience);
    expect(entity.toModel().defaultEventAudience).toBe(audience);
  });

  it('defaults to open, and reads an unknown stored value as open', () => {
    const entity = CalendarEntity.build({ id: calendarId, url_name: 'test-calendar' });
    expect(entity.default_event_audience).toBe('open');

    entity.default_event_audience = 'members';
    expect(entity.toModel().defaultEventAudience).toBe('open');
  });
});
