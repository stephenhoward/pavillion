import { describe, it, expect } from 'vitest';
import { DateTime } from 'luxon';
import { CalendarEventSchedule } from '@/common/model/events';

describe('CalendarEventSchedule.eventEndTime', () => {

  it('should default to null on new instance', () => {
    const schedule = new CalendarEventSchedule();
    expect(schedule.eventEndTime).toBeNull();
  });

  it('should serialize eventEndTime as ISO string in toObject()', () => {
    const schedule = new CalendarEventSchedule('s1');
    const endTime = DateTime.fromISO('2026-04-03T17:00:00.000Z');
    schedule.eventEndTime = endTime;

    const obj = schedule.toObject();
    expect(obj.eventEndTime).toBe(endTime.toISO());
  });

  it('should serialize null eventEndTime as null in toObject()', () => {
    const schedule = new CalendarEventSchedule('s1');
    schedule.eventEndTime = null;

    const obj = schedule.toObject();
    expect(obj.eventEndTime).toBeNull();
  });

  it('should deserialize eventEndTime from ISO string in fromObject()', () => {
    const iso = '2026-04-03T17:00:00.000Z';
    const obj = {
      id: 's1',
      start: '2026-04-03T10:00:00.000Z',
      eventEndTime: iso,
      interval: 0,
      count: 0,
      byDay: [],
      isException: false,
    };

    const schedule = CalendarEventSchedule.fromObject(obj);
    expect(schedule.eventEndTime).toBeDefined();
    expect(schedule.eventEndTime!.toISO()).toBe(DateTime.fromISO(iso).toISO());
  });

  it('should leave eventEndTime null when key is absent in fromObject()', () => {
    const obj = {
      id: 's1',
      start: '2026-04-03T10:00:00.000Z',
      interval: 0,
      count: 0,
      byDay: [],
      isException: false,
    };

    const schedule = CalendarEventSchedule.fromObject(obj);
    expect(schedule.eventEndTime).toBeNull();
  });

  it('should serialize null startDate as null in toObject()', () => {
    const schedule = new CalendarEventSchedule('s1');
    expect(schedule.toObject().start).toBeNull();
  });

  it('should serialize null endDate as null in toObject()', () => {
    const schedule = new CalendarEventSchedule('s1');
    expect(schedule.toObject().end).toBeNull();
  });

  it('should serialize null frequency as null in toObject()', () => {
    const schedule = new CalendarEventSchedule('s1');
    expect(schedule.toObject().frequency).toBeNull();
  });

  it('should round-trip eventEndTime through toObject and fromObject', () => {
    const schedule = new CalendarEventSchedule('s1');
    schedule.startDate = DateTime.fromISO('2026-04-03T10:00:00.000Z');
    schedule.eventEndTime = DateTime.fromISO('2026-04-03T17:30:00.000Z');
    schedule.interval = 1;
    schedule.count = 0;
    schedule.byDay = [];
    schedule.isExclusion = false;

    const obj = schedule.toObject();
    const restored = CalendarEventSchedule.fromObject(obj);

    expect(restored.eventEndTime).toBeDefined();
    expect(restored.eventEndTime!.toMillis()).toBe(schedule.eventEndTime.toMillis());
    expect(restored.eventEndTime!.zoneName).toBe(schedule.eventEndTime.zoneName);
  });
});

describe('CalendarEventSchedule.fromObject interval and count', () => {

  it('reads a string of digits as its number', () => {
    const schedule = CalendarEventSchedule.fromObject({ interval: '2', count: '03' });

    expect(schedule.interval).toBe(2);
    expect(schedule.count).toBe(3);
  });

  it.each([null, undefined, 0, 2, -1, 1.5, '', ' 3', '-1', '1.5', '1e3', 'three', true])(
    'keeps %o as given',
    (value) => {
      const schedule = CalendarEventSchedule.fromObject({ interval: value, count: value });

      expect(schedule.interval).toBe(value);
      expect(schedule.count).toBe(value);
    },
  );
});
