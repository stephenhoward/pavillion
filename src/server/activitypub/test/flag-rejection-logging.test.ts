/**
 * The two rejection logs that sit ahead of inbox processing name a Flag sender
 * by server only. Other activity types are logged with their full actor URI.
 *
 * The logger module is mocked wholesale because `createLogger` returns a new
 * pino child per call; there is no shared instance a spy could attach to.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { Request, Response } from 'express';
import httpSignature from 'http-signature';
import sinon from 'sinon';

const { logCalls } = vi.hoisted(() => ({ logCalls: [] as any[][] }));

vi.mock('@/server/common/helper/logger', () => {
  const record = (level: string) => (...args: unknown[]) => { logCalls.push([level, ...args]); };
  const stub: Record<string, unknown> = {
    trace: record('trace'),
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    fatal: record('fatal'),
    level: 'silent',
  };
  stub.child = () => stub;
  return { createLogger: () => stub, default: stub };
});

import { Calendar } from '@/common/model/calendar';
import { Cache } from '@/server/activitypub/helper/cache';
import { verifyHttpSignature } from '@/server/activitypub/helper/http_signature';
import ActivityPubService from '@/server/activitypub/service/server';
import { ActivityPubActivity } from '@/server/activitypub/model/base';
import CalendarInterface from '@/server/calendar/interface';
import AccountsInterface from '@/server/accounts/interface';

const SENDER = 'https://remote.example.com/users/reporter';
const KEY_OWNER = 'https://keys.example.net/users/signer';

const flag = (actor: unknown) => ({ type: 'Flag', actor });
const cases: [string, (actor: unknown) => Record<string, unknown>][] = [
  ['a Flag', flag],
  ['an Undo wrapping a Flag', (actor) => ({ type: 'Undo', actor, object: flag(actor) })],
  ['an Ignore wrapping a Flag', (actor) => ({ type: 'Ignore', actor, object: flag(actor) })],
];

describe('Flag sender in rejection logs', () => {
  const sandbox = sinon.createSandbox();

  beforeEach(() => {
    logCalls.length = 0;
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('actor mismatch at signature verification', () => {
    const post = async (body: Record<string, unknown>) => {
      sandbox.stub(httpSignature, 'parseRequest').returns({
        params: {
          keyId: `${KEY_OWNER}#main-key`,
          signature: 'signature',
          headers: ['(request-target)', 'host', 'date'],
        },
      } as any);
      sandbox.stub(httpSignature, 'verifySignature').returns(true);
      sandbox.stub(Cache.prototype, 'get').returns('public-key');

      const req = { headers: { date: new Date().toUTCString() }, body };
      const res = { status: sandbox.stub().returnsThis(), json: sandbox.stub().returnsThis() };
      const next = sandbox.spy();
      await verifyHttpSignature(req as unknown as Request, res as unknown as Response, next);

      expect(res.status.calledWith(403)).toBe(true);
      expect(next.called).toBe(false);
      return logCalls.find(([, , message]) => String(message).startsWith('Actor mismatch'))![1];
    };

    it.each(cases)('names only the servers for %s', async (_name, build) => {
      const context = await post(build(SENDER));

      expect(context).toEqual({
        requestActor: 'https://remote.example.com',
        actorUrl: 'https://keys.example.net',
      });
      const logged = JSON.stringify(logCalls);
      expect(logged).not.toContain('/users/');
    });

    it('does not throw on a Flag actor that is not a URL', async () => {
      const context = await post(flag('reporter'));

      expect(context.requestActor).toBe('unknown');
    });

    it('logs the full URIs for any other activity', async () => {
      const context = await post({ type: 'Follow', actor: SENDER });

      expect(context).toEqual({ requestActor: SENDER, actorUrl: KEY_OWNER });
    });
  });

  describe('activity id off the authenticated origin', () => {
    const deliver = async (body: Record<string, any>) => {
      const eventBus = new EventEmitter();
      const service = new ActivityPubService(eventBus, new CalendarInterface(eventBus), new AccountsInterface(eventBus));
      const calendar = Calendar.fromObject({ id: 'testid' });
      sandbox.stub(service.calendarService, 'getCalendar').resolves(calendar);

      const message = Object.assign(new ActivityPubActivity(body.actor), body, {
        id: 'https://elsewhere.example.org/activities/1',
      });
      await expect(
        service.addToInbox(calendar, message, { source: 'http_signature', origin: 'https://remote.example.com' }),
      ).rejects.toThrow();

      return logCalls.find(([, context]) => context?.rejectionType === 'activity_id_origin_mismatch')![1];
    };

    it.each(cases)('names only the server for %s', async (_name, build) => {
      const context = await deliver(build(SENDER));

      expect(context.actorUri).toBe('https://remote.example.com');
      expect(context.actorDomain).toBe('remote.example.com');
      expect(JSON.stringify(logCalls)).not.toContain('/users/');
    });

    it('does not throw on a Flag actor that is not a URL', async () => {
      const context = await deliver(flag('reporter'));

      expect(context.actorUri).toBe('unknown');
    });

    it('logs the full actor URI for any other activity', async () => {
      const context = await deliver({ type: 'Follow', actor: SENDER });

      expect(context.actorUri).toBe(SENDER);
    });
  });
});
