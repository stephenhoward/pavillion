import { afterEach, describe, it, expect } from 'vitest';
import { defineComponent } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { VueWrapper } from '@vue/test-utils';
import AudienceRadioGroup from '@/client/components/common/audience-radio-group.vue';
import type { EventAudience } from '@/common/model/events';
import { mountComponent } from '@/client/test/lib/vue';

const HELP_LINE = "Still shown on your calendar. Community calendars on Pavillion won't pick it up automatically; some other services may still list it.";

let wrapper: VueWrapper<any> | null = null;

const mountInRouter = (component: any, props: Record<string, any> = {}) => {
  const router = createRouter({ history: createMemoryHistory(), routes: [] });
  wrapper = mountComponent(component, router, { props });
  return wrapper;
};

const mountGroup = (modelValue: EventAudience, props: Record<string, any> = {}) =>
  mountInRouter(AudienceRadioGroup, {
    modelValue,
    legend: 'Who can attend?',
    headingClass: 'section-header',
    ...props,
  });

const radio = (group: VueWrapper<any>, value: EventAudience) =>
  group.find<HTMLInputElement>(`input[type="radio"][value="${value}"]`);

describe('AudienceRadioGroup', () => {
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it('asks the question once, as a heading inside the legend', () => {
    const group = mountGroup('open');

    const heading = group.find('fieldset > legend > h2');
    expect(heading.text()).toBe('Who can attend?');
    expect(heading.classes()).toContain('section-header');
    expect(group.text().split('Who can attend?')).toHaveLength(2);
  });

  it('offers the two options, each labelled', () => {
    const group = mountGroup('open');

    const labels = group.findAll('input[type="radio"]').map(input =>
      group.find(`label[for="${input.attributes('id')}"]`).text());
    expect(labels).toEqual(['Open to the public', 'Not open to the public']);
  });

  it.each<EventAudience>(['open', 'not_open'])('checks only the option matching the model value %s', (value) => {
    const group = mountGroup(value);

    expect(radio(group, 'open').element.checked).toBe(value === 'open');
    expect(radio(group, 'not_open').element.checked).toBe(value === 'not_open');
  });

  it('emits the chosen audience', async () => {
    const group = mountGroup('open');

    await radio(group, 'not_open').setValue();

    expect(group.emitted('update:modelValue')).toEqual([['not_open']]);
  });

  it.each<EventAudience>(['open', 'not_open'])('shows the exact help line under the second option only when the value is %s', (value) => {
    const group = mountGroup(value);

    const helpLines = group.findAll('.field-help');
    expect(helpLines).toHaveLength(1);
    expect(helpLines[0].text()).toBe(HELP_LINE);
    expect(radio(group, 'not_open').attributes('aria-describedby')).toBe(helpLines[0].attributes('id'));
    expect(radio(group, 'open').attributes('aria-describedby')).toBeUndefined();
    expect(helpLines[0].element.closest('label')).toBeNull();
  });

  it('keeps names and ids unique when two groups share a page', () => {
    const page = mountInRouter(defineComponent({
      components: { AudienceRadioGroup },
      template: `
        <div>
          <AudienceRadioGroup model-value="open" legend="First" heading-class="a" />
          <AudienceRadioGroup model-value="not_open" legend="Second" heading-class="b" />
        </div>
      `,
    }));

    const names = page.findAll('fieldset').map(group =>
      new Set(group.findAll('input').map(input => input.attributes('name'))));
    expect(names.map(set => set.size)).toEqual([1, 1]);
    expect([...names[0]][0]).not.toBe([...names[1]][0]);

    const ids = page.findAll('[id]').map(element => element.attributes('id'));
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
  });
});
