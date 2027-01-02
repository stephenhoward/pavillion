import { inspect } from 'node:util';
import { describe, it, expect, afterEach } from 'vitest';
import sinon from 'sinon';
import axios, { AxiosError } from 'axios';

import AuthenticationService, { ACCOUNT_CREATED_NOTICE, currentAccountId } from '@/client/service/authn';
import { SessionExpiredError } from '@/common/exceptions/authentication';
import { EmptyValueError } from '@/common/exceptions/base';
import { CURRENT_CALENDAR_STORAGE_KEY } from '@/client/service/current-calendar-storage';

class LocalStore implements Storage {

  declare store: { [key: string]: string };;

  get length(): number {
    return Object.keys(this.store).length;
  }

  key(index: number): string | null {
    const keys = Object.keys(this.store);
    return keys[index] || null;
  }

  constructor() {
    this.store = {};
  }

  getItem(key: string) {
    return this.store[key];
  }

  setItem(key: string,value: any) {
    this.store[key] = value.toString();
  }

  removeItem(key: string) {
    delete this.store[key];
  }

  clear() {
    this.store = {};
  }
}

const sandbox = sinon.createSandbox();
let fake_jwt = '1234.'+btoa('{ "exp": "1000"}');

// Track AuthenticationService instances created per test so we can eject
// their axios interceptors in afterEach. Without this, every test leaves
// request + response interceptors registered on the global axios, causing
// subtle cross-test interference as stacks accumulate.
const createdServices: AuthenticationService[] = [];

function makeAuth(): AuthenticationService {
  const svc = new AuthenticationService( new LocalStore() );
  createdServices.push(svc);
  return svc;
}

// Global setup for each test
afterEach(() => {
  sandbox.restore();
  for (const s of createdServices) {
    axios.interceptors.request.eject(s._requestInterceptorId);
    axios.interceptors.response.eject(s._responseInterceptorId);
  }
  createdServices.length = 0;
});

// async function test_basic_axios_roundtrip(stubbed_axios_method: sinon.SinonStub,auth_method: string,params: string[]) {

//     let authentication = makeAuth();
//     let sandbox = sinon.createSandbox();
//     stubbed_axios_method.returns(Promise.resolve({status: 200, statusText: "Ok"}));

//     await expect( () => authentication[auth_method]() ).rejects.toThrowError();
//     await expect( () => authentication[auth_method]('') ).rejects.toThrowError();
//     return await authentication[auth_method](...params);
// }

describe('Login', () => {
  it( 'login fail', async () => {

    let authentication = makeAuth();
    let stub1 = sandbox.stub(authentication,"_unset_token");
    let stub2 = sandbox.stub(authentication,"_set_token");
    const axios_post = sandbox.stub(axios, "post");
    axios_post.returns(Promise.reject({status: 400, data: {}}));

    try {
      await authentication.login('user','password');
    }
    catch {
      expect(stub1.called).toBe(true);
      expect(stub2.notCalled).toBe(true);
    };

  });

  it( 'login succeed', async () => {

    let authentication = makeAuth();

    let stub1 = sandbox.stub(authentication,"_unset_token");
    let stub2 = sandbox.stub(authentication,"_set_token");
    const axios_post = sandbox.stub(axios, "post");
    axios_post.returns(Promise.resolve({status: 200, data: {}}));

    await authentication.login('user','password');

    expect(stub1.called).toBe(false);
    expect(stub2.called).toBe(true);
  });
});
describe('Logout', () => {
  it( 'logout', () => {

    let authentication = makeAuth();
    let stub1 = sinon.stub(authentication,"_unset_token");

    authentication.logout();

    expect(stub1.called).toBe(true);
  });
  it ('is_logged_in', () => {
    let authentication = makeAuth();

    expect( authentication.isLoggedIn() ).toBe(false);
    let stub1 = sinon.stub(authentication,"_refresh_login");

    authentication._set_token(fake_jwt);

    expect( authentication.isLoggedIn() ).toBe(false);

    let good_jwt = '1234.'+btoa('{ "exp": "'+(Date.now()+500)+'"}');
    authentication._set_token(good_jwt);

    expect( authentication.isLoggedIn() ).toBe(true);
    expect(stub1.called).toBe(true);

  });
});

// test( 'reset_password', async () => {

//     let authentication = makeAuth();


//     await test_basic_axios_roundtrip(axios_post,'reset_password',['email']);
// });

describe('Token Setting', () => {
  it( '_set_token', () => {

    let authentication = makeAuth();
    let stub1 = sinon.stub(authentication,"_refresh_login");

    authentication._set_token(fake_jwt);

    let stored_jwt = authentication.jwt();

    expect( fake_jwt ).toEqual( stored_jwt );
    expect(stub1.calledOnce).toBe(true);;
  });

  it( '_unset_token', () => {

    let authentication = makeAuth();
    sandbox.stub(authentication,"_refresh_login");

    authentication._set_token(fake_jwt);
    authentication._refresh_timer = setTimeout( () => {}, 1000 );

    expect( authentication.localStore.getItem('jwt') ).toBeTruthy();
    expect( authentication.localStore.getItem('jw_token') ).toBeTruthy();
    expect( authentication._refresh_timer ).toBeTruthy();

    authentication._unset_token();

    expect( authentication.localStore.getItem('jwt') ).toBeFalsy();
    expect( authentication.localStore.getItem('jw_token') ).toBeFalsy();
    expect( authentication._refresh_timer ).toBeFalsy();

  });

  it('_unset_token keeps lastKnownEmail for the session-expired modal', () => {
    let authentication = makeAuth();
    authentication.lastKnownEmail = 'user@example.com';

    authentication._unset_token();

    expect(authentication.lastKnownEmail).toBe('user@example.com');
  });

  it('logout clears lastKnownEmail', () => {
    let authentication = makeAuth();
    authentication.lastKnownEmail = 'user@example.com';

    authentication.logout();

    expect(authentication.lastKnownEmail).toBeNull();
  });
});

describe('Invitation Management', () => {
  it('revoke_invitation calls DELETE on the invitation endpoint', async () => {
    let authentication = makeAuth();
    const axios_delete = sandbox.stub(axios, 'delete');
    axios_delete.resolves({ status: 200, data: { success: true } });

    const result = await authentication.revoke_invitation('inv-123');

    expect(axios_delete.calledOnce).toBe(true);
    expect(axios_delete.firstCall.args[0]).toBe('/api/v1/invitations/inv-123');
    expect(result).toEqual({ success: true });
  });

  it('revoke_invitation throws response status on error', async () => {
    let authentication = makeAuth();
    const axios_delete = sandbox.stub(axios, 'delete');
    const error = new axios.AxiosError('Not found', '404', undefined, undefined, {
      status: 404,
      data: { error: 'Not found' },
      statusText: 'Not Found',
      headers: {},
      config: {} as any,
    } as any);
    axios_delete.rejects(error);

    await expect(authentication.revoke_invitation('inv-123')).rejects.toThrow('Request failed with status 404');
  });
});

describe('accept_invitation', () => {
  it('stores the JWT, sets lastKnownEmail and returns signedIn: true on a 2xx with a JWT', async () => {
    const authentication = makeAuth();
    sandbox.stub(authentication, '_refresh_login');
    const axios_post = sandbox.stub(axios, 'post');
    axios_post.resolves({ status: 200, data: { jwt: fake_jwt } });

    const result = await authentication.accept_invitation('code-1', 'Password-1!', 'invitee@example.com');

    expect(result).toEqual({ signedIn: true });
    expect(authentication.localStore.getItem('jwt')).toBe(fake_jwt);
    expect(authentication.localStore.getItem('jw_token')).toBeTruthy();
    expect(authentication.lastKnownEmail).toBe('invitee@example.com');
    expect(axios_post.firstCall.args[0]).toBe('/api/v1/invitations/code-1');
    expect(axios_post.firstCall.args[1]).toEqual({ password: 'Password-1!' });
  });

  it('returns signedIn: false without throwing and leaves no token on a 2xx without a JWT', async () => {
    const authentication = makeAuth();
    sandbox.stub(authentication, '_refresh_login');
    sandbox.stub(axios, 'post').resolves({ status: 200, data: {} });

    const result = await authentication.accept_invitation('code-1', 'Password-1!', 'invitee@example.com');

    expect(result).toEqual({ signedIn: false });
    expect(authentication.localStore.getItem('jwt')).toBeFalsy();
    expect(authentication.localStore.getItem('jw_token')).toBeFalsy();
    expect(authentication.lastKnownEmail).toBeNull();
  });

  it('throws on a non-2xx response', async () => {
    const authentication = makeAuth();
    const error = new axios.AxiosError('Bad request', '400', undefined, undefined, {
      status: 400,
      data: { error: 'Failed to accept invitation', errorName: 'InvitationAcceptanceError' },
      statusText: 'Bad Request',
      headers: {},
      config: {} as any,
    } as any);
    sandbox.stub(axios, 'post').rejects(error);

    await expect(authentication.accept_invitation('code-1', 'Password-1!', 'invitee@example.com')).rejects.toBe(error);
    expect(authentication.localStore.getItem('jwt')).toBeFalsy();
    expect(authentication.lastKnownEmail).toBeNull();
  });

  it('exports the account-created notice value the accept and sign-in pages share', () => {
    expect(ACCOUNT_CREATED_NOTICE).toBe('account_created');
  });

  it('encodes the invitation code into a single path segment', async () => {
    const authentication = makeAuth();
    sandbox.stub(authentication, '_refresh_login');
    const axios_post = sandbox.stub(axios, 'post').resolves({ status: 200, data: { jwt: fake_jwt } });

    await authentication.accept_invitation('../auth/x?y', 'Password-1!', 'invitee@example.com');

    expect(axios_post.firstCall.args[0]).toBe('/api/v1/invitations/..%2Fauth%2Fx%3Fy');
  });
});

describe('check_password_reset_token', () => {
  it('returns valid with isNewAccount for a 200 answer with valid: true', async () => {
    const authentication = makeAuth();
    const axios_get = sandbox.stub(axios, 'get').resolves({ status: 200, data: { valid: true, isNewAccount: true } });

    const result = await authentication.check_password_reset_token('code-1');

    expect(result).toEqual({ valid: true, isNewAccount: true });
    expect(axios_get.firstCall.args[0]).toBe('/api/auth/v1/reset-password/code-1');
  });

  it('returns valid: false for a 200 answer without valid: true', async () => {
    const authentication = makeAuth();
    sandbox.stub(axios, 'get').resolves({
      status: 200,
      data: { error: 'invalid code', errorName: 'InvalidPasswordResetCodeError' },
    });

    await expect(authentication.check_password_reset_token('code-1')).resolves.toEqual({ valid: false });
  });

  it('throws the HTTP status on a non-2xx response', async () => {
    const authentication = makeAuth();
    const error = new axios.AxiosError('Server error', 'ERR_BAD_RESPONSE', undefined, undefined, {
      status: 500, data: {}, statusText: '', headers: {}, config: {} as any,
    });
    sandbox.stub(axios, 'get').rejects(error);

    await expect(authentication.check_password_reset_token('code-1')).rejects.toThrow('Request failed with status 500');
  });

  it.each([
    ['an axios error with no response', new axios.AxiosError('Network Error', 'ERR_NETWORK')],
    ['a non-axios error', new Error('boom')],
  ])('rejects with the original error for %s', async (_label, error) => {
    const authentication = makeAuth();
    sandbox.stub(axios, 'get').rejects(error);

    await expect(authentication.check_password_reset_token('code-1')).rejects.toBe(error);
  });
});

describe('use_password_reset_token', () => {
  it('posts the password to the reset URL and returns the response data', async () => {
    const authentication = makeAuth();
    const axios_post = sandbox.stub(axios, 'post').resolves({ status: 200, data: { ok: true } });

    const result = await authentication.use_password_reset_token('code-1', 'Password-1!');

    expect(result).toEqual({ ok: true });
    expect(axios_post.firstCall.args[0]).toBe('/api/auth/v1/reset-password/code-1');
    expect(axios_post.firstCall.args[1]).toEqual({ password: 'Password-1!' });
  });

  it('rejects with the original error when the request got no response', async () => {
    const authentication = makeAuth();
    const error = new axios.AxiosError('Network Error', 'ERR_NETWORK');
    sandbox.stub(axios, 'post').rejects(error);

    await expect(authentication.use_password_reset_token('code-1', 'Password-1!')).rejects.toBe(error);
  });

  it('rejects with the original error, errorName intact, on a rate limit', async () => {
    const authentication = makeAuth();
    const error = new axios.AxiosError('Too many requests', '429', undefined, undefined, {
      status: 429,
      data: { errorName: 'RateLimitError' },
      statusText: 'Too Many Requests',
      headers: {},
      config: {} as any,
    } as any);
    sandbox.stub(axios, 'post').rejects(error);

    await expect(authentication.use_password_reset_token('code-1', 'Password-1!')).rejects.toBe(error);
  });
});

describe('values placed in a request path', () => {
  const value = '../x/y?z#w';
  const encoded = '..%2Fx%2Fy%3Fz%23w';

  it.each<[string, 'get' | 'post', string, (auth: AuthenticationService) => Promise<unknown>]>([
    ['confirmApplication', 'post', '/api/v1/applications/confirm/', auth => auth.confirmApplication(value)],
    ['confirmEmailChange', 'post', '/api/auth/v1/email/confirm/', auth => auth.confirmEmailChange(value)],
    ['check_password_reset_token', 'get', '/api/auth/v1/reset-password/', auth => auth.check_password_reset_token(value)],
    ['use_password_reset_token', 'post', '/api/auth/v1/reset-password/', auth => auth.use_password_reset_token(value, 'Password-1!')],
  ])('%s encodes it into a single path segment', async (_method, verb, prefix, call) => {
    const authentication = makeAuth();
    const request = sandbox.stub(axios, verb).resolves({ status: 200, data: {} });

    await call(authentication);

    expect(request.firstCall.args[0]).toBe(prefix + encoded);
  });
});

describe('check_invite_token', () => {
  it('returns the response data unchanged, including the invited email', async () => {
    const authentication = makeAuth();
    const data = { valid: true, email: 'invitee@example.com' };
    sandbox.stub(axios, 'get').resolves({ status: 200, data });

    const result = await authentication.check_invite_token('code-1');

    expect(result).toEqual({ valid: true, email: 'invitee@example.com' });
  });

  it('encodes the invitation code into a single path segment', async () => {
    const authentication = makeAuth();
    const axios_get = sandbox.stub(axios, 'get').resolves({ status: 200, data: { valid: true, email: 'a@b.c' } });

    await authentication.check_invite_token('../auth/x?y');

    expect(axios_get.firstCall.args[0]).toBe('/api/v1/invitations/..%2Fauth%2Fx%3Fy');
  });

  it.each([
    [404, 'InvalidInviteCodeError'],
    [429, 'RateLimitError'],
  ])('rejects with the same axios error for a %i response', async (status, errorName) => {
    const authentication = makeAuth();
    const error = new axios.AxiosError('failed', 'ERR_BAD_REQUEST', undefined, undefined, {
      status, data: { errorName }, statusText: '', headers: {}, config: {} as any,
    });
    sandbox.stub(axios, 'get').rejects(error);

    await expect(authentication.check_invite_token('code-1')).rejects.toBe(error);
  });

  it('rejects with the original error when there is no response', async () => {
    const authentication = makeAuth();
    const error = new Error('Network Error');
    sandbox.stub(axios, 'get').rejects(error);

    await expect(authentication.check_invite_token('code-1')).rejects.toBe(error);
  });
});

describe('reset_password', () => {
  it('logs nothing when the request is rejected, and rejects with the same error', async () => {
    const email = 'someone@example.com';
    const error = new AxiosError(
      'Request failed with status code 400', 'ERR_BAD_REQUEST',
      { url: '/api/auth/v1/reset-password', data: JSON.stringify({ email }) } as any,
    );
    const authentication = makeAuth();
    sandbox.stub(axios, 'post').rejects(error);
    const spies = (Object.keys(console) as (keyof Console)[])
      .filter(name => typeof console[name] === 'function')
      .map(name => sandbox.stub(console, name as any));

    await expect(authentication.reset_password(email)).rejects.toBe(error);

    const logged = spies.flatMap(spy => spy.args.map(args => inspect(args, { depth: Infinity })));
    expect(logged.filter(line => line.includes(email))).toEqual([]);
    expect(spies.filter(spy => spy.called)).toEqual([]);
  });
});

describe('Token Refresh', () => {
  it ( '_refresh_login 0 timer', () => {

    let authentication = makeAuth();

    let stub1 = sandbox.stub(authentication,"_unset_token");

    authentication._refresh_login(0);

    expect( stub1.calledOnce ).toBe(true);
  });

  it ( '_refresh_login valid', async () => {

    let authentication = makeAuth();
    sandbox.useFakeTimers();
    // Seed a jwt so _refresh_login's jwt() guard passes and it actually
    // fetches + stores a fresh token — without this the success path is
    // never exercised and the assertion below passes trivially.
    authentication.localStore.setItem('jwt', fake_jwt);

    let stub1 = sandbox.stub(authentication,"_set_token");
    const axios_get = sandbox.stub(axios, "get");

    axios_get.returns(Promise.resolve({status: 200, statusText: "Ok", data: fake_jwt}));

    let promise = authentication._refresh_login( Date.now() + 500)
      .then( () => {
        expect( stub1.calledOnceWith(fake_jwt) ).toBe(true);
      });
    sandbox.clock.runAll();

    return promise;
  });

  it('_refresh_login failure flips sessionExpired', async () => {
    let authentication = makeAuth();
    sandbox.useFakeTimers();
    // Ensure _refresh_login's jwt() check returns something so it attempts the call
    authentication.localStore.setItem('jwt', fake_jwt);

    sandbox.stub(axios, 'get').rejects(new Error('network down'));

    let promise = authentication._refresh_login( Date.now() + 500 )
      .then(() => {
        expect(authentication.sessionExpired.value).toBe(true);
      });
    sandbox.clock.runAll();
    return promise;
  });

  it('_refresh_login failure leaves nothing unhandled and logs nothing', async () => {
    // Nothing awaits the timer-driven refresh, so a rejection would reach the
    // browser console, and the request's bearer token names the email.
    const authentication = makeAuth();
    sandbox.useFakeTimers();
    authentication.localStore.setItem('jwt', fake_jwt);
    sandbox.stub(axios, 'get').rejects(new AxiosError(
      'Request failed with status code 401', 'ERR_BAD_REQUEST',
      { url: '/api/auth/v1/token', headers: { Authorization: 'Bearer ' + fake_jwt } } as any,
    ));
    const spies = (Object.keys(console) as (keyof Console)[])
      .filter(name => typeof console[name] === 'function')
      .map(name => sandbox.stub(console, name as any));

    const promise = authentication._refresh_login( Date.now() + 500 );
    sandbox.clock.runAll();

    await expect(promise).resolves.toBeUndefined();
    expect(spies.filter(spy => spy.called)).toEqual([]);
  });

  it('_refresh_login failure keeps lastKnownEmail in memory only', async () => {
    let authentication = makeAuth();
    sandbox.useFakeTimers();
    authentication.localStore.setItem('jwt', fake_jwt);
    authentication.lastKnownEmail = 'user@example.com';
    const storeBefore = { ...(authentication.localStore as any).store };
    const setItem = sandbox.spy(authentication.localStore, 'setItem');

    sandbox.stub(axios, 'get').rejects(new Error('network down'));

    let promise = authentication._refresh_login( Date.now() + 500 )
      .then(() => {
        expect(authentication.sessionExpired.value).toBe(true);
        expect(authentication.lastKnownEmail).toBe('user@example.com');
        expect(setItem.called).toBe(false);
        const values = Object.values((authentication.localStore as any).store);
        expect(values.some((v) => String(v).includes('user@example.com'))).toBe(false);
        expect(Object.keys((authentication.localStore as any).store).length)
          .toBeLessThan(Object.keys(storeBefore).length);
      });
    sandbox.clock.runAll();
    return promise;
  });

});

describe('Session-Expired Interceptor', () => {
  // Capture the rejection handler each AuthenticationService registers, so we
  // can invoke it directly without relying on real axios network flow.
  function captureResponseErrorHandler(): {
    authentication: AuthenticationService;
    onError: (error: any) => any;
  } {
    const useSpy = sandbox.spy(axios.interceptors.response, 'use');
    const authentication = makeAuth();
    // The response interceptor is the one registered during this constructor.
    // The constructor only registers one response interceptor.
    const lastCall = useSpy.lastCall;
    const onError = lastCall.args[1] as (error: any) => any;
    return { authentication, onError };
  }

  it('401 on an authenticated endpoint queues the request and flips the flag', async () => {
    const { authentication, onError } = captureResponseErrorHandler();
    expect(authentication.sessionExpired.value).toBe(false);

    const error = {
      response: { status: 401 },
      config: { url: '/api/v1/events', method: 'get' },
    };

    // The returned promise is intentionally left pending until drain/abort.
    const pending = onError(error);
    expect(pending).toBeInstanceOf(Promise);
    expect(authentication._pendingRequests.length).toBe(1);
    expect(authentication.sessionExpired.value).toBe(true);

    // Settle the pending promise so vitest doesn't warn about unhandled state.
    authentication.abortPendingRequests();
    await expect(pending).rejects.toBeInstanceOf(SessionExpiredError);
  });

  it('401 on /api/auth/* passes through without touching the flag', async () => {
    const { authentication, onError } = captureResponseErrorHandler();

    const error = {
      response: { status: 401 },
      config: { url: '/api/auth/v1/login', method: 'post' },
    };

    await expect(onError(error)).rejects.toBe(error);
    expect(authentication._pendingRequests.length).toBe(0);
    expect(authentication.sessionExpired.value).toBe(false);
  });

  it('403 passes through without touching the flag', async () => {
    const { authentication, onError } = captureResponseErrorHandler();

    const error = {
      response: { status: 403 },
      config: { url: '/api/v1/events', method: 'get' },
    };

    await expect(onError(error)).rejects.toBe(error);
    expect(authentication._pendingRequests.length).toBe(0);
    expect(authentication.sessionExpired.value).toBe(false);
  });

  it('parallel 401s flip the flag once and enqueue many entries', () => {
    const { authentication, onError } = captureResponseErrorHandler();

    const pendings: Promise<any>[] = [];
    for (let i = 0; i < 5; i++) {
      pendings.push(
        onError({
          response: { status: 401 },
          config: { url: `/api/v1/resource/${i}`, method: 'get' },
        }),
      );
    }

    expect(authentication._pendingRequests.length).toBe(5);
    expect(authentication.sessionExpired.value).toBe(true);

    authentication.abortPendingRequests();
    return Promise.all(pendings.map((p) => p.catch((e) => e))).then((results) => {
      results.forEach((r) => expect(r).toBeInstanceOf(SessionExpiredError));
    });
  });

  it('drainPendingRequests replays queued requests and resolves originals', async () => {
    const { authentication, onError } = captureResponseErrorHandler();

    const request_stub = sandbox.stub(axios, 'request');
    request_stub.onFirstCall().resolves({ status: 200, data: 'first' });
    request_stub.onSecondCall().resolves({ status: 200, data: 'second' });

    const p1 = onError({
      response: { status: 401 },
      config: { url: '/api/v1/first', method: 'get' },
    });
    const p2 = onError({
      response: { status: 401 },
      config: { url: '/api/v1/second', method: 'post', data: { x: 1 } },
    });

    expect(authentication.sessionExpired.value).toBe(true);

    await authentication.drainPendingRequests();

    await expect(p1).resolves.toMatchObject({ status: 200, data: 'first' });
    await expect(p2).resolves.toMatchObject({ status: 200, data: 'second' });
    expect(request_stub.callCount).toBe(2);
    expect(request_stub.firstCall.args[0]).toMatchObject({ url: '/api/v1/first' });
    expect(request_stub.secondCall.args[0]).toMatchObject({ url: '/api/v1/second' });
    expect(authentication.sessionExpired.value).toBe(false);
    expect(authentication._pendingRequests.length).toBe(0);
  });

  it('drainPendingRequests rejects originals when a replay fails', async () => {
    const { authentication, onError } = captureResponseErrorHandler();

    const request_stub = sandbox.stub(axios, 'request');
    const retryError = { response: { status: 500 }, message: 'server exploded' };
    request_stub.rejects(retryError);

    const p1 = onError({
      response: { status: 401 },
      config: { url: '/api/v1/drain-fail', method: 'get' },
    });

    expect(authentication.sessionExpired.value).toBe(true);

    await authentication.drainPendingRequests();

    await expect(p1).rejects.toBe(retryError);
    expect(authentication.sessionExpired.value).toBe(false);
    expect(authentication._pendingRequests.length).toBe(0);
  });

  it('abortPendingRequests rejects queued requests with SessionExpiredError', async () => {
    const { authentication, onError } = captureResponseErrorHandler();

    const p1 = onError({
      response: { status: 401 },
      config: { url: '/api/v1/a', method: 'get' },
    });
    const p2 = onError({
      response: { status: 401 },
      config: { url: '/api/v1/b', method: 'get' },
    });

    authentication.abortPendingRequests();

    await expect(p1).rejects.toBeInstanceOf(SessionExpiredError);
    await expect(p2).rejects.toBeInstanceOf(SessionExpiredError);
    expect(authentication.sessionExpired.value).toBe(false);
    expect(authentication._pendingRequests.length).toBe(0);
  });
});

describe('lastKnownEmail', () => {
  it('is populated by a successful login', async () => {
    let authentication = makeAuth();
    sandbox.stub(authentication, '_set_token');
    sandbox.stub(axios, 'post').resolves({ status: 200, data: {} });

    expect(authentication.lastKnownEmail).toBeNull();
    await authentication.login('person@example.com', 'pw');
    expect(authentication.lastKnownEmail).toBe('person@example.com');
  });

  it('is not populated by a failed login', async () => {
    let authentication = makeAuth();
    sandbox.stub(authentication, '_unset_token');
    sandbox.stub(axios, 'post').rejects({ status: 400, data: {} });

    await authentication.login('person@example.com', 'pw');
    expect(authentication.lastKnownEmail).toBeNull();
  });
});

describe('changeEmail (initiate)', () => {
  it('posts to /email and returns true on a 200, without refreshing the session', async () => {
    let authentication = makeAuth();
    const refresh = sandbox.stub(authentication, '_refresh_login');
    const axios_post = sandbox.stub(axios, 'post');
    axios_post.resolves({ status: 200, data: { success: true } });

    const result = await authentication.changeEmail('new@example.com', 'pw');

    expect(result).toBe(true);
    expect(axios_post.calledOnceWith('/api/auth/v1/email', { email: 'new@example.com', password: 'pw' })).toBe(true);
    // The address is not changed yet — no session refresh should occur.
    expect(refresh.called).toBe(false);
  });

  it('returns false when the initiate request fails', async () => {
    let authentication = makeAuth();
    sandbox.stub(authentication, '_refresh_login');
    sandbox.stub(axios, 'post').rejects({ response: { status: 401 } });

    const result = await authentication.changeEmail('new@example.com', 'pw');

    expect(result).toBe(false);
  });
});

describe('confirmEmailChange', () => {
  it('posts the token as a path param and returns valid:true on success', async () => {
    let authentication = makeAuth();
    const token = 'a'.repeat(32);
    const axios_post = sandbox.stub(axios, 'post');
    axios_post.resolves({ status: 200, data: { success: true } });

    const result = await authentication.confirmEmailChange(token);

    expect(result).toEqual({ valid: true });
    expect(axios_post.calledOnceWith('/api/auth/v1/email/confirm/' + token)).toBe(true);
  });

  it('returns valid:false when the backend collapses to {valid:false}', async () => {
    let authentication = makeAuth();
    sandbox.stub(axios, 'post').resolves({ status: 200, data: { valid: false } });

    const result = await authentication.confirmEmailChange('b'.repeat(32));

    expect(result).toEqual({ valid: false });
  });

  it('throws when given an empty token', async () => {
    let authentication = makeAuth();

    await expect(() => authentication.confirmEmailChange('')).rejects.toBeInstanceOf(EmptyValueError);
  });

  it('throws the HTTP status on a non-2xx response', async () => {
    let authentication = makeAuth();
    const error = new axios.AxiosError('Too Many Requests', '429', undefined, undefined, {
      status: 429,
      data: {},
      statusText: 'Too Many Requests',
      headers: {},
      config: {} as any,
    } as any);
    sandbox.stub(axios, 'post').rejects(error);

    await expect(authentication.confirmEmailChange('c'.repeat(32))).rejects.toMatchObject({
      message: 'Request failed with status 429',
      status: 429,
    });
  });

  it('rejects with the original error when there is no response', async () => {
    let authentication = makeAuth();
    const error = new AxiosError('Network Error', 'ERR_NETWORK');
    sandbox.stub(axios, 'post').rejects(error);

    await expect(authentication.confirmEmailChange('d'.repeat(32))).rejects.toBe(error);
  });
});

describe('confirmApplication', () => {
  it('posts the token as a path param and returns true on success', async () => {
    let authentication = makeAuth();
    const token = 'a'.repeat(32);
    const axios_post = sandbox.stub(axios, 'post');
    axios_post.resolves({ status: 200, data: { success: true } });

    const result = await authentication.confirmApplication(token);

    expect(result).toBe(true);
    expect(axios_post.calledOnceWith('/api/v1/applications/confirm/' + token)).toBe(true);
  });

  it('returns false when the backend collapses to {valid:false}', async () => {
    let authentication = makeAuth();
    sandbox.stub(axios, 'post').resolves({ status: 200, data: { valid: false } });

    const result = await authentication.confirmApplication('b'.repeat(32));

    expect(result).toBe(false);
  });

  it('propagates request failures to the caller', async () => {
    let authentication = makeAuth();
    sandbox.stub(axios, 'post').rejects(new Error('Network down'));

    await expect(authentication.confirmApplication('c'.repeat(32))).rejects.toThrow('Network down');
  });

  it('rejects with the original error when there is no response', async () => {
    let authentication = makeAuth();
    const error = new AxiosError('Network Error', 'ERR_NETWORK');
    sandbox.stub(axios, 'post').rejects(error);

    await expect(authentication.confirmApplication('d'.repeat(32))).rejects.toBe(error);
  });

  it('rejects with an error carrying the status of a non-2xx answer', async () => {
    let authentication = makeAuth();
    const error = new AxiosError('failed', 'ERR_BAD_REQUEST', undefined, undefined, {
      status: 429, data: {}, statusText: '', headers: {}, config: {} as any,
    });
    sandbox.stub(axios, 'post').rejects(error);

    await expect(authentication.confirmApplication('e'.repeat(32))).rejects.toMatchObject({ status: 429 });
  });
});

describe('refreshToken', () => {
  it('returns false without hitting the network when no session is present', async () => {
    let authentication = makeAuth();
    const axios_get = sandbox.stub(axios, 'get');

    const result = await authentication.refreshToken();

    expect(result).toBe(false);
    expect(axios_get.called).toBe(false);
  });

  it('fetches a fresh token and stores it when a session is present', async () => {
    let authentication = makeAuth();
    authentication.localStore.setItem('jwt', fake_jwt);
    const set_token = sandbox.stub(authentication, '_set_token');
    const axios_get = sandbox.stub(axios, 'get');
    axios_get.resolves({ status: 200, data: fake_jwt });

    const result = await authentication.refreshToken();

    expect(result).toBe(true);
    expect(axios_get.calledOnceWith('/api/auth/v1/token')).toBe(true);
    expect(set_token.calledOnceWith(fake_jwt)).toBe(true);
  });

  it('returns false (non-fatal) when the refresh request fails', async () => {
    let authentication = makeAuth();
    authentication.localStore.setItem('jwt', fake_jwt);
    sandbox.stub(authentication, '_set_token');
    sandbox.stub(axios, 'get').rejects({ response: { status: 401 } });

    const result = await authentication.refreshToken();

    expect(result).toBe(false);
  });
});

describe('current calendar entry', () => {
  function makeAuthWithCurrentCalendar(): { authentication: AuthenticationService; store: LocalStore } {
    const store = new LocalStore();
    store.setItem(CURRENT_CALENDAR_STORAGE_KEY, 'cal-1');
    const authentication = new AuthenticationService(store);
    createdServices.push(authentication);
    return { authentication, store };
  }

  it('is removed on logout', () => {
    const { authentication, store } = makeAuthWithCurrentCalendar();

    authentication.logout();

    expect(store.getItem(CURRENT_CALENDAR_STORAGE_KEY)).toBeUndefined();
  });

  it('is removed when the token is dropped on expiry', async () => {
    const { authentication, store } = makeAuthWithCurrentCalendar();

    await authentication._refresh_login(Math.floor(Date.now() / 1000) - 1);

    expect(store.getItem(CURRENT_CALENDAR_STORAGE_KEY)).toBeUndefined();
  });
});

describe('currentAccountId', () => {
  const claims = (overrides: Record<string, unknown>) => JSON.stringify({
    id: 'account-1', email: 'a@example.com', isAdmin: false, exp: Math.floor(Date.now() / 1000) + 60, ...overrides,
  });

  it('returns the id claim of an unexpired token', () => {
    const store = new LocalStore();
    store.setItem('jw_token', claims({}));
    expect(currentAccountId(store)).toBe('account-1');
  });

  it('returns null for an expired token, no token, or unreadable claims', () => {
    const expired = new LocalStore();
    expired.setItem('jw_token', claims({ exp: Math.floor(Date.now() / 1000) - 1 }));
    const garbled = new LocalStore();
    garbled.setItem('jw_token', '{not json');

    expect(currentAccountId(expired)).toBeNull();
    expect(currentAccountId(new LocalStore())).toBeNull();
    expect(currentAccountId(garbled)).toBeNull();
  });

  it('returns null for an unexpired token whose id is missing or not a string', () => {
    const missing = new LocalStore();
    missing.setItem('jw_token', JSON.stringify({ email: 'a@example.com', isAdmin: false, exp: Math.floor(Date.now() / 1000) + 60 }));
    const numeric = new LocalStore();
    numeric.setItem('jw_token', claims({ id: 42 }));

    expect(currentAccountId(missing)).toBeNull();
    expect(currentAccountId(numeric)).toBeNull();
  });
});

describe('lastKnownAccountId', () => {
  const claims = (id: string, exp = Math.floor(Date.now() / 1000) - 60) =>
    JSON.stringify({ id, email: `${id}@example.com`, isAdmin: false, exp });

  it('returns the stored claim id for an expired token', () => {
    const authentication = makeAuth();
    authentication.localStore.setItem('jw_token', claims('account-a'));

    expect(authentication.lastKnownAccountId()).toBe('account-a');
  });

  it('still returns it after _unset_token, and a second _unset_token with empty storage keeps it', () => {
    const authentication = makeAuth();
    authentication.localStore.setItem('jw_token', claims('account-a'));

    authentication._unset_token();
    expect(authentication.lastKnownAccountId()).toBe('account-a');

    authentication._unset_token();
    expect(authentication.lastKnownAccountId()).toBe('account-a');
  });

  it('is cleared by logout', () => {
    const authentication = makeAuth();
    authentication.localStore.setItem('jw_token', claims('account-a'));

    authentication.logout();

    expect(authentication.lastKnownAccountId()).toBeNull();
  });

  it('follows the next stored token and does not resurrect the old id', () => {
    const authentication = makeAuth();
    sandbox.stub(authentication, '_refresh_login').resolves();
    authentication.localStore.setItem('jw_token', claims('account-a'));
    authentication._unset_token();

    const payload = btoa(claims('account-b', Math.floor(Date.now() / 1000) + 3600));
    authentication._set_token(`h.${payload}.s`);
    expect(authentication.lastKnownAccountId()).toBe('account-b');

    authentication.localStore.removeItem('jw_token');
    expect(authentication.lastKnownAccountId()).toBeNull();
  });

  it('survives a failed silent refresh that expires the session', async () => {
    const authentication = makeAuth();
    sandbox.useFakeTimers();
    authentication.localStore.setItem('jwt', fake_jwt);
    authentication.localStore.setItem('jw_token', claims('account-a'));
    sandbox.stub(authentication, '_fetch_and_store_token').rejects(new Error('network down'));

    const promise = authentication._refresh_login(Date.now() + 500).then(() => {
      expect(authentication.sessionExpired.value).toBe(true);
      expect(authentication.lastKnownAccountId()).toBe('account-a');
    });
    sandbox.clock.runAll();
    return promise;
  });

  it('is never written to browser storage by _unset_token', () => {
    const authentication = makeAuth();
    authentication.localStore.setItem('jw_token', claims('account-a'));

    authentication._unset_token();

    expect(Object.values((authentication.localStore as any).store)).toEqual([]);
  });

  it('returns the fallback and does not throw for malformed jw_token', () => {
    const authentication = makeAuth();
    authentication.localStore.setItem('jw_token', claims('account-a'));
    authentication._unset_token();
    authentication.localStore.setItem('jw_token', '{not json');

    expect(() => authentication.lastKnownAccountId()).not.toThrow();
    expect(authentication.lastKnownAccountId()).toBe('account-a');
  });
});
