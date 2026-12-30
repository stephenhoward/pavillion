import { EventEmitter } from 'events';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import type { Transaction } from 'sequelize';

import { Calendar } from '@/common/model/calendar';
import { ActivityPubOutboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import { addToOutbox } from '@/server/activitypub/helper/outbox';
import DeleteActivity from '@/server/activitypub/model/action/delete';
import { ActivityPubActor } from '@/server/activitypub/model/base';

describe('addToOutbox', () => {
  const calendar = new Calendar('11111111-1111-4111-8111-111111111111', 'ourcal');
  let sandbox: sinon.SinonSandbox;
  let eventBus: EventEmitter;
  let emitted: sinon.SinonStub;
  let save: sinon.SinonStub;
  let activity: DeleteActivity;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    eventBus = new EventEmitter();
    emitted = sandbox.stub();
    eventBus.on('outboxMessageAdded', emitted);
    save = sandbox.stub(ActivityPubOutboxMessageEntity.prototype, 'save').resolves();
    activity = new DeleteActivity(ActivityPubActor.actorUrl(calendar), 'https://local.example/events/gone');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('without a transaction, saves the row, then emits, and returns the row id', async () => {
    const id = await addToOutbox(eventBus, calendar, activity);

    expect(save.calledOnce).toBe(true);
    expect(save.firstCall.args[0]?.transaction).toBeUndefined();
    expect(emitted.calledOnce).toBe(true);
    expect(emitted.firstCall.args[0].id).toBe(activity.id);
    expect(emitted.calledAfter(save)).toBe(true);
    expect(id).toBe(activity.id);
    expect(save.firstCall.thisValue.id, 'the id names the saved row').toBe(id);
  });

  it('with a transaction, saves the row in it, emits nothing, and returns the row id', async () => {
    const tx = {} as Transaction;

    const id = await addToOutbox(eventBus, calendar, activity, tx);

    expect(save.calledOnce).toBe(true);
    expect(save.firstCall.args[0].transaction).toBe(tx);
    expect(emitted.called).toBe(false);
    expect(id).toBe(activity.id);
    expect(save.firstCall.thisValue.id, 'the id names the saved row').toBe(id);
  });

  it('rejects and emits nothing when the save fails', async () => {
    const failure = new Error('insert failed');
    save.rejects(failure);

    await expect(addToOutbox(eventBus, calendar, activity)).rejects.toBe(failure);

    expect(emitted.called).toBe(false);
  });
});
