import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter, RouteRecordRaw } from 'vue-router';
import { defineComponent, h, reactive } from 'vue';

import { CalendarEvent, type EventStatus } from '@/common/model/events';
import EventStatusControl from '@/client/components/logged_in/calendar/EventStatusControl.vue';
import enEventEditor from '@/client/locales/en/event_editor.json';
import { mountComponent } from '@/client/test/lib/vue';

const { cancelEventMock, restoreEventMock, toastSuccessMock } = vi.hoisted(() => ({
  cancelEventMock: vi.fn(),
  restoreEventMock: vi.fn(),
  toastSuccessMock: vi.fn(),
}));

vi.mock('@/client/service/event', () => {
  class MockEventService {
    cancelEvent = (...args: unknown[]) => cancelEventMock(...args);
    restoreEvent = (...args: unknown[]) => restoreEventMock(...args);
  }
  return { default: MockEventService };
});

vi.mock('@/client/composables/useToast', () => ({
  useToast: () => ({ success: toastSuccessMock }),
}));

const EVENT_ID = 'event-1';
const copy = enEventEditor.cancellations;
const routes: RouteRecordRaw[] = [{ path: '/', component: {}, name: 'home' }];

const CANCEL = '[data-testid="event-cancel"]';
const RESTORE = '[data-testid="event-restore"]';

/**
 * Mounts the control under a parent that writes the emitted status back, as
 * the editor does. The real Sheet is used and the tree is attached to the
 * document, because the assertions read document.activeElement.
 */
async function mountControl(status: EventStatus) {
  const router = createRouter({ history: createMemoryHistory(), routes });
  await router.push('/');
  await router.isReady();

  const event = reactive(new CalendarEvent()) as CalendarEvent;
  event.id = EVENT_ID;
  event.status = status;

  const Host = defineComponent({
    setup: () => () => h(EventStatusControl, {
      event,
      onStatusChange: (next: EventStatus) => { event.status = next; },
    }),
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  return mountComponent(Host, router, { attachTo: host });
}

describe('EventStatusControl', () => {
  let wrapper: any = null;

  const statusText = () => wrapper.find('[role="status"]').text();
  const focused = () => document.activeElement;

  /** Focuses the cancel button and presses it, so the sheet can return focus. */
  const openSheet = async () => {
    const button = wrapper.find(CANCEL);
    button.element.focus();
    await button.trigger('click');
    await vi.waitFor(() => expect(focused()?.tagName).toBe('H2'));
    expect(wrapper.find('dialog').text()).toContain(copy.confirm_event_title);
  };

  beforeEach(() => {
    cancelEventMock.mockReset().mockResolvedValue(undefined);
    restoreEventMock.mockReset().mockResolvedValue(undefined);
    toastSuccessMock.mockReset();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('offers only Cancel event, at the default size and with an empty status region, for a scheduled event', async () => {
    wrapper = await mountControl('scheduled');

    expect(wrapper.find(CANCEL).text()).toBe('Cancel event');
    expect(wrapper.find(CANCEL).classes()).toContain('pill-button--md');
    expect(wrapper.find(RESTORE).exists()).toBe(false);
    expect(statusText()).toBe('');
  });

  it('offers only Restore event, at the default size and with the cancelled status, for a cancelled event', async () => {
    wrapper = await mountControl('cancelled');

    expect(wrapper.find(RESTORE).text()).toBe('Restore event');
    expect(wrapper.find(RESTORE).classes()).toContain('pill-button--md');
    expect(wrapper.find(CANCEL).exists()).toBe(false);
    expect(statusText()).toBe(copy.event_cancelled_status);
  });

  it('cancels only after confirmation, then announces it and focuses Restore event', async () => {
    wrapper = await mountControl('scheduled');
    const liveRegion = wrapper.find('[role="status"]').element;

    await openSheet();
    expect(cancelEventMock).not.toHaveBeenCalled();

    await wrapper.find('[data-testid="confirm-submit"]').trigger('click');
    await flushPromises();

    expect(cancelEventMock).toHaveBeenCalledExactlyOnceWith(EVENT_ID);
    expect(wrapper.find('dialog').exists()).toBe(false);
    expect(wrapper.find('[role="status"]').element).toBe(liveRegion);
    expect(statusText()).toBe('This event is cancelled.');
    expect(toastSuccessMock).toHaveBeenCalledExactlyOnceWith(
      'This event is cancelled. The update is being sent to calendars that follow yours.',
    );
    expect(focused()).toBe(wrapper.find(RESTORE).element);
  });

  it('restores without confirmation, then announces it and focuses Cancel event', async () => {
    wrapper = await mountControl('cancelled');
    const liveRegion = wrapper.find('[role="status"]').element;

    await wrapper.find(RESTORE).trigger('click');
    await flushPromises();

    expect(restoreEventMock).toHaveBeenCalledExactlyOnceWith(EVENT_ID);
    expect(wrapper.find('[role="status"]').element).toBe(liveRegion);
    expect(statusText()).toBe('This event is back on.');
    expect(toastSuccessMock).toHaveBeenCalledExactlyOnceWith(
      'This event is back on. The update is being sent to calendars that follow yours.',
    );
    expect(focused()).toBe(wrapper.find(CANCEL).element);
  });

  it.each([
    ['Escape', () => wrapper.find('dialog').trigger('keydown', { key: 'Escape' })],
    ['Keep event', () => wrapper.find('[data-testid="confirm-cancel"]').trigger('click')],
  ])('dismissing the sheet with %s calls nothing and returns focus to Cancel event', async (_name, dismiss) => {
    wrapper = await mountControl('scheduled');
    await openSheet();

    await dismiss();
    await flushPromises();

    expect(wrapper.find('dialog').exists()).toBe(false);
    expect(cancelEventMock).not.toHaveBeenCalled();
    expect(statusText()).toBe('');
    expect(focused()).toBe(wrapper.find(CANCEL).element);
  });

  it('leaves the control as it was when the cancel request fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cancelEventMock.mockRejectedValue(new Error('429'));
    wrapper = await mountControl('scheduled');

    await openSheet();
    await wrapper.find('[data-testid="confirm-submit"]').trigger('click');
    await flushPromises();

    expect(cancelEventMock).toHaveBeenCalledOnce();
    expect(wrapper.find(RESTORE).exists()).toBe(false);
    expect(statusText()).toBe('');
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(focused()).toBe(wrapper.find(CANCEL).element);
  });

  it('leaves the control as it was when the restore request fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    restoreEventMock.mockRejectedValue(new Error('429'));
    wrapper = await mountControl('cancelled');

    await wrapper.find(RESTORE).trigger('click');
    await flushPromises();

    expect(restoreEventMock).toHaveBeenCalledOnce();
    expect(wrapper.find(CANCEL).exists()).toBe(false);
    expect(statusText()).toBe(copy.event_cancelled_status);
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });
});
