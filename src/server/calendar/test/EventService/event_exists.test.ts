import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';

import { EventEntity } from '@/server/calendar/entity/event';
import EventService from '@/server/calendar/service/events';

/**
 * Coverage for EventService.eventExists — a primary-key existence read that
 * loads no content, schedules, media or series.
 */
describe('EventService.eventExists', () => {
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

  it('is true for an event that exists, reading only its id', async () => {
    findByPk.resolves(EventEntity.build({ id: EVENT_ID }));

    expect(await service.eventExists(EVENT_ID)).toBe(true);
    expect(findByPk.firstCall.args).toEqual([EVENT_ID, { attributes: ['id'] }]);
  });

  it('is false for an event that does not exist', async () => {
    findByPk.resolves(null);

    expect(await service.eventExists(EVENT_ID)).toBe(false);
  });
});
