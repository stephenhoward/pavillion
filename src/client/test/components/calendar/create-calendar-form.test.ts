import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter, Router, RouteRecordRaw } from 'vue-router';
import sinon from 'sinon';
import i18next from 'i18next';
import { mountComponent } from '@/client/test/lib/vue';
import CreateCalendarForm from '@/client/components/logged_in/calendar/CreateCalendarForm.vue';
import CalendarService from '@/client/service/calendar';
import { Calendar } from '@/common/model/calendar';
import { calendarPath } from '@/common/routing/public-paths';

/**
 * The create-calendar form pre-checks the name before any server round trip:
 * shape first, then reservation. A title that autofills a reserved name must
 * be stopped on submit with the reserved-name message, not sent to the server.
 */

const routes: RouteRecordRaw[] = [
  { path: '/calendars', component: {}, name: 'calendars' },
  { path: '/calendar/:calendar', component: {}, name: 'calendar' },
  { path: '/feed/:calendar', component: {}, name: 'feed' },
  { path: '/settings/calendar/:calendar', component: {}, name: 'calendar_management' },
];

const createWrapper = async (props: Record<string, unknown> = {}) => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes,
  });
  await router.push({ name: 'calendars' });

  const wrapper = mountComponent(CreateCalendarForm, router, {
    props,
    provide: {
      site_config: { settings: () => ({ domain: 'pavillion.dev' }) },
    },
  });
  await flushPromises();
  return { wrapper, router };
};

const message = (key: string) => i18next.t(`calendars:list.${key}`);

describe('CreateCalendarForm name pre-check', () => {
  let sandbox: sinon.SinonSandbox;
  let createStub: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    createStub = sandbox.stub(CalendarService.prototype, 'createCalendar');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('rejects a reserved name autofilled from the title without calling the server', async () => {
    const { wrapper } = await createWrapper();

    await wrapper.find('#calendar-title').setValue('Admin');
    expect((wrapper.find('#calendar-name').element as HTMLInputElement).value).toBe('admin');

    await wrapper.find('form').trigger('submit');
    await flushPromises();

    const alert = wrapper.find('#calendar-error');
    expect(alert.exists()).toBe(true);
    expect(alert.text()).toBe(message('error_reserved_calendar_name'));
    expect(alert.text()).not.toBe(message('error_invalid_calendar_name'));
    expect(createStub.called).toBe(false);

    wrapper.unmount();
  });

  it('rejects a shape-invalid name with the invalid-name message without calling the server', async () => {
    const { wrapper } = await createWrapper();

    await wrapper.find('#calendar-name').setValue('-bad');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('#calendar-error').text()).toBe(message('error_invalid_calendar_name'));
    expect(createStub.called).toBe(false);

    wrapper.unmount();
  });

  it('sends a valid name to the server', async () => {
    const calendar = new Calendar('cal-id', 'community-events');
    createStub.resolves(calendar);
    const { wrapper } = await createWrapper();

    await wrapper.find('#calendar-name').setValue('community-events');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(createStub.calledOnce).toBe(true);
    expect(createStub.firstCall.args[0]).toBe('community-events');
    expect(wrapper.find('#calendar-error').exists()).toBe(false);

    wrapper.unmount();
  });
});

describe('CreateCalendarForm web address preview', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(CalendarService.prototype, 'createCalendar');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('shows the public web address a claimable name produces', async () => {
    const { wrapper } = await createWrapper();

    await wrapper.find('#calendar-name').setValue('my-calendar');

    const address = wrapper.find('#calendar-address');
    expect(address.exists()).toBe(true);
    expect(address.text()).toContain('https://pavillion.dev' + calendarPath('my-calendar'));
    expect(address.text()).toContain(message('label_web_address'));
    expect(address.find('a').exists()).toBe(false);
    expect(address.attributes('aria-live')).toBeUndefined();

    wrapper.unmount();
  });

  it.each([
    ['a name too short to claim', 'a'],
    ['an empty name', ''],
    ['a reserved name', 'admin'],
  ])('shows no web address for %s', async (_label, name) => {
    const { wrapper } = await createWrapper();

    await wrapper.find('#calendar-name').setValue('my-calendar');
    expect(wrapper.find('#calendar-address').exists()).toBe(true);

    await wrapper.find('#calendar-name').setValue(name);

    expect(wrapper.find('#calendar-address').exists()).toBe(false);

    wrapper.unmount();
  });
});

describe('CreateCalendarForm labels and descriptions', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(CalendarService.prototype, 'createCalendar');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('gives every field a visible label', async () => {
    const { wrapper } = await createWrapper();

    const fields = wrapper.findAll('input, textarea, select');
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) {
      const id = field.attributes('id');
      expect(id).toBeTruthy();
      const label = wrapper.find(`label[for="${id}"]`);
      expect(label.exists()).toBe(true);
      expect(label.text().trim()).not.toBe('');
      expect(label.classes()).not.toContain('sr-only');
      expect(field.attributes('aria-label')).toBeUndefined();
      expect(field.attributes('aria-labelledby')).toBeUndefined();
    }

    wrapper.unmount();
  });

  const describedByTargets = (wrapper: Awaited<ReturnType<typeof createWrapper>>['wrapper']) => {
    const ids = (wrapper.find('#calendar-name').attributes('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
    return ids.map((id) => {
      const target = wrapper.find(`#${id}`);
      expect(target.exists()).toBe(true);
      return target;
    });
  };

  it('describes the name field with the web address when it is shown', async () => {
    const { wrapper } = await createWrapper();

    await wrapper.find('#calendar-name').setValue('my-calendar');

    const texts = describedByTargets(wrapper).map((target) => target.text());
    expect(texts.some((text) => text.includes('https://pavillion.dev' + calendarPath('my-calendar')))).toBe(true);
    expect(texts).toContain(message('calendar_name_help'));

    wrapper.unmount();
  });

  it('describes the name field only by rendered elements when no address is shown', async () => {
    const { wrapper } = await createWrapper();

    await wrapper.find('#calendar-name').setValue('my-calendar');
    expect(describedByTargets(wrapper).map((target) => target.attributes('id'))).toContain('calendar-address');

    await wrapper.find('#calendar-name').setValue('-bad');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    const targets = describedByTargets(wrapper);
    expect(targets.map((target) => target.attributes('id'))).not.toContain('calendar-address');
    expect(targets.map((target) => target.text())).toContain(message('error_invalid_calendar_name'));

    wrapper.unmount();
  });

  it('orders the title, name, description and button', async () => {
    const { wrapper } = await createWrapper();

    const order = wrapper
      .findAll('#calendar-title, #calendar-name, #calendar-description, button[type="submit"]')
      .map((element) => element.attributes('id') ?? 'button');
    expect(order).toEqual(['calendar-title', 'calendar-name', 'calendar-description', 'button']);

    wrapper.unmount();
  });
});

describe('CreateCalendarForm submission', () => {
  let sandbox: sinon.SinonSandbox;
  let createStub: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    createStub = sandbox.stub(CalendarService.prototype, 'createCalendar')
      .resolves(new Calendar('cal-id', 'community-events'));
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('sends the description with the new calendar', async () => {
    const { wrapper } = await createWrapper();

    await wrapper.find('#calendar-title').setValue('Community Events');
    await wrapper.find('#calendar-name').setValue('community-events');
    await wrapper.find('#calendar-description').setValue('Events for the neighbourhood');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(createStub.calledOnce).toBe(true);
    expect(createStub.firstCall.args).toEqual(['community-events', 'Community Events', 'Events for the neighbourhood']);

    wrapper.unmount();
  });

  it('sends no description when it is left empty or only whitespace', async () => {
    const untouched = await createWrapper();
    await untouched.wrapper.find('#calendar-name').setValue('community-events');
    await untouched.wrapper.find('form').trigger('submit');
    await flushPromises();
    untouched.wrapper.unmount();

    const blank = await createWrapper();
    await blank.wrapper.find('#calendar-name').setValue('community-events');
    await blank.wrapper.find('#calendar-description').setValue('   \n  ');
    await blank.wrapper.find('form').trigger('submit');
    await flushPromises();
    blank.wrapper.unmount();

    expect(createStub.callCount).toBe(2);
    expect(createStub.firstCall.args[2]).toBeUndefined();
    expect(createStub.secondCall.args[2]).toBeUndefined();
  });

  it('creates the calendar once when Enter is pressed in the name field', async () => {
    const { wrapper } = await createWrapper();

    const nameInput = wrapper.find('#calendar-name');
    await nameInput.setValue('community-events');
    // happy-dom does not perform implicit submission, so the browser's
    // Enter-submits-the-form step is triggered by hand after the keydown.
    await nameInput.trigger('keydown', { key: 'Enter' });
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(createStub.callCount).toBe(1);

    wrapper.unmount();
  });
});

describe('CreateCalendarForm navigation after create', () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(CalendarService.prototype, 'createCalendar').resolves(new Calendar('cal-id', 'community-events'));
  });

  afterEach(() => {
    sandbox.restore();
  });

  it.each([
    ['the calendar page by default', {}, '/calendar/community-events'],
    ['the feed when the host is the feed', { routeName: 'feed' }, '/feed/community-events'],
    ['calendar settings when the host is settings', { routeName: 'calendar_management' }, '/settings/calendar/community-events'],
  ])('lands on %s', async (_label, props, expectedPath) => {
    const { wrapper, router } = await createWrapper(props);

    await wrapper.find('#calendar-name').setValue('community-events');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(router.currentRoute.value.path).toBe(expectedPath);
    expect(wrapper.emitted('created')).toHaveLength(1);

    wrapper.unmount();
  });
});
