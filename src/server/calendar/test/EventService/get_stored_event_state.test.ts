import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';

import { EventEntity } from '@/server/calendar/entity/event';
import EventService from '@/server/calendar/service/events';

/**
 * Coverage for EventService.getStoredEventState — a primary-key read of status and audience that
 * loads no content, schedules, media or series.
 */
describe('EventService.getStoredEventState', () => {
  const EVENT_ID = '11111111-1111-4111-8111-111111111111';

  let service: EventService;
  let sandbox: sinon.SinonSandbox;
  let findByPk: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new EventService(new EventEmitter());
    findByPk = sandbox.stub(EventEntity, 'findByPk');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it.each([
    { status: 'scheduled', audience: 'open' },
    { status: 'cancelled', audience: 'not_open' },
  ])('returns $status and $audience as stored, reading only the id and those columns', async (stored) => {
    findByPk.resolves(EventEntity.build({ id: EVENT_ID, ...stored }));

    expect(await service.getStoredEventState(EVENT_ID)).toEqual(stored);
    expect(findByPk.firstCall.args).toEqual([EVENT_ID, { attributes: ['id', 'status', 'audience'] }]);
  });

  it('is null for an event that does not exist', async () => {
    findByPk.resolves(null);

    expect(await service.getStoredEventState(EVENT_ID)).toBeNull();
  });
});
