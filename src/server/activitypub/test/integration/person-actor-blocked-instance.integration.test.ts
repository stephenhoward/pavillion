/**
 * Integration test for the instance block on the synchronous Person-actor path.
 *
 * A Create, Update or Delete from a Person actor is processed inside the inbox
 * request, outside `processInboxMessage`, and runs the instance block check
 * itself.
 *
 * Drives real requests through the real interface wiring. Scaffolding follows
 * `flag-inbox-http.integration.test.ts`; `SKIP_SIGNATURES=true` also skips the
 * check binding `actor` to the keyId, which is what lets one case sign from a
 * blocked host while naming an actor on a clean one.
 *
 * Every case uses its own actor, object and activity ids and scopes its
 * assertions by them, because the server keeps a per-actor editor cache.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import sinon from 'sinon';
import { EventEmitter } from 'events';
import request from 'supertest';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';

import { Calendar } from '@/common/model/calendar';
import CalendarInterface from '@/server/calendar/interface';
import AccountsInterface from '@/server/accounts/interface';
import ConfigurationInterface from '@/server/configuration/interface';
import SetupInterface from '@/server/setup/interface';
import AccountService from '@/server/accounts/service/account';
import { TestEnvironment } from '@/server/common/test/lib/test_environment';
import { ActivityPubInboxMessageEntity } from '@/server/activitypub/entity/activitypub';
import { EventObjectEntity } from '@/server/activitypub/entity/event_object';
import { BlockedInstanceEntity } from '@/server/moderation/entity/blocked_instance';

const BLOCKED_HOST = 'defederated.example.com';
const CLEAN_HOST = 'editor.example.com';

describe('Person-actor activity from a blocked instance over HTTP (integration)', () => {
  let env: TestEnvironment;
  let testCalendar: Calendar;
  let originalSkipSignatures: string | undefined;
  const sandbox = sinon.createSandbox();

  beforeAll(async () => {
    env = new TestEnvironment();
    await env.init();

    const eventBus = new EventEmitter();
    const configurationInterface = new ConfigurationInterface();
    const setupInterface = new SetupInterface();
    const accountsInterface = new AccountsInterface(eventBus, configurationInterface, setupInterface);
    const calendarInterface = new CalendarInterface(eventBus, accountsInterface, configurationInterface);
    const accountService = new AccountService(eventBus, configurationInterface, setupInterface);

    const { account } = await accountService._setupAccount('person-block-owner@pavillion.dev', 'testpassword');
    testCalendar = await calendarInterface.createCalendar(account, 'personblockcalendar');

    await BlockedInstanceEntity.create({
      id: uuidv4(),
      domain: BLOCKED_HOST,
      reason: 'Test defederation',
      blocked_at: new Date(),
      blocked_by: account.id,
    });
  });

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(() => {
    originalSkipSignatures = process.env.SKIP_SIGNATURES;
    process.env.SKIP_SIGNATURES = 'true';
    // Every sender holds an editor grant, so only the block can refuse it.
    sandbox.stub(CalendarInterface.prototype, 'isEditorOfCalendar').resolves(true);
  });

  afterEach(() => {
    sandbox.restore();
    if (originalSkipSignatures === undefined) {
      delete process.env.SKIP_SIGNATURES;
    }
    else {
      process.env.SKIP_SIGNATURES = originalSkipSignatures;
    }
  });

  /** Posts a Person-actor Create whose actor and signing key may differ in host. */
  const postCreate = async (hosts: { actor: string; keyId: string }) => {
    const unique = uuidv4();
    const actorUri = `https://${hosts.actor}/users/${unique}`;
    const objectId = `https://${hosts.actor}/events/${unique}`;
    const activityId = `${objectId}/create`;
    const activity = {
      '@context': 'https://www.w3.org/ns/activitystreams',
      type: 'Create',
      id: activityId,
      actor: actorUri,
      object: {
        type: 'Event',
        id: objectId,
        name: 'Remote Event',
        attributedTo: actorUri,
        eventParams: { content: { en: { name: 'Remote Event' } } },
      },
    };

    const response = await request(env.app)
      .post(`/calendars/${testCalendar.urlName}/inbox`)
      .set('Content-Type', 'application/activity+json')
      .set('Date', new Date().toUTCString())
      .set('Host', 'localhost')
      .set('Signature',
        `keyId="https://${hosts.keyId}/users/${unique}#main-key",algorithm="rsa-sha256",` +
        'headers="(request-target) host date content-type digest",signature="fakeSignature"')
      .set('Digest', `SHA-256=${crypto.createHash('sha256').update(JSON.stringify(activity)).digest('base64')}`)
      .send(activity);

    return { response, objectId, activityId };
  };

  it('refuses a Create whose actor and signing key are on a blocked host, and writes nothing', async () => {
    const { response, objectId, activityId } = await postCreate({ actor: BLOCKED_HOST, keyId: BLOCKED_HOST });

    expect(response.status).toBe(403);
    expect(response.text).toBe('Forbidden: Not an authorized editor');
    expect(await EventObjectEntity.findOne({ where: { ap_id: objectId } })).toBeNull();
    expect(await ActivityPubInboxMessageEntity.findOne({ where: { id: activityId } })).toBeNull();
  });

  it('refuses a Create signed from a blocked host although its actor is on a clean host', async () => {
    const { response, objectId } = await postCreate({ actor: CLEAN_HOST, keyId: BLOCKED_HOST });

    expect(response.status).toBe(403);
    expect(await EventObjectEntity.findOne({ where: { ap_id: objectId } })).toBeNull();
  });

  it('accepts the same Create from a clean host and stores the event', async () => {
    const { response, objectId } = await postCreate({ actor: CLEAN_HOST, keyId: CLEAN_HOST });

    expect(response.status).toBe(200);
    expect(await EventObjectEntity.findOne({ where: { ap_id: objectId } })).not.toBeNull();
  });
});
