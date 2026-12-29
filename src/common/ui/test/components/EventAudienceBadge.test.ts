/**
 * Tests for the shared EventAudienceBadge: the label saying an event is not
 * open to the public. Colours are verified in each app, not here, because the
 * test DOM does not resolve custom properties.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { readFileSync } from 'fs';
import path from 'path';
import i18next from 'i18next';
import I18NextVue from 'i18next-vue';

import EventAudienceBadge from '@/common/ui/components/EventAudienceBadge.vue';
import { uiResources } from '@/common/ui/locales';
import type { EventAudience } from '@/common/model/events';

const COMPONENT_PATH = path.join(process.cwd(), 'src/common/ui/components/EventAudienceBadge.vue');

function mountBadge(audience: EventAudience, attrs: Record<string, string> = {}) {
  return mount(EventAudienceBadge, {
    props: { audience },
    attrs,
    global: { plugins: [[I18NextVue, { i18next }]] },
  });
}

describe('EventAudienceBadge', () => {
  beforeAll(async () => {
    if (!i18next.isInitialized) {
      await i18next.init({ lng: 'en', fallbackLng: 'en', resources: {} });
    }
    for (const [lang, bundles] of Object.entries(uiResources)) {
      i18next.addResourceBundle(lang, 'ui', bundles.ui, true, true);
    }
    await i18next.changeLanguage('en');
  });

  afterEach(async () => {
    await i18next.changeLanguage('en');
  });

  it.each([
    ['en', 'Not open to the public'],
    ['es', 'No abierto al público'],
    ['fr', 'Non ouvert au public'],
  ])('labels a not-open event in %s', async (lang, label) => {
    await i18next.changeLanguage(lang);

    expect(mountBadge('not_open').text()).toBe(label);
  });

  it('renders nothing for an open event', () => {
    const wrapper = mountBadge('open');

    expect(wrapper.find('*').exists()).toBe(false);
    expect(wrapper.text()).toBe('');
  });

  it('is static text with no role or tooltip', () => {
    const wrapper = mountBadge('not_open');

    expect(wrapper.attributes('role')).toBeUndefined();
    expect(wrapper.attributes('title')).toBeUndefined();
    expect(wrapper.attributes('aria-live')).toBeUndefined();
  });

  it('puts an id passed by the parent on its root, for aria-describedby', () => {
    expect(mountBadge('not_open', { id: 'audience-1' }).attributes('id')).toBe('audience-1');
  });

  it('reads only its three neutral shared tokens and stays in normal flow', () => {
    const source = readFileSync(COMPONENT_PATH, 'utf-8');
    const style = source.slice(source.indexOf('<style'));
    const tokens = [...style.matchAll(/var\((--pav-[\w-]+)/g)].map(match => match[1]);

    expect([...new Set(tokens)].sort()).toEqual([
      '--pav-border-medium',
      '--pav-surface-tertiary',
      '--pav-text-secondary',
    ]);
    expect(style).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    expect(style).not.toMatch(/position:/);
  });
});
