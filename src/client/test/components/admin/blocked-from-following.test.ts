import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushPromises, mount, VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import axios from 'axios';
import sinon from 'sinon';
import BlockedFromFollowing from '@/client/components/admin/blocked-from-following.vue';

vi.mock('i18next-vue', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, any>) => (params ? `${key}:${JSON.stringify(params)}` : key),
  }),
}));

const BLOCKS_URL = '/api/v1/admin/moderation/follow-blocks';

const wireBlock = (id: string, actorUri = `https://remote.example/calendars/${id}`) => ({
  id,
  actorUri,
  actorIdentifier: `${id}@remote.example`,
  calendarId: null,
  createdAt: '2026-12-01T12:00:00.000Z',
});

const wirePage = (blocks: ReturnType<typeof wireBlock>[], currentPage = 1, totalPages = 1) => ({
  data: {
    blockedActors: blocks,
    pagination: { currentPage, totalPages, totalCount: blocks.length, limit: 100 },
  },
});

const apiError = (errorName: string, status: number) => ({
  isAxiosError: true,
  response: { status, data: { errorName } },
});

describe('BlockedFromFollowing', () => {
  let sandbox: sinon.SinonSandbox;
  let wrapper: VueWrapper;
  let listStub: sinon.SinonStub;
  let lookupStub: sinon.SinonStub;
  let postStub: sinon.SinonStub;
  let deleteStub: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(console, 'error');
    const getStub = sandbox.stub(axios, 'get');
    listStub = getStub.withArgs(sinon.match(BLOCKS_URL));
    lookupStub = getStub.withArgs(sinon.match('/api/v1/social/lookup'));
    listStub.resolves(wirePage([]));
    postStub = sandbox.stub(axios, 'post');
    deleteStub = sandbox.stub(axios, 'delete').resolves({ data: '' });

    // happy-dom does not implement native <dialog> showModal()/close().
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) {
      this.open = true;
    });
    vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function (this: HTMLDialogElement) {
      this.open = false;
    });
  });

  afterEach(() => {
    wrapper.unmount();
    sandbox.restore();
    vi.restoreAllMocks();
  });

  async function mountSection(...blocks: ReturnType<typeof wireBlock>[]) {
    if (blocks.length) {
      listStub.resolves(wirePage(blocks));
    }
    const pinia = createPinia();
    setActivePinia(pinia);
    wrapper = mount(BlockedFromFollowing, { attachTo: document.body, global: { plugins: [pinia] } });
    await flushPromises();
  }

  async function submit(actor: string) {
    await wrapper.find('#blocked-actor-input').setValue(actor);
    await wrapper.find('form').trigger('submit');
    await flushPromises();
  }

  const rows = () => wrapper.findAll('.blocked-actor');
  const unblockButton = (index: number) => rows()[index].find('button');
  const inputError = () => wrapper.find('#blocked-actor-error');
  const inputValue = () => (wrapper.find('#blocked-actor-input').element as HTMLInputElement).value;

  /** Waits for an opened dialog to take focus, which it does on a timer. */
  const dialogFocus = () => new Promise((resolve) => setTimeout(resolve, 0));

  async function openUnblock(index: number) {
    (unblockButton(index).element as HTMLElement).focus();
    await unblockButton(index).trigger('click');
    await dialogFocus();
  }

  describe('list', () => {
    it('shows every page, each with its full actor URI', async () => {
      const uri = 'https://remote.example:8443/calendars/a';
      listStub.onFirstCall().resolves(wirePage([wireBlock('a', uri)], 1, 2));
      listStub.onSecondCall().resolves(wirePage([wireBlock('b')], 2, 2));
      await mountSection();

      expect(listStub.args).toEqual([[`${BLOCKS_URL}?pageSize=100`], [`${BLOCKS_URL}?pageSize=100&page=2`]]);
      expect(rows()).toHaveLength(2);
      expect(wrapper.find('.blocked-actor-list').attributes('role')).toBe('list');
      expect(rows()[0].text()).toContain('a@remote.example');
      expect(rows()[0].text()).toContain(uri);
      expect(unblockButton(0).attributes('aria-label')).toBe(`aria_unblock:{"actor":"${uri}"}`);
    });

    it('says so when nothing is blocked', async () => {
      await mountSection();

      expect(wrapper.find('.blocked-actor-empty').text()).toBe('empty');
    });

    it('hides the form and the list until the load ends', async () => {
      let finishLoad!: (response: ReturnType<typeof wirePage>) => void;
      listStub.returns(new Promise((resolve) => {
        finishLoad = resolve;
      }));
      await mountSection();

      expect(wrapper.find('.loading-message').exists()).toBe(true);
      expect(wrapper.find('form').exists()).toBe(false);
      expect(wrapper.find('.blocked-actor-empty').exists()).toBe(false);

      finishLoad(wirePage([wireBlock('a')]));
      await flushPromises();

      expect(wrapper.find('.loading-message').exists()).toBe(false);
      expect(wrapper.find('form').exists()).toBe(true);
      expect(rows()).toHaveLength(1);
    });

    it('announces a failed load in a region mounted before it, and still offers the form', async () => {
      let failLoad!: (error: Error) => void;
      listStub.returns(new Promise((_resolve, reject) => {
        failLoad = reject;
      }));
      await mountSection();
      const region = wrapper.find('[role="alert"]').element;
      expect(region.textContent).toBe('');

      failLoad(new Error('Network Error'));
      await flushPromises();

      expect(region.isConnected).toBe(true);
      expect(region.textContent).toBe('error_load');
      expect(wrapper.find('.blocked-actor-empty').exists()).toBe(false);
      expect(wrapper.find('form').exists()).toBe(true);
    });
  });

  describe('blocking', () => {
    it('blocks a typed actor URI without a lookup and lists it first', async () => {
      const uri = 'https://remote.example/calendars/new';
      postStub.resolves({ data: wireBlock('new') });
      await mountSection(wireBlock('old'));

      await submit(`  ${uri} `);

      expect(lookupStub.called).toBe(false);
      expect(postStub.args).toEqual([[BLOCKS_URL, { actor: uri }]]);
      expect(rows()).toHaveLength(2);
      expect(rows()[0].text()).toContain(uri);
      expect(wrapper.find('[role="status"]').text()).toBe(`block_success:{"actor":"${uri}"}`);
      expect(inputValue()).toBe('');
    });

    it('does not list an actor that is already blocked twice', async () => {
      postStub.resolves({ data: wireBlock('a') });
      await mountSection(wireBlock('a'));

      await submit('https://remote.example/calendars/a');

      expect(rows()).toHaveLength(1);
    });

    it('blocks the URI a handle resolves to, without asking when the host is the same', async () => {
      const uri = 'https://remote.example/calendars/a';
      lookupStub.resolves({ data: { actorUrl: uri } });
      postStub.resolves({ data: wireBlock('a') });
      await mountSection();

      await submit('a@Remote.example');

      expect(lookupStub.args).toEqual([['/api/v1/social/lookup?identifier=a%40Remote.example']]);
      expect(wrapper.find('dialog').exists()).toBe(false);
      expect(postStub.args).toEqual([[BLOCKS_URL, { actor: uri }]]);
    });

    it('drops the fragment of a URI on the same host, without asking', async () => {
      lookupStub.resolves({ data: { actorUrl: 'https://remote.example/calendars/a#main-key' } });
      postStub.resolves({ data: wireBlock('a') });
      await mountSection();

      await submit('a@remote.example');

      expect(wrapper.find('dialog').exists()).toBe(false);
      expect(postStub.args).toEqual([[BLOCKS_URL, { actor: 'https://remote.example/calendars/a' }]]);
    });

    it.each([
      ['a bidi character', 'https://victim.example/\u202Eb', 'https://victim.example/%E2%80%AEb'],
      ['a non-ASCII host', 'https://b\u00FCcher.example/b', 'https://xn--bcher-kva.example/b'],
      ['a fragment', 'https://victim.example/b#main-key', 'https://victim.example/b'],
    ])('shows and posts the same normalized URI for one with %s', async (_case, resolved, uri) => {
      lookupStub.resolves({ data: { actorUrl: resolved } });
      postStub.resolves({ data: wireBlock('b', uri) });
      await mountSection();

      await submit('a@remote.example');
      expect(wrapper.find('dialog .confirm-actor-uri').text()).toBe(uri);
      await wrapper.find('[data-test="confirm-block"]').trigger('click');
      await flushPromises();

      expect(postStub.args).toEqual([[BLOCKS_URL, { actor: uri }]]);
    });

    it('blocks nothing when a handle resolves to something that is not a URI', async () => {
      lookupStub.resolves({ data: { actorUrl: 'not a uri' } });
      await mountSection();

      await submit('a@remote.example');

      expect(inputError().text()).toBe('error_profile_fetch');
      expect(wrapper.find('dialog').exists()).toBe(false);
      expect(postStub.called).toBe(false);
    });

    it('sends one request for a repeated submit, and announces the progress', async () => {
      let finishPost!: (response: { data: ReturnType<typeof wireBlock> }) => void;
      postStub.returns(new Promise((resolve) => {
        finishPost = resolve;
      }));
      await mountSection();

      await submit('https://remote.example/calendars/a');
      expect(wrapper.find('[role="status"]').text()).toBe('adding');
      await wrapper.find('form').trigger('submit');
      finishPost({ data: wireBlock('a') });
      await flushPromises();

      expect(postStub.callCount).toBe(1);
      expect(wrapper.find('[role="status"]').text()).toContain('block_success');
    });

    it.each([
      ['a handle that leads to another host', 'a@remote.example', 'https://victim.example/calendars/b', 'confirm_block_other_host'],
      ['a handle that leads to another port', 'a@remote.example', 'https://remote.example:8443/calendars/a', 'confirm_block_other_host'],
      ['a name without a domain', 'local_name', 'https://here.example/calendars/local_name', 'confirm_block_local'],
    ])('asks before blocking %s, showing the full URI', async (_case, handle, uri, message) => {
      lookupStub.resolves({ data: { actorUrl: uri } });
      postStub.resolves({ data: wireBlock('b', uri) });
      await mountSection();

      await submit(handle);

      expect(postStub.called).toBe(false);
      expect(wrapper.find('dialog').text()).toContain(`${message}:{"handle":"${handle}"}`);
      expect(wrapper.find('dialog .confirm-actor-uri').text()).toBe(uri);

      await wrapper.find('[data-test="confirm-block"]').trigger('click');
      await flushPromises();

      expect(postStub.args).toEqual([[BLOCKS_URL, { actor: uri }]]);
      expect(rows()).toHaveLength(1);
      expect(wrapper.find('dialog').exists()).toBe(false);
    });

    it('returns focus to the field after a confirmed block', async () => {
      const uri = 'https://victim.example/calendars/b';
      lookupStub.resolves({ data: { actorUrl: uri } });
      postStub.resolves({ data: wireBlock('b', uri) });
      await mountSection();
      const input = wrapper.find('#blocked-actor-input').element as HTMLInputElement;
      input.focus();

      await submit('a@remote.example');
      await dialogFocus();
      expect(document.activeElement).not.toBe(input);
      await wrapper.find('[data-test="confirm-block"]').trigger('click');
      await flushPromises();

      expect(document.activeElement).toBe(input);
    });

    it('shows the error and adds no row when the block fails after confirmation', async () => {
      lookupStub.resolves({ data: { actorUrl: 'https://victim.example/calendars/b' } });
      postStub.rejects(apiError('InvalidRemoteCalendarIdentifierError', 400));
      await mountSection();

      await submit('a@remote.example');
      await wrapper.find('[data-test="confirm-block"]').trigger('click');
      await flushPromises();

      expect(postStub.callCount).toBe(1);
      expect(inputError().text()).toBe('error_invalid_identifier');
      expect(rows()).toHaveLength(0);
      expect(wrapper.find('dialog').exists()).toBe(false);
      expect(wrapper.find('[role="status"]').text()).toBe('');
    });

    it('blocks nothing when the confirmation is cancelled, and returns focus to the field', async () => {
      lookupStub.resolves({ data: { actorUrl: 'https://victim.example/calendars/b' } });
      await mountSection();
      const input = wrapper.find('#blocked-actor-input').element as HTMLInputElement;
      input.focus();

      await submit('a@remote.example');
      await wrapper.find('dialog .btn--secondary').trigger('click');
      await flushPromises();

      expect(postStub.called).toBe(false);
      expect(wrapper.find('dialog').exists()).toBe(false);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe('a@remote.example');
    });

    it('asks for an actor when the field is blank', async () => {
      await mountSection();

      await submit('   ');

      expect(inputError().text()).toBe('error_required');
      expect(wrapper.find('#blocked-actor-input').attributes('aria-invalid')).toBe('true');
      expect(postStub.called).toBe(false);
    });

    // The block route answers 400 for every error name; the lookup route does
    // not. Only an input that is itself at fault is marked invalid.
    it.each([
      ['InvalidRemoteCalendarIdentifierError', 400, 'error_invalid_identifier', 'true'],
      ['RemoteCalendarNotFoundError', 400, 'error_not_found', 'true'],
      ['RemoteDomainUnreachableError', 400, 'error_unreachable', 'false'],
      ['ActivityPubNotSupportedError', 400, 'error_not_supported', 'true'],
      ['RemoteProfileFetchError', 400, 'error_profile_fetch', 'false'],
      ['RateLimitError', 429, 'error_rate_limited', 'false'],
      ['UnknownError', 500, 'error_block', 'false'],
    ])('shows a refused block (%s, %i) as %s, with aria-invalid %s', async (errorName, status, key, invalid) => {
      postStub.rejects(apiError(errorName, status));
      await mountSection();

      await submit('https://remote.example/calendars/a');

      expect(inputError().text()).toBe(key);
      expect(wrapper.find('#blocked-actor-input').attributes('aria-invalid')).toBe(invalid);
      expect(wrapper.find('#blocked-actor-input').attributes('aria-describedby')).toContain('blocked-actor-error');
      expect(inputValue()).toBe('https://remote.example/calendars/a');
      expect(rows()).toHaveLength(0);
    });

    it.each([
      ['InvalidRemoteCalendarIdentifierError', 400, 'error_invalid_identifier'],
      ['RemoteCalendarNotFoundError', 404, 'error_not_found'],
      ['RemoteDomainUnreachableError', 502, 'error_unreachable'],
      ['ActivityPubNotSupportedError', 502, 'error_not_supported'],
      ['RemoteProfileFetchError', 500, 'error_profile_fetch'],
      ['UnknownError', 500, 'error_block'],
    ])('shows a failed lookup (%s, %i) as %s and blocks nothing', async (errorName, status, key) => {
      lookupStub.rejects(apiError(errorName, status));
      await mountSection();

      await submit('a@remote.example');

      expect(inputError().text()).toBe(key);
      expect(postStub.called).toBe(false);
    });
  });

  describe('unblocking', () => {
    it('asks first, then removes the entry and focuses the next Unblock', async () => {
      await mountSection(wireBlock('a'), wireBlock('b'), wireBlock('c'));

      await openUnblock(1);
      expect(deleteStub.called).toBe(false);
      expect(wrapper.find('dialog .confirm-actor-uri').text()).toBe('https://remote.example/calendars/b');

      await wrapper.find('[data-test="confirm-unblock"]').trigger('click');
      await flushPromises();

      expect(deleteStub.args).toEqual([[`${BLOCKS_URL}/b`]]);
      expect(rows()).toHaveLength(2);
      expect(rows()[1].text()).toContain('c@remote.example');
      expect(document.activeElement).toBe(unblockButton(1).element);
    });

    it('disables the confirming button while the request runs', async () => {
      let finishDelete!: (response: { data: string }) => void;
      deleteStub.returns(new Promise((resolve) => {
        finishDelete = resolve;
      }));
      await mountSection(wireBlock('a'));

      await openUnblock(0);
      const confirm = wrapper.find('[data-test="confirm-unblock"]');
      expect(confirm.attributes('disabled')).toBeUndefined();
      await confirm.trigger('click');
      expect(confirm.attributes('disabled')).toBeDefined();

      finishDelete({ data: '' });
      await flushPromises();
      expect(rows()).toHaveLength(0);
    });

    it('focuses the section heading when no entry is left', async () => {
      await mountSection(wireBlock('a'));

      await openUnblock(0);
      await wrapper.find('[data-test="confirm-unblock"]').trigger('click');
      await flushPromises();

      expect(rows()).toHaveLength(0);
      expect(document.activeElement).toBe(wrapper.find('h2#blocked-from-following-heading').element);
    });

    it('keeps the entry on cancel and returns focus to its Unblock', async () => {
      await mountSection(wireBlock('a'), wireBlock('b'));

      await openUnblock(0);
      await wrapper.find('dialog .btn--secondary').trigger('click');
      await flushPromises();

      expect(deleteStub.called).toBe(false);
      expect(rows()).toHaveLength(2);
      expect(document.activeElement).toBe(unblockButton(0).element);
    });

    it('removes an entry whose block is already gone', async () => {
      deleteStub.rejects(apiError('BlockedActorNotFoundError', 404));
      await mountSection(wireBlock('a'));

      await openUnblock(0);
      await wrapper.find('[data-test="confirm-unblock"]').trigger('click');
      await flushPromises();

      expect(rows()).toHaveLength(0);
      expect(wrapper.find('.alert--error').exists()).toBe(false);
    });

    it.each([
      ['UnknownError', 500, 'error_unblock'],
      ['RateLimitError', 429, 'error_rate_limited'],
    ])('keeps the entry when unblocking fails with %s', async (errorName, status, key) => {
      deleteStub.rejects(apiError(errorName, status));
      await mountSection(wireBlock('a'));

      await openUnblock(0);
      await wrapper.find('[data-test="confirm-unblock"]').trigger('click');
      await flushPromises();

      expect(rows()).toHaveLength(1);
      expect(wrapper.find('.alert--error').text()).toBe(key);
      expect(document.activeElement).toBe(unblockButton(0).element);
    });
  });
});
