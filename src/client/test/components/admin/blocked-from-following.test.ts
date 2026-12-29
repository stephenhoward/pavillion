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

const apiError = (errorName: string) => ({ response: { data: { errorName } } });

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

  async function openUnblock(index: number) {
    (unblockButton(index).element as HTMLElement).focus();
    await unblockButton(index).trigger('click');
    // The dialog takes focus on a timer.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  describe('list', () => {
    it('shows every page, each with its full actor URI', async () => {
      const uri = 'https://remote.example:8443/calendars/a';
      listStub.onFirstCall().resolves(wirePage([wireBlock('a', uri)], 1, 2));
      listStub.onSecondCall().resolves(wirePage([wireBlock('b')], 2, 2));
      await mountSection();

      expect(rows()).toHaveLength(2);
      expect(rows()[0].text()).toContain('a@remote.example');
      expect(rows()[0].text()).toContain(uri);
      expect(unblockButton(0).attributes('aria-label')).toBe(`aria_unblock:{"actor":"${uri}"}`);
    });

    it('says so when nothing is blocked', async () => {
      await mountSection();

      expect(wrapper.find('.blocked-actor-empty').text()).toBe('empty');
    });

    it('shows a failed load, not an empty list, and still offers the form', async () => {
      listStub.rejects(new Error('Network Error'));
      await mountSection();

      expect(wrapper.find('.alert--error').text()).toBe('error_load');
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

      expect(wrapper.find('dialog').exists()).toBe(false);
      expect(postStub.args).toEqual([[BLOCKS_URL, { actor: uri }]]);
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
      expect(postStub.called).toBe(false);
    });

    const errorCases = [
      ['InvalidRemoteCalendarIdentifierError', 'error_invalid_identifier'],
      ['RemoteCalendarNotFoundError', 'error_not_found'],
      ['RemoteDomainUnreachableError', 'error_unreachable'],
      ['ActivityPubNotSupportedError', 'error_not_supported'],
      ['RemoteProfileFetchError', 'error_profile_fetch'],
      ['SomethingElseError', 'error_block'],
    ];

    it.each([...errorCases, ['RateLimitError', 'error_rate_limited']])('shows a refused block (%s) as %s', async (errorName, key) => {
      postStub.rejects(apiError(errorName));
      await mountSection();

      await submit('https://remote.example/calendars/a');

      expect(inputError().text()).toBe(key);
      expect(wrapper.find('#blocked-actor-input').attributes('aria-describedby')).toContain('blocked-actor-error');
      expect(inputValue()).toBe('https://remote.example/calendars/a');
      expect(rows()).toHaveLength(0);
    });

    it.each(errorCases)('shows a failed lookup (%s) as %s and blocks nothing', async (errorName, key) => {
      lookupStub.rejects(apiError(errorName));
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
      deleteStub.rejects(apiError('BlockedActorNotFoundError'));
      await mountSection(wireBlock('a'));

      await openUnblock(0);
      await wrapper.find('[data-test="confirm-unblock"]').trigger('click');
      await flushPromises();

      expect(rows()).toHaveLength(0);
      expect(wrapper.find('.alert--error').exists()).toBe(false);
    });

    it.each([
      ['UnknownError', 'error_unblock'],
      ['RateLimitError', 'error_rate_limited'],
    ])('keeps the entry when unblocking fails with %s', async (errorName, key) => {
      deleteStub.rejects(apiError(errorName));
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
