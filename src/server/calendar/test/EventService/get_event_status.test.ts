import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';

import { EventEntity } from '@/server/calendar/entity/event';
import EventService from '@/server/calendar/service/events';

/**
 * Coverage for EventService.getEventStatus — a primary-key status read that
 * loads no content, schedules, media or series.
 */
describe('EventService.getEventStatus', () => {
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

  it.each(['scheduled', 'cancelled'])('returns %s as stored, reading only the id and status', async (status) => {
    findByPk.resolves(EventEntity.build({ id: EVENT_ID, status }));

    expect(await service.getEventStatus(EVENT_ID)).toBe(status);
    expect(findByPk.firstCall.args).toEqual([EVENT_ID, { attributes: ['id', 'status'] }]);
  });

  it('is null for an event that does not exist', async () => {
    findByPk.resolves(null);

    expect(await service.getEventStatus(EVENT_ID)).toBeNull();
  });
});
