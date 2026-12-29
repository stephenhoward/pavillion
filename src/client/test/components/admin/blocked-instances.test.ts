import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, VueWrapper } from '@vue/test-utils';
import { createPinia } from 'pinia';
import sinon from 'sinon';
import BlockedInstances from '@/client/components/admin/blocked-instances.vue';
import BlockedFromFollowing from '@/client/components/admin/blocked-from-following.vue';
import { useModerationStore } from '@/client/stores/moderation-store';
import { BlockedInstance } from '@/common/model/blocked_instance';

// Mock i18next-vue
vi.mock('i18next-vue', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, any>) => {
      const fullKey = `blocked_instances.${key}`;
      if (params) {
        return `${fullKey}:${JSON.stringify(params)}`;
      }
      return fullKey;
    },
  }),
}));

function blockedRecord(domain: string): BlockedInstance {
  const record = new BlockedInstance('new-id');
  record.domain = domain;
  record.reason = 'Bad behavior';
  record.blockedAt = new Date();
  record.blockedBy = 'admin-id';
  return record;
}

describe('BlockedInstances', () => {
  let wrapper: VueWrapper;
  let sandbox: sinon.SinonSandbox;
  let moderationStore: ReturnType<typeof useModerationStore>;

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    const pinia = createPinia();

    // Get the store instance before mounting
    moderationStore = useModerationStore(pinia);

    // Stub fetchBlockedInstances to prevent API calls during mount
    sandbox.stub(moderationStore, 'fetchBlockedInstances').resolves();

    wrapper = mount(BlockedInstances, {
      global: {
        plugins: [pinia],
        stubs: {
          BlockedFromFollowing: true,
          LoadingMessage: {
            template: '<div class="loading-stub">{{ description }}</div>',
            props: ['description'],
          },
          // Stub Modal so tests don't depend on native <dialog> semantics
          // in happy-dom. Expose the slot content so tests can still
          // assert against dialog body markup.
          Modal: {
            template: '<dialog class="modal-overlay" aria-modal="true" :aria-labelledby="titleId"><h2 :id="titleId" class="modal">{{ title }}</h2><slot/></dialog>',
            props: ['title', 'modalClass', 'size', 'initiallyOpen'],
            data() {
              return { titleId: 'confirm-title' };
            },
            emits: ['close'],
          },
        },
      },
    });

    await wrapper.vm.$nextTick();
  });

  afterEach(() => {
    wrapper.unmount();
    sandbox.restore();
  });

  // The settings page header's h1 titles the sub-page; the pane keeps its description.
  it('renders its description and no title of its own', () => {
    expect(wrapper.find('.page-subtitle').text()).toBe('blocked_instances.subtitle');
    expect(wrapper.findAll('h1, h2').map((heading) => heading.text())).not.toContain('blocked_instances.title');
  });

  it('should show loading state when fetching blocked instances', async () => {
    moderationStore.loadingBlockedInstances = true;

    await wrapper.vm.$nextTick();

    expect(wrapper.find('.loading-stub').exists()).toBe(true);
    expect(wrapper.find('.loading-stub').text()).toBe('blocked_instances.loading');
  });

  it('should show error state when loading fails', async () => {
    moderationStore.loadingBlockedInstances = false;
    moderationStore.blockingError = 'Network error';

    await wrapper.vm.$nextTick();

    expect(wrapper.find('.error-message').exists()).toBe(true);
    expect(wrapper.find('.error-message').text()).toContain('blocked_instances.load_error');
    expect(wrapper.find('.error-message').text()).toContain('"error":"Network error"');
  });

  it('should keep the section on blocked actors when the instance list fails to load', async () => {
    moderationStore.blockingError = 'Network error';

    await wrapper.vm.$nextTick();

    expect(wrapper.find('.error-message').exists()).toBe(true);
    expect(wrapper.findComponent(BlockedFromFollowing).exists()).toBe(true);
  });

  it('should mark both fields required and hide the asterisks from assistive technology', () => {
    const indicators = wrapper.findAll('.required-indicator');
    expect(indicators).toHaveLength(2);
    indicators.forEach((indicator) => {
      expect(indicator.attributes('aria-hidden')).toBe('true');
      expect(indicator.attributes('aria-label')).toBeUndefined();
    });
    ['#domain-input', '#reason-input'].forEach((selector) => {
      expect(wrapper.find(selector).attributes('required')).toBeDefined();
      expect(wrapper.find(selector).attributes('aria-required')).toBe('true');
    });
  });

  it('should leave validation to the component rather than the browser', () => {
    expect(wrapper.find('.block-form').attributes('novalidate')).toBeDefined();
  });

  it('should show both errors and send no request when submitted empty', async () => {
    const blockStub = sandbox.stub(moderationStore, 'blockInstance');

    await wrapper.find('.block-form').trigger('submit');

    expect(wrapper.find('#domain-error').text()).toBe('blocked_instances.error.domain_required');
    expect(wrapper.find('#reason-error').text()).toBe('blocked_instances.error.reason_required');
    expect(blockStub.called).toBe(false);
  });

  it.each([
    ['the domain is invalid', 'invalid-domain', 'Spam'],
    ['the reason is blank', 'example.com', '   '],
  ])('should send no request when %s', async (_case, domain, reason) => {
    const blockStub = sandbox.stub(moderationStore, 'blockInstance');

    await wrapper.find('#domain-input').setValue(domain);
    await wrapper.find('#reason-input').setValue(reason);
    await wrapper.find('.block-form').trigger('submit');

    expect(blockStub.called).toBe(false);
  });

  it('should keep empty error paragraphs mounted and marked empty', () => {
    ['domain', 'reason'].forEach((f) => {
      const el = wrapper.find(`#${f}-error`);
      expect(el.exists()).toBe(true);
      expect(el.attributes('role')).toBe('alert');
      expect(el.classes()).toContain('is-empty');
    });
  });

  it('should hide decorative icons from assistive technology', () => {
    const icons = wrapper.findAll('svg');
    expect(icons.length).toBeGreaterThan(0);
    icons.forEach((icon) => expect(icon.attributes('aria-hidden')).toBe('true'));
  });

  it('should keep alert regions mounted and help text described', () => {
    expect(wrapper.find('#domain-error[role="alert"]').exists()).toBe(true);
    expect(wrapper.find('#reason-error[role="alert"]').exists()).toBe(true);
    expect(wrapper.find('#domain-help').exists()).toBe(true);
    expect(wrapper.find('#domain-input').attributes('aria-describedby')).toBe('domain-help');
  });

  it('should describe inputs by both error and help when invalid', async () => {
    await wrapper.find('.block-form').trigger('submit');
    await wrapper.vm.$nextTick();
    expect(wrapper.find('#reason-input').attributes('aria-describedby')).toBe('reason-error reason-help');
    expect(wrapper.find('#reason-help').exists()).toBe(true);
  });

  it('should render the block form', async () => {
    moderationStore.loadingBlockedInstances = false;

    await wrapper.vm.$nextTick();

    expect(wrapper.find('#domain-input').exists()).toBe(true);
    expect(wrapper.find('#reason-input').exists()).toBe(true);
    expect(wrapper.find('.block-button').exists()).toBe(true);
  });

  it('should validate domain input', async () => {
    moderationStore.loadingBlockedInstances = false;

    await wrapper.vm.$nextTick();

    const form = wrapper.find('.block-form');
    await form.trigger('submit');

    await wrapper.vm.$nextTick();

    expect(wrapper.find('#domain-error').exists()).toBe(true);
    expect(wrapper.find('#domain-error').text()).toBe('blocked_instances.error.domain_required');
  });

  it('should validate domain format', async () => {
    moderationStore.loadingBlockedInstances = false;

    await wrapper.vm.$nextTick();

    const domainInput = wrapper.find('#domain-input');
    await domainInput.setValue('invalid-domain');

    const form = wrapper.find('.block-form');
    await form.trigger('submit');

    await wrapper.vm.$nextTick();

    expect(wrapper.find('#domain-error').exists()).toBe(true);
    expect(wrapper.find('#domain-error').text()).toBe('blocked_instances.error.domain_invalid');
  });

  it('should validate reason input', async () => {
    moderationStore.loadingBlockedInstances = false;

    await wrapper.vm.$nextTick();

    const domainInput = wrapper.find('#domain-input');
    await domainInput.setValue('example.com');

    const form = wrapper.find('.block-form');
    await form.trigger('submit');

    await wrapper.vm.$nextTick();

    expect(wrapper.find('#reason-error').exists()).toBe(true);
    expect(wrapper.find('#reason-error').text()).toBe('blocked_instances.error.reason_required');
  });

  it('should call blockInstance when form is valid', async () => {
    moderationStore.loadingBlockedInstances = false;
    const blockInstanceStub = sandbox.stub(moderationStore, 'blockInstance').resolves(blockedRecord('example.com'));

    await wrapper.vm.$nextTick();

    const domainInput = wrapper.find('#domain-input');
    await domainInput.setValue('example.com');

    const reasonInput = wrapper.find('#reason-input');
    await reasonInput.setValue('Spam and abuse');

    const form = wrapper.find('.block-form');
    await form.trigger('submit');

    await wrapper.vm.$nextTick();

    expect(blockInstanceStub.calledOnce).toBe(true);
    expect(blockInstanceStub.calledWith('example.com', 'Spam and abuse')).toBe(true);
  });

  it('should display empty state when no instances are blocked', async () => {
    moderationStore.loadingBlockedInstances = false;
    moderationStore.blockedInstances = [];

    await wrapper.vm.$nextTick();

    expect(wrapper.find('.empty-state').exists()).toBe(true);
    expect(wrapper.find('.empty-state').text()).toContain('blocked_instances.list.empty');
  });

  it('should display blocked instances in a table', async () => {
    moderationStore.loadingBlockedInstances = false;

    const instance1 = new BlockedInstance('id1');
    instance1.domain = 'bad-instance.com';
    instance1.reason = 'Spam';
    instance1.blockedAt = new Date('2024-01-15');
    instance1.blockedBy = 'admin-id';

    const instance2 = new BlockedInstance('id2');
    instance2.domain = 'another-bad.com';
    instance2.reason = 'Policy violations';
    instance2.blockedAt = new Date('2024-01-20');
    instance2.blockedBy = 'admin-id';

    moderationStore.blockedInstances = [instance1, instance2];

    await wrapper.vm.$nextTick();

    expect(wrapper.find('.blocked-table').exists()).toBe(true);

    const rows = wrapper.findAll('tbody tr');
    expect(rows).toHaveLength(2);

    expect(rows[0].find('.domain-cell').text()).toBe('bad-instance.com');
    expect(rows[0].find('.reason-cell').text()).toBe('Spam');

    expect(rows[1].find('.domain-cell').text()).toBe('another-bad.com');
    expect(rows[1].find('.reason-cell').text()).toBe('Policy violations');
  });

  it('should show unblock confirmation modal', async () => {
    moderationStore.loadingBlockedInstances = false;

    const instance = new BlockedInstance('id1');
    instance.domain = 'bad-instance.com';
    instance.reason = 'Spam';
    instance.blockedAt = new Date();
    instance.blockedBy = 'admin-id';

    moderationStore.blockedInstances = [instance];

    await wrapper.vm.$nextTick();

    const unblockButton = wrapper.find('.unblock-button');
    await unblockButton.trigger('click');

    await wrapper.vm.$nextTick();

    expect(wrapper.find('.modal-overlay').exists()).toBe(true);
    expect(wrapper.find('.modal').exists()).toBe(true);
    expect(wrapper.find('#confirm-title').text()).toBe('blocked_instances.confirm.title');
  });

  it('should call unblockInstance when confirmation is accepted', async () => {
    moderationStore.loadingBlockedInstances = false;
    const unblockInstanceStub = sandbox.stub(moderationStore, 'unblockInstance').resolves();

    const instance = new BlockedInstance('id1');
    instance.domain = 'bad-instance.com';
    instance.reason = 'Spam';
    instance.blockedAt = new Date();
    instance.blockedBy = 'admin-id';

    moderationStore.blockedInstances = [instance];

    await wrapper.vm.$nextTick();

    const unblockButton = wrapper.find('.unblock-button');
    await unblockButton.trigger('click');

    await wrapper.vm.$nextTick();

    const confirmButton = wrapper.find('.confirm-button');
    await confirmButton.trigger('click');

    await wrapper.vm.$nextTick();

    expect(unblockInstanceStub.calledOnce).toBe(true);
    expect(unblockInstanceStub.calledWith('bad-instance.com')).toBe(true);
  });

  it('should cancel unblock when cancel button is clicked', async () => {
    moderationStore.loadingBlockedInstances = false;

    const instance = new BlockedInstance('id1');
    instance.domain = 'bad-instance.com';
    instance.reason = 'Spam';
    instance.blockedAt = new Date();
    instance.blockedBy = 'admin-id';

    moderationStore.blockedInstances = [instance];

    await wrapper.vm.$nextTick();

    const unblockButton = wrapper.find('.unblock-button');
    await unblockButton.trigger('click');

    await wrapper.vm.$nextTick();

    expect(wrapper.find('.modal-overlay').exists()).toBe(true);

    const cancelButton = wrapper.find('.cancel-button');
    await cancelButton.trigger('click');

    await wrapper.vm.$nextTick();

    expect(wrapper.find('.modal-overlay').exists()).toBe(false);
  });

  it('should display success message after blocking an instance', async () => {
    moderationStore.loadingBlockedInstances = false;
    sandbox.stub(moderationStore, 'blockInstance').resolves(blockedRecord('example.com'));

    await wrapper.vm.$nextTick();

    const domainInput = wrapper.find('#domain-input');
    await domainInput.setValue('example.com');

    const reasonInput = wrapper.find('#reason-input');
    await reasonInput.setValue('Bad behavior');

    const form = wrapper.find('.block-form');
    await form.trigger('submit');

    await wrapper.vm.$nextTick();

    expect(wrapper.find('.message-success').exists()).toBe(true);
  });

  it('names the domain the server stored, not the subdomain entered, in the success message', async () => {
    moderationStore.loadingBlockedInstances = false;
    sandbox.stub(moderationStore, 'blockInstance').resolves(blockedRecord('evil.example'));

    await wrapper.vm.$nextTick();

    await wrapper.find('#domain-input').setValue('a1.evil.example');
    await wrapper.find('#reason-input').setValue('Bad behavior');
    await wrapper.find('.block-form').trigger('submit');

    await wrapper.vm.$nextTick();

    const success = wrapper.find('.message-success');
    expect(success.exists()).toBe(true);
    expect(success.text()).toBe('blocked_instances.block_success:{"domain":"evil.example"}');
  });

  it('should display error message when blocking fails', async () => {
    moderationStore.loadingBlockedInstances = false;
    const blockStub = sandbox.stub(moderationStore, 'blockInstance').rejects(new Error('API Error'));

    await wrapper.vm.$nextTick();

    const domainInput = wrapper.find('#domain-input');
    await domainInput.setValue('example.com');

    const reasonInput = wrapper.find('#reason-input');
    await reasonInput.setValue('Bad behavior');

    // Set the error after we have the form visible
    moderationStore.blockingError = 'Failed to block instance';

    const form = wrapper.find('.block-form');
    await form.trigger('submit');

    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();

    expect(blockStub.calledOnce).toBe(true);
    expect(wrapper.find('.message-error').exists()).toBe(true);
  });

  it('should clear form after successful block', async () => {
    moderationStore.loadingBlockedInstances = false;
    sandbox.stub(moderationStore, 'blockInstance').resolves(blockedRecord('example.com'));

    await wrapper.vm.$nextTick();

    const domainInput = wrapper.find('#domain-input');
    await domainInput.setValue('example.com');

    const reasonInput = wrapper.find('#reason-input');
    await reasonInput.setValue('Bad behavior');

    const form = wrapper.find('.block-form');
    await form.trigger('submit');

    await wrapper.vm.$nextTick();

    expect((domainInput.element as HTMLInputElement).value).toBe('');
    expect((reasonInput.element as HTMLTextAreaElement).value).toBe('');
  });
});
