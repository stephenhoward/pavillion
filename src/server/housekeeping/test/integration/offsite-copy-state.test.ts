import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';

import db from '@/server/common/entity/db';
import { OffsiteCopyStateEntity } from '@/server/housekeeping/entity/offsite-copy-state';
import OffsiteCopyStateService from '@/server/housekeeping/service/offsite-copy-state';

/**
 * Round-trip tests for the off-host copy state row against a real database:
 * which columns each write leaves alone is decided by the upsert's SQL.
 */
describe('Off-host copy state', () => {
  const STARTUP = new Date('2026-11-10T01:00:00Z');
  const COPIED_AT = new Date('2026-11-10T02:00:00Z');
  const LATER = new Date('2026-11-11T01:00:00Z');

  const sandbox = sinon.createSandbox();
  let clock: sinon.SinonFakeTimers;
  let service: OffsiteCopyStateService;

  beforeAll(async () => {
    await db.sync({ force: true });
  });

  beforeEach(async () => {
    await OffsiteCopyStateEntity.destroy({ where: {}, truncate: true });
    // Only Date is faked, so the database driver's own timers keep running.
    clock = sandbox.useFakeTimers({ now: STARTUP, toFake: ['Date'] });
    service = new OffsiteCopyStateService();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('returns null when nothing has been recorded', async () => {
    expect(await service.getState()).toBeNull();
  });

  it('has no last success when copies are configured but none has run', async () => {
    await service.recordConfigured(true);

    expect(await service.getState()).toEqual({ enabled: true, lastSuccessAt: null, writtenAt: STARTUP });
  });

  it('records a success on the configured row and refreshes writtenAt', async () => {
    await service.recordConfigured(true);
    clock.setSystemTime(LATER);
    await service.recordSuccess(COPIED_AT);

    expect(await service.getState()).toEqual({ enabled: true, lastSuccessAt: COPIED_AT, writtenAt: LATER });
    expect(await OffsiteCopyStateEntity.count()).toBe(1);
  });

  it('keeps the last success when copies are turned off and on again', async () => {
    await service.recordConfigured(true);
    await service.recordSuccess(COPIED_AT);

    clock.setSystemTime(LATER);
    await service.recordConfigured(false);
    expect(await service.getState()).toEqual({ enabled: false, lastSuccessAt: COPIED_AT, writtenAt: LATER });

    await service.recordConfigured(true);
    expect(await service.getState()).toEqual({ enabled: true, lastSuccessAt: COPIED_AT, writtenAt: LATER });
  });

  it('leaves enabled alone when a success lands on a row marked off', async () => {
    await service.recordConfigured(false);
    clock.setSystemTime(LATER);
    await service.recordSuccess(COPIED_AT);

    expect(await service.getState()).toEqual({ enabled: false, lastSuccessAt: COPIED_AT, writtenAt: LATER });
  });

  it('creates an enabled row when a success is the first thing recorded', async () => {
    await service.recordSuccess(COPIED_AT);

    expect(await service.getState()).toEqual({ enabled: true, lastSuccessAt: COPIED_AT, writtenAt: STARTUP });
  });
});
