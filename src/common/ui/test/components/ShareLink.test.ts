/**
 * Tests for the shared ShareLink control: the share sheet where the browser
 * has one, a copy-link button where it does not, and the status line that
 * reports a copy. The mount-point leaves cover the URLs callers pass in.
 */
import { describe, it, expect, vi, beforeAll, afterEach, type Mock } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import i18next from 'i18next';
import I18NextVue from 'i18next-vue';

import ShareLink from '@/common/ui/components/ShareLink.vue';
import { uiResources } from '@/common/ui/locales';

const URL = 'https://events.example/community/events/abc';
const TITLE = 'Garden & Tool Swap';

const mounted: VueWrapper[] = [];

beforeAll(async () => {
  if (!i18next.isInitialized) {
    await i18next.init({
      lng: 'en',
      fallbackLng: 'en',
      resources: { en: uiResources.en },
      interpolation: { escapeValue: false },
    });
  }
  else {
    i18next.addResourceBundle('en', 'ui', uiResources.en.ui, true, true);
    i18next.options.interpolation = { ...i18next.options.interpolation, escapeValue: false };
  }
  await i18next.changeLanguage('en');
});

afterEach(() => {
  mounted.splice(0).forEach(wrapper => wrapper.unmount());
  vi.restoreAllMocks();
  delete (navigator as unknown as Record<string, unknown>).share;
  delete (navigator as unknown as Record<string, unknown>).clipboard;
  delete (navigator as unknown as Record<string, unknown>).sendBeacon;
});

function stubShare(impl: Mock) {
  Object.defineProperty(navigator, 'share', { value: impl, configurable: true });
  return impl;
}

function stubClipboard(writeText: Mock) {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  return writeText;
}

function domError(name: string) {
  return new DOMException('stubbed', name);
}

function mountShareLink(props: { url?: string; title?: string; compact?: boolean } = {}) {
  const wrapper = mount(ShareLink, {
    attachTo: document.body,
    props: { url: props.url ?? URL, title: props.title ?? TITLE, compact: props.compact },
    global: { plugins: [[I18NextVue, { i18next }]] },
  });
  mounted.push(wrapper);
  return wrapper;
}

function status(wrapper: VueWrapper) {
  return wrapper.find('[role="status"]');
}

describe('ShareLink', () => {
  describe('share mode', () => {
    it('labels the button "Share" and keeps the label after a share', async () => {
      stubShare(vi.fn().mockResolvedValue(undefined));
      const wrapper = mountShareLink();

      expect(wrapper.find('button').text()).toBe('Share');
      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(wrapper.find('button').text()).toBe('Share');
    });

    it('draws the Lucide share icon, hidden from assistive technology', () => {
      stubShare(vi.fn().mockResolvedValue(undefined));
      const icon = mountShareLink().find('button svg');

      expect(icon.classes()).toEqual(expect.arrayContaining(['lucide-share-icon', 'ui-share-link__icon']));
      expect(icon.attributes('aria-hidden')).toBe('true');
    });

    it('names the event in the compact aria-label', () => {
      stubShare(vi.fn().mockResolvedValue(undefined));
      const wrapper = mountShareLink({ compact: true });

      expect(wrapper.find('button').attributes('aria-label')).toBe(`Share ${TITLE}`);
      expect(wrapper.find('button').text()).toBe('');
    });

    it('falls back to the unnamed label when the title is blank', () => {
      stubShare(vi.fn().mockResolvedValue(undefined));
      const wrapper = mountShareLink({ compact: true, title: '  ' });

      expect(wrapper.find('button').attributes('aria-label')).toBe('Share');
    });

    it('calls navigator.share with the title and url only and leaves the clipboard alone', async () => {
      const share = stubShare(vi.fn().mockResolvedValue(undefined));
      const writeText = stubClipboard(vi.fn().mockResolvedValue(undefined));
      const wrapper = mountShareLink();

      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(share).toHaveBeenCalledTimes(1);
      expect(share).toHaveBeenCalledWith({ title: TITLE, url: URL });
      expect(writeText).not.toHaveBeenCalled();
      expect(status(wrapper).text()).toBe('');
    });

    it('does nothing when the user dismisses the share sheet', async () => {
      stubShare(vi.fn().mockRejectedValue(domError('AbortError')));
      const writeText = stubClipboard(vi.fn().mockResolvedValue(undefined));
      const wrapper = mountShareLink();

      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(writeText).not.toHaveBeenCalled();
      expect(status(wrapper).text()).toBe('');
      expect(wrapper.find('button').attributes('aria-busy')).toBeUndefined();
    });

    it('copies the link when the share fails for another reason', async () => {
      stubShare(vi.fn().mockRejectedValue(domError('NotAllowedError')));
      const writeText = stubClipboard(vi.fn().mockResolvedValue(undefined));
      const wrapper = mountShareLink();

      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(URL);
      expect(status(wrapper).text()).toBe('Link copied');
      expect(wrapper.find('button').text()).toBe('Share');
    });

    it('reports the failure and the url when the fallback copy is rejected too', async () => {
      stubShare(vi.fn().mockRejectedValue(domError('NotAllowedError')));
      stubClipboard(vi.fn().mockRejectedValue(domError('NotAllowedError')));
      const wrapper = mountShareLink();

      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(status(wrapper).text()).toContain('Couldn\'t copy the link:');
      expect(status(wrapper).text()).not.toContain('Link copied');
      expect(status(wrapper).find('bdi').text()).toBe(URL);
    });

    it('ignores a second activation while a share is pending', async () => {
      let finish: () => void = () => {};
      const share = stubShare(vi.fn().mockReturnValue(new Promise<void>((resolve) => {
        finish = resolve;
      })));
      const wrapper = mountShareLink();
      const button = wrapper.find('button');

      await button.trigger('click');
      expect(button.attributes('aria-busy')).toBe('true');
      expect(button.attributes('disabled')).toBeUndefined();

      await button.trigger('click');
      expect(share).toHaveBeenCalledTimes(1);

      finish();
      await flushPromises();
      expect(button.attributes('aria-busy')).toBeUndefined();
    });
  });

  describe('copy mode', () => {
    it('labels the button "Copy link" and keeps the label after a copy', async () => {
      stubClipboard(vi.fn().mockResolvedValue(undefined));
      const wrapper = mountShareLink();

      expect(wrapper.find('button').text()).toBe('Copy link');
      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(wrapper.find('button').text()).toBe('Copy link');
    });

    it('draws the Lucide link icon, hidden from assistive technology', () => {
      const icon = mountShareLink().find('button svg');

      expect(icon.classes()).toEqual(expect.arrayContaining(['lucide-link-icon', 'ui-share-link__icon']));
      expect(icon.attributes('aria-hidden')).toBe('true');
    });

    it('names the event in the compact aria-label', () => {
      const wrapper = mountShareLink({ compact: true });

      expect(wrapper.find('button').attributes('aria-label')).toBe(`Copy link to ${TITLE}`);
    });

    it('falls back to the unnamed label when the title is blank', () => {
      const wrapper = mountShareLink({ compact: true, title: '' });

      expect(wrapper.find('button').attributes('aria-label')).toBe('Copy link');
    });

    it('writes the url and reports "Link copied"', async () => {
      const writeText = stubClipboard(vi.fn().mockResolvedValue(undefined));
      const wrapper = mountShareLink();

      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(URL);
      expect(status(wrapper).text()).toBe('Link copied');
    });

    it('names the event in the compact copy confirmation', async () => {
      stubClipboard(vi.fn().mockResolvedValue(undefined));
      const wrapper = mountShareLink({ compact: true });

      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(status(wrapper).text()).toBe(`Link to ${TITLE} copied`);
    });

    it('shows the failure and the url as left-to-right text when the write is rejected', async () => {
      stubClipboard(vi.fn().mockRejectedValue(domError('NotAllowedError')));
      const wrapper = mountShareLink();

      await wrapper.find('button').trigger('click');
      await flushPromises();

      const region = status(wrapper);
      expect(region.text()).toContain('Couldn\'t copy the link:');
      expect(region.text()).not.toContain('Link copied');
      const bdi = region.find('bdi');
      expect(bdi.attributes('dir')).toBe('ltr');
      expect(bdi.text()).toBe(URL);
      expect(bdi.find('input').exists()).toBe(false);
    });

    it('shows the failure when there is no clipboard api', async () => {
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      const wrapper = mountShareLink();

      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(status(wrapper).text()).toContain('Couldn\'t copy the link:');
      expect(status(wrapper).text()).not.toContain('Link copied');
      expect(status(wrapper).find('bdi').text()).toBe(URL);
    });

    it('clears the status and sets it again on the next tick for a second copy', async () => {
      let finishSecondWrite: () => void = () => {};
      const writeText = vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockReturnValueOnce(new Promise<void>((resolve) => {
          finishSecondWrite = resolve;
        }));
      stubClipboard(writeText);
      const wrapper = mountShareLink();
      await wrapper.find('button').trigger('click');
      await flushPromises();

      const region = status(wrapper).element;
      const seen: string[] = [];
      const observer = new MutationObserver(() => seen.push(region.textContent ?? ''));
      observer.observe(region, { childList: true, characterData: true, subtree: true });

      await wrapper.find('button').trigger('click');
      await flushPromises();
      // The reset belongs to the announcement, not to the click.
      expect(region.textContent).toBe('Link copied');
      expect(seen).toEqual([]);

      finishSecondWrite();
      await flushPromises();
      observer.disconnect();

      expect(seen).toEqual(['', 'Link copied']);
    });

    it('clears a compact confirmation when the button loses focus', async () => {
      stubClipboard(vi.fn().mockResolvedValue(undefined));
      const wrapper = mountShareLink({ compact: true });

      await wrapper.find('button').trigger('click');
      await flushPromises();
      await wrapper.find('button').trigger('blur');

      expect(status(wrapper).text()).toBe('');
    });

    it('keeps a compact copy failure when the button loses focus', async () => {
      stubClipboard(vi.fn().mockRejectedValue(domError('NotAllowedError')));
      const wrapper = mountShareLink({ compact: true });

      await wrapper.find('button').trigger('click');
      await flushPromises();
      await wrapper.find('button').trigger('blur');

      expect(status(wrapper).text()).toContain('Couldn\'t copy the link:');
      expect(status(wrapper).find('bdi').text()).toBe(URL);
    });

    it('marks a failed copy with the documented status hook class', async () => {
      stubClipboard(vi.fn().mockRejectedValue(domError('NotAllowedError')));
      const wrapper = mountShareLink({ compact: true });

      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(status(wrapper).classes()).toContain('ui-share-link__status--failed');

      stubClipboard(vi.fn().mockResolvedValue(undefined));
      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(status(wrapper).classes()).not.toContain('ui-share-link__status--failed');
    });

    it('renders markup in the url and title as text', async () => {
      const hostileUrl = 'https://x.example/<img src=x onerror=alert(1)>';
      const hostileTitle = '<b>x</b>';

      stubClipboard(vi.fn().mockRejectedValue(domError('NotAllowedError')));
      const failed = mountShareLink({ compact: true, url: hostileUrl, title: hostileTitle });
      await failed.find('button').trigger('click');
      await flushPromises();

      const bdi = status(failed).find('bdi');
      expect(bdi.text()).toBe(hostileUrl);
      expect(bdi.find('img').exists()).toBe(false);
      expect(failed.find('button').attributes('aria-label')).toBe('Copy link to <b>x</b>');

      stubClipboard(vi.fn().mockResolvedValue(undefined));
      const copied = mountShareLink({ compact: true, url: hostileUrl, title: hostileTitle });
      await copied.find('button').trigger('click');
      await flushPromises();

      expect(status(copied).text()).toBe('Link to <b>x</b> copied');
      expect(status(copied).find('b').exists()).toBe(false);
    });

    it('clears a compact confirmation when another share control is activated', async () => {
      stubClipboard(vi.fn().mockResolvedValue(undefined));
      const first = mountShareLink({ compact: true });
      const second = mountShareLink({ compact: true });

      await first.find('button').trigger('click');
      await flushPromises();
      await second.find('button').trigger('click');
      await flushPromises();

      expect(status(first).text()).toBe('');
      expect(status(second).text()).toBe(`Link to ${TITLE} copied`);
    });
  });

  describe('focus', () => {
    it.each([
      ['a resolved share', () => stubShare(vi.fn().mockResolvedValue(undefined))],
      ['a dismissed share', () => stubShare(vi.fn().mockRejectedValue(domError('AbortError')))],
      ['a fallback copy', () => {
        stubShare(vi.fn().mockRejectedValue(domError('NotAllowedError')));
        stubClipboard(vi.fn().mockResolvedValue(undefined));
      }],
    ])('stays on the button after %s', async (_label, arrange) => {
      arrange();
      const wrapper = mountShareLink();
      const button = wrapper.find('button').element as HTMLButtonElement;
      button.focus();

      await wrapper.find('button').trigger('click');
      await flushPromises();

      expect(document.activeElement).toBe(button);
    });
  });

  describe('status region', () => {
    it('is present, empty and outside the button before any activation', () => {
      const wrapper = mountShareLink();
      const region = status(wrapper);

      expect(region.exists()).toBe(true);
      expect(region.text()).toBe('');
      expect(region.attributes('aria-live')).toBe('polite');
      expect(region.attributes('aria-atomic')).toBe('true');
      expect(wrapper.find('button').element.contains(region.element)).toBe(false);
    });

    it('passes the caller\'s attributes to the button, not the root', () => {
      const wrapper = mount(ShareLink, {
        attachTo: document.body,
        props: { url: URL, title: TITLE, compact: true },
        attrs: { class: 'btn btn--icon' },
        global: { plugins: [[I18NextVue, { i18next }]] },
      });
      mounted.push(wrapper);

      expect(wrapper.find('button').classes()).toEqual(expect.arrayContaining(['btn', 'btn--icon']));
      expect(wrapper.find('.ui-share-link').classes()).not.toContain('btn');
    });
  });

  describe('side effects', () => {
    it('sends, stores and logs nothing on any share or copy path', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
      const xhrSpy = vi.spyOn(XMLHttpRequest.prototype, 'open');
      const beacon = vi.fn().mockReturnValue(true);
      Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
      const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const)
        .map(method => vi.spyOn(console, method));
      const before = {
        local: JSON.stringify({ ...localStorage }),
        session: JSON.stringify({ ...sessionStorage }),
        cookie: document.cookie,
      };

      // share falls back to a failed copy: exercises every path
      stubShare(vi.fn().mockRejectedValue(domError('NotAllowedError')));
      stubClipboard(vi.fn().mockRejectedValue(domError('NotAllowedError')));
      const shareWrapper = mountShareLink();
      await shareWrapper.find('button').trigger('click');
      await flushPromises();

      delete (navigator as unknown as Record<string, unknown>).share;
      stubClipboard(vi.fn().mockResolvedValue(undefined));
      const copyWrapper = mountShareLink();
      await copyWrapper.find('button').trigger('click');
      await flushPromises();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(xhrSpy).not.toHaveBeenCalled();
      expect(beacon).not.toHaveBeenCalled();
      consoleSpies.forEach(spy => expect(spy).not.toHaveBeenCalled());
      expect(JSON.stringify({ ...localStorage })).toBe(before.local);
      expect(JSON.stringify({ ...sessionStorage })).toBe(before.session);
      expect(document.cookie).toBe(before.cookie);
    });
  });
});
