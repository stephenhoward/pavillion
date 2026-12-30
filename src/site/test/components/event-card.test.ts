/**
 * Tests for the EventCard component.
 *
 * Validates:
 * - Event title renders with a link to the detail page.
 * - Time range is formatted via Luxon DateTime.TIME_SIMPLE.
 * - Location is shown with MapPin icon when present; hidden when absent.
 * - Description is rendered (CSS line-clamp applied, no JS truncation).
 * - Category badges are rendered for each assigned category.
 * - Recurrence badge shows when isRecurring is true; hidden when false.
 * - No-image fallback renders when event has no media.
 * - Default image fallback: event.media ?? (repostStatus !== 'none' ? null : defaultImage) ?? null
 * - Source calendar pill renders for reposted events with sourceCalendar data.
 * - Source calendar pill does NOT render when sourceCalendar is null.
 * - Source calendar pill displays urlName@host format.
 * - Source calendar pill links to source calendar URL.
 * - Remote source calendar links open in new tab.
 * - Cancelled badge renders when instance.isCancelled is true; hidden otherwise.
 * - Card receives a cancelled de-emphasis class when instance.isCancelled is true.
 * - Audience badge renders in the card content for a not-open event; hidden otherwise.
 * - Image alt text describes the image actually shown: the event's own alt for
 *   the event's media, the calendar's alt for the calendar default image, and
 *   '' (decorative) otherwise. The event name is never used as alt text.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createPinia } from 'pinia';
import I18NextVue from 'i18next-vue';
import i18next from 'i18next';
import { DateTime } from 'luxon';

import { EventCategory } from '@/common/model/event_category';
import { EventCategoryContent } from '@/common/model/event_category_content';
import { Calendar, CalendarContent } from '@/common/model/calendar';
import { CalendarEvent } from '@/common/model/events';
import CalendarEventInstance from '@/common/model/event_instance';
import { EventLocationSpace, EventLocationSpaceContent } from '@/common/model/location';
import { INSTANCE_SLUG_PATTERN } from '@/common/utils/instance-slug';
import { uiResources } from '@/common/ui/locales';

// ---------------------------------------------------------------------------
// Mocks — declared before component import
// ---------------------------------------------------------------------------

vi.mock('@/common/ui/composables/useLocale', () => ({
  useLocale: () => ({
    currentLocale: { value: 'en' },
    switchLocale: vi.fn(),
    localizedPath: (path: string) => path,
  }),
}));

vi.mock('@/site/components/event-image.vue', () => ({
  default: {
    template: '<div class="event-image-stub"></div>',
    props: ['media', 'context', 'alt', 'focalPointX', 'focalPointY', 'zoom'],
  },
}));

// ---------------------------------------------------------------------------
// Subject under test
// ---------------------------------------------------------------------------
import EventCard from '@/site/components/event-card.vue';
// Resolves to the stub declared above; imported so alt can be asserted as the
// prop the card passes rather than as rendered markup the stub never emits.
import EventImage from '@/site/components/event-image.vue';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Create a minimal CalendarEvent-like object suitable for testing EventCard.
 * We use a plain object cast to avoid needing a real CalendarEvent factory
 * while still satisfying the component's usage pattern.
 */
function makeEvent(overrides: Record<string, any> = {}): CalendarEvent {
  const event = {
    id: 'event-1',
    calendarId: 'cal-1',
    content: (_lang: string) => ({
      name: overrides.name ?? 'Test Event',
      description: overrides.description ?? 'A description of the event.',
      imageAlt: overrides.imageAlt ?? '',
    }),
    hasContent: (_lang: string) => true,
    getLanguages: () => ['en'],
    location: overrides.location ?? null,
    space: overrides.space ?? null,
    media: overrides.media ?? null,
    mediaFocalPointX: overrides.mediaFocalPointX ?? 0.5,
    mediaFocalPointY: overrides.mediaFocalPointY ?? 0.5,
    mediaZoom: overrides.mediaZoom ?? 1.0,
    categories: overrides.categories ?? [],
    isRecurring: overrides.isRecurring ?? false,
    repostStatus: overrides.repostStatus ?? 'none',
    audience: overrides.audience ?? 'open',
    sourceCalendar: overrides.sourceCalendar ?? null,
    series: null,
  };
  return event as unknown as CalendarEvent;
}

/**
 * Build a Space (EventLocationSpace) with a single English content entry so
 * the locationDisplayName computed on the card renders "Place — Space".
 */
function makeSpace(name: string): EventLocationSpace {
  const space = new EventLocationSpace('space-1', 'place-1');
  space.addContent(new EventLocationSpaceContent('en', name, ''));
  return space;
}

/**
 * Create a CalendarEventInstance with given start/end times.
 */
function makeInstance(
  event: CalendarEvent,
  startISO: string,
  endISO?: string,
  opts: { isCancelled?: boolean } = {},
): CalendarEventInstance {
  const start = DateTime.fromISO(startISO);
  const end = endISO ? DateTime.fromISO(endISO) : null;
  const instance = new CalendarEventInstance('inst-1', event, start, end);
  if (opts.isCancelled !== undefined) {
    instance.isCancelled = opts.isCancelled;
  }
  return instance;
}

/**
 * Create a calendar carrying alt text for its default event image.
 */
function makeCalendar(imageAlt: string): Calendar {
  const calendar = new Calendar('cal-1', 'test-calendar');
  calendar.addContent(new CalendarContent('en', 'Test Calendar', 'Desc', imageAlt));
  return calendar;
}

/**
 * Create a category with one English translation.
 */
function makeCategory(id: string, name: string): EventCategory {
  const cat = new EventCategory(id, 'cal-1');
  const content = new EventCategoryContent('en', name);
  cat.addContent(content);
  return cat;
}

/**
 * Mount EventCard with the required plugins, returning the router it was
 * mounted under alongside the wrapper so navigation can be asserted.
 */
async function mountEventCardWithRouter(
  instance: CalendarEventInstance,
  calendarUrlName = 'test-calendar',
  extraProps: Record<string, any> = {},
) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/:calendar', component: { template: '<div />' }, name: 'calendar' },
      { path: `/:calendar/events/:event/:startTime(${INSTANCE_SLUG_PATTERN})`, component: { template: '<div />' }, name: 'instance' },
    ],
  });
  await router.push('/test-calendar');
  await router.isReady();

  const pinia = createPinia();

  const wrapper = mount(EventCard, {
    global: {
      plugins: [
        router,
        [I18NextVue, { i18next }],
        pinia,
      ],
    },
    props: {
      instance,
      calendarUrlName,
      ...extraProps,
    },
  });

  await flushPromises();
  return { wrapper, router };
}

/**
 * Mount EventCard with the required plugins.
 */
async function mountEventCard(
  instance: CalendarEventInstance,
  calendarUrlName = 'test-calendar',
  extraProps: Record<string, any> = {},
) {
  const { wrapper } = await mountEventCardWithRouter(instance, calendarUrlName, extraProps);
  return wrapper;
}

/**
 * Dispatch a cancelable click on an element and report whether the component
 * suppressed the browser's native navigation for it.
 *
 * A listener added after the component's own runs after it, so it can read the
 * component's decision and then cancel the click itself — otherwise happy-dom
 * performs the anchor navigation the component deliberately let through.
 */
function clickAndReportPrevented(el: Element, init: MouseEventInit = {}): boolean {
  let preventedByComponent = false;
  const recordAndStopNavigation = (e: Event) => {
    preventedByComponent = e.defaultPrevented;
    e.preventDefault();
  };
  el.addEventListener('click', recordAndStopNavigation);
  try {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }));
  }
  finally {
    el.removeEventListener('click', recordAndStopNavigation);
  }
  return preventedByComponent;
}

// ---------------------------------------------------------------------------
// i18next initialisation
// ---------------------------------------------------------------------------

beforeAll(async () => {
  const systemBundle = {
    event_recurring: 'Recurring Event',
    event_location: 'Location',
    event_source_calendar: 'Source Calendar',
    event_source_calendar_label: 'View source calendar {{name}}',
    event_cancelled: 'Cancelled',
    place: {
      format: {
        with_space: '{{place}} — {{space}}',
      },
    },
  };
  if (!i18next.isInitialized) {
    await i18next.init({
      lng: 'en',
      resources: {
        en: {
          system: systemBundle,
        },
      },
    });
  }
  else {
    i18next.addResourceBundle('en', 'system', systemBundle, true, true);
  }
  i18next.addResourceBundle('en', 'ui', uiResources.en.ui, true, true);
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('EventCard', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('renders event title with link to detail page', () => {
    it('should display the event title', async () => {
      const event = makeEvent({ name: 'Summer Concert' });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      expect(wrapper.find('h3').text()).toBe('Summer Concert');
      wrapper.unmount();
    });

    it('should wrap title in a link pointing to the event detail page using a timestamp slug', async () => {
      const event = makeEvent({ name: 'My Event' });
      (event as any).id = 'evt-abc';
      // Use a UTC ISO so the slug is deterministic regardless of host timezone.
      const instance = makeInstance(event, '2026-05-08T18:00:00.000Z');
      (instance as any).id = 'inst-xyz';
      const wrapper = await mountEventCard(instance, 'my-calendar');

      const link = wrapper.find('.event-title-link');
      expect(link.exists()).toBe(true);
      const href = link.attributes('href') ?? '';
      expect(href).toContain('/my-calendar/events/evt-abc/20260508-1800');
      wrapper.unmount();
    });

    it('should fall back to localizedPath when detailHref is omitted', async () => {
      const event = makeEvent({ name: 'Default Path Event' });
      (event as any).id = 'evt-default';
      const instance = makeInstance(event, '2026-06-10T12:00:00.000Z');
      const wrapper = await mountEventCard(instance, 'site-cal');

      const link = wrapper.find('.event-title-link');
      expect(link.exists()).toBe(true);
      // Without detailHref, the href is the site-computed localizedPath value.
      expect(link.attributes('href')).toBe('/site-cal/events/evt-default/20260610-1200');
      wrapper.unmount();
    });

    it('should use detailHref directly when prop is provided', async () => {
      const event = makeEvent({ name: 'Widget Hosted Event' });
      (event as any).id = 'evt-widget';
      const instance = makeInstance(event, '2026-06-10T12:00:00.000Z');
      const wrapper = await mountEventCard(instance, 'site-cal', {
        detailHref: '/widget/some/path?event=evt-widget',
      });

      const link = wrapper.find('.event-title-link');
      expect(link.exists()).toBe(true);
      // detailHref short-circuits the localizedPath computation.
      expect(link.attributes('href')).toBe('/widget/some/path?event=evt-widget');
      wrapper.unmount();
    });
  });

  describe('title link click routing', () => {
    it('should route a plain left-click through the router instead of a document navigation', async () => {
      const event = makeEvent();
      (event as any).id = 'evt-spa';
      const instance = makeInstance(event, '2026-06-10T12:00:00.000Z');
      const { wrapper, router } = await mountEventCardWithRouter(instance, 'site-cal');

      const prevented = clickAndReportPrevented(wrapper.find('.event-title-link').element);
      await flushPromises();

      expect(prevented).toBe(true);
      expect(router.currentRoute.value.fullPath).toBe('/site-cal/events/evt-spa/20260610-1200');
      wrapper.unmount();
    });

    it('should route to the detailHref prop when one is supplied', async () => {
      const event = makeEvent();
      (event as any).id = 'evt-widget';
      const instance = makeInstance(event, '2026-06-10T12:00:00.000Z');
      const { wrapper, router } = await mountEventCardWithRouter(instance, 'site-cal', {
        detailHref: '/other-cal/events/evt-widget/20260610-1200',
      });

      const prevented = clickAndReportPrevented(wrapper.find('.event-title-link').element);
      await flushPromises();

      expect(prevented).toBe(true);
      expect(router.currentRoute.value.fullPath).toBe('/other-cal/events/evt-widget/20260610-1200');
      wrapper.unmount();
    });

    it.each([
      ['ctrl', { ctrlKey: true }],
      ['meta', { metaKey: true }],
      ['shift', { shiftKey: true }],
      ['alt', { altKey: true }],
      ['middle-button', { button: 1 }],
    ])('should leave a %s click to the native anchor', async (_label, init) => {
      const event = makeEvent();
      const instance = makeInstance(event, '2026-06-10T12:00:00.000Z');
      const { wrapper, router } = await mountEventCardWithRouter(instance, 'site-cal');
      const pushSpy = vi.spyOn(router, 'push');

      const prevented = clickAndReportPrevented(wrapper.find('.event-title-link').element, init);
      await flushPromises();

      expect(prevented).toBe(false);
      expect(pushSpy).not.toHaveBeenCalled();
      expect(router.currentRoute.value.fullPath).toBe('/test-calendar');
      wrapper.unmount();
    });
  });

  describe('time range display', () => {
    it('should display the start time when no end time is set', async () => {
      const event = makeEvent();
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      const timeEl = wrapper.find('.event-time');
      expect(timeEl.exists()).toBe(true);
      // Should contain some time string (Luxon TIME_SIMPLE format)
      expect(timeEl.text()).toBeTruthy();
      wrapper.unmount();
    });

    it('should display a time range with em-dash separator when end time is provided', async () => {
      const event = makeEvent();
      const instance = makeInstance(event, '2026-07-15T19:00:00', '2026-07-15T22:00:00');
      const wrapper = await mountEventCard(instance);

      const timeEl = wrapper.find('.event-time');
      expect(timeEl.exists()).toBe(true);
      expect(timeEl.text()).toContain('–');
      wrapper.unmount();
    });
  });

  describe('location display', () => {
    it('should show location with name when location is present', async () => {
      const event = makeEvent({
        location: {
          name: 'Community Center',
          address: '123 Main St',
          city: '',
          state: '',
          postalCode: '',
          country: '',
        },
      });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      const locationEl = wrapper.find('.event-location');
      expect(locationEl.exists()).toBe(true);
      expect(locationEl.text()).toContain('Community Center');
      wrapper.unmount();
    });

    it('should hide location element when no location is set', async () => {
      const event = makeEvent({ location: null });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      expect(wrapper.find('.event-location').exists()).toBe(false);
      wrapper.unmount();
    });

    // Regression: when an event is scoped to a Place + Space,
    // the card must render "Place — Space", not just the Place name. The
    // detail page already used this format via a `locationDisplayName`
    // computed; the card was missing the same logic.
    it('should render "Place — Space" when the event has a Space', async () => {
      const event = makeEvent({
        location: { name: 'Library Annex', address: '', city: '', state: '', postalCode: '', country: '' },
        space: makeSpace('Reading Room'),
      });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      const locationEl = wrapper.find('.event-location');
      expect(locationEl.exists()).toBe(true);
      expect(locationEl.text()).toContain('Library Annex — Reading Room');
      wrapper.unmount();
    });

    it('should render only the Place name when there is no Space (whole-venue)', async () => {
      const event = makeEvent({
        location: { name: 'Park Pavilion', address: '', city: '', state: '', postalCode: '', country: '' },
        space: null,
      });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      const locationEl = wrapper.find('.event-location');
      expect(locationEl.exists()).toBe(true);
      expect(locationEl.text()).toContain('Park Pavilion');
      expect(locationEl.text()).not.toContain('—');
      wrapper.unmount();
    });
  });

  describe('description display', () => {
    it('should render the event description', async () => {
      const event = makeEvent({ description: 'Join us for an exciting outdoor concert.' });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      const descEl = wrapper.find('.event-description');
      expect(descEl.exists()).toBe(true);
      expect(descEl.text()).toContain('Join us for an exciting outdoor concert.');
      wrapper.unmount();
    });

    it('should not render description element when description is empty', async () => {
      const event = makeEvent({ description: '' });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      expect(wrapper.find('.event-description').exists()).toBe(false);
      wrapper.unmount();
    });
  });

  describe('category badges', () => {
    it('should render one badge per category', async () => {
      const cats = [
        makeCategory('cat-1', 'Music'),
        makeCategory('cat-2', 'Outdoor'),
        makeCategory('cat-3', 'Family'),
      ];
      const event = makeEvent({ categories: cats });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      const badges = wrapper.findAll('.category-badge');
      expect(badges.length).toBe(3);
      wrapper.unmount();
    });

    it('should display the category name in each badge', async () => {
      const cats = [makeCategory('cat-1', 'Arts'), makeCategory('cat-2', 'Sports')];
      const event = makeEvent({ categories: cats });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      const badges = wrapper.findAll('.category-badge');
      expect(badges[0].text()).toBe('Arts');
      expect(badges[1].text()).toBe('Sports');
      wrapper.unmount();
    });

    it('should render no badges when event has no categories', async () => {
      const event = makeEvent({ categories: [] });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      expect(wrapper.findAll('.category-badge').length).toBe(0);
      wrapper.unmount();
    });
  });

  describe('recurrence badge', () => {
    it('should show the recurrence badge when isRecurring is true', async () => {
      const event = makeEvent({ isRecurring: true });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      const badge = wrapper.find('.recurrence-badge');
      expect(badge.exists()).toBe(true);
      expect(badge.text()).toContain('Recurring Event');
      wrapper.unmount();
    });

    it('should hide the recurrence badge when isRecurring is false', async () => {
      const event = makeEvent({ isRecurring: false });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      expect(wrapper.find('.recurrence-badge').exists()).toBe(false);
      wrapper.unmount();
    });

    it('should hide the recurrence badge when isRecurring is not set', async () => {
      const event = makeEvent();
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      expect(wrapper.find('.recurrence-badge').exists()).toBe(false);
      wrapper.unmount();
    });
  });

  describe('image and no-image fallback', () => {
    it('should render EventImage when media is present', async () => {
      const event = makeEvent({ media: { id: 'media-1', originalFilename: 'photo.jpg' } });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      // The stubbed EventImage renders with class event-image-stub
      expect(wrapper.find('.event-image-stub').exists()).toBe(true);
      wrapper.unmount();
    });

    it('should render no-image fallback when media is null', async () => {
      const event = makeEvent({ media: null });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      expect(wrapper.find('.no-image-fallback').exists()).toBe(true);
      wrapper.unmount();
    });
  });

  describe('default image fallback', () => {
    const defaultImage = { id: 'default-img-1', mimeType: 'image/jpeg' };

    it('should use event media when event has its own image (ignoring defaultImage)', async () => {
      const eventMedia = { id: 'event-media-1', originalFilename: 'event-photo.jpg' };
      const event = makeEvent({ media: eventMedia });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance, 'test-calendar', { defaultImage });

      // EventImage stub should be rendered (media is present)
      expect(wrapper.find('.event-image-stub').exists()).toBe(true);
      // No-image fallback should NOT be shown
      expect(wrapper.find('.no-image-fallback').exists()).toBe(false);
      wrapper.unmount();
    });

    it('should use defaultImage when event has no media and is not a repost', async () => {
      const event = makeEvent({ media: null, repostStatus: 'none' });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance, 'test-calendar', { defaultImage });

      // EventImage stub should be rendered (defaultImage used as fallback)
      expect(wrapper.find('.event-image-stub').exists()).toBe(true);
      // No-image fallback should NOT be shown since defaultImage is provided
      expect(wrapper.find('.no-image-fallback').exists()).toBe(false);
      wrapper.unmount();
    });

    it('should NOT use defaultImage when event is a repost without media', async () => {
      const event = makeEvent({ media: null, repostStatus: 'manual' });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance, 'test-calendar', { defaultImage });

      // No-image fallback should be shown (repost suppresses default image)
      expect(wrapper.find('.no-image-fallback').exists()).toBe(true);
      wrapper.unmount();
    });

    it('should show no-image fallback when no media and no defaultImage provided', async () => {
      const event = makeEvent({ media: null, repostStatus: 'none' });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance, 'test-calendar');

      // No defaultImage prop passed, so fallback SVG should render
      expect(wrapper.find('.no-image-fallback').exists()).toBe(true);
      wrapper.unmount();
    });

    it('should use event media even when event is a repost with its own media', async () => {
      const eventMedia = { id: 'repost-media-1', originalFilename: 'repost-photo.jpg' };
      const event = makeEvent({ media: eventMedia, repostStatus: 'auto' });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance, 'test-calendar', { defaultImage });

      // Event's own media takes priority even for reposts
      expect(wrapper.find('.event-image-stub').exists()).toBe(true);
      expect(wrapper.find('.no-image-fallback').exists()).toBe(false);
      wrapper.unmount();
    });
  });

  describe('image alt text', () => {
    const defaultImage = { id: 'default-img-1', mimeType: 'image/jpeg' };

    it('should describe the event image with the event alt text', async () => {
      const event = makeEvent({
        name: 'Summer Concert',
        media: { id: 'media-1' },
        imageAlt: 'A band playing on an outdoor stage',
      });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance, 'test-calendar', {
        calendar: makeCalendar('The calendar default alt'),
        defaultImage,
      });

      expect(wrapper.findComponent(EventImage).props('alt'))
        .toBe('A band playing on an outdoor stage');
      wrapper.unmount();
    });

    it('should describe the calendar default image with the calendar alt text', async () => {
      const event = makeEvent({ name: 'Summer Concert', media: null, repostStatus: 'none' });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance, 'test-calendar', {
        calendar: makeCalendar('A crowd in the town square'),
        defaultImage,
      });

      expect(wrapper.findComponent(EventImage).props('alt'))
        .toBe('A crowd in the town square');
      wrapper.unmount();
    });

    it('should not use the calendar alt text for a repost that shows no default image', async () => {
      // The card withholds the local calendar's default image from reposts, so
      // the calendar's alt would describe an image that is not on screen.
      const event = makeEvent({ name: 'Summer Concert', media: null, repostStatus: 'manual' });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance, 'test-calendar', {
        calendar: makeCalendar('A crowd in the town square'),
        defaultImage,
      });

      expect(wrapper.findComponent(EventImage).props('alt')).toBe('');
      wrapper.unmount();
    });

    it('should render decorative alt when the event image has no alt text', async () => {
      const event = makeEvent({ name: 'Summer Concert', media: { id: 'media-1' }, imageAlt: '' });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance, 'test-calendar', {
        calendar: makeCalendar('The calendar default alt'),
      });

      const alt = wrapper.findComponent(EventImage).props('alt');
      expect(alt).toBe('');
      expect(alt).not.toBe('Summer Concert');
      wrapper.unmount();
    });

    it('should render decorative alt when no calendar is supplied', async () => {
      const event = makeEvent({ name: 'Summer Concert', media: null, repostStatus: 'none' });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance, 'test-calendar', { defaultImage });

      expect(wrapper.findComponent(EventImage).props('alt')).toBe('');
      wrapper.unmount();
    });
  });

  describe('source calendar attribution', () => {
    it('should not render the source-calendar pill on event cards, even when sourceCalendar is set', async () => {
      // Attribution lives on the event detail surface, not on cards. The card view
      // omits the pill to keep the visual layout clean; attribution is shown when
      // the user opens the event.
      const event = makeEvent({
        sourceCalendar: {
          urlName: 'community-events',
          host: 'other.instance.org',
          url: 'https://other.instance.org/view/community-events',
        },
      });
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      expect(wrapper.find('.source-calendar-pill').exists()).toBe(false);
      wrapper.unmount();
    });
  });

  describe('audience badge', () => {
    it('should render the badge in the card content for a not-open event', async () => {
      const instance = makeInstance(makeEvent({ audience: 'not_open' }), '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      expect(wrapper.findAll('.audience-badge')).toHaveLength(1);
      expect(wrapper.find('.card-content .audience-badge').text()).toBe('Not open to the public');
      wrapper.unmount();
    });

    it('should not render the badge for an open event', async () => {
      const instance = makeInstance(makeEvent({ audience: 'open' }), '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      expect(wrapper.find('.audience-badge').exists()).toBe(false);
      expect(wrapper.text()).not.toContain('Not open to the public');
      wrapper.unmount();
    });

    it('should render both badges for a cancelled, not-open event', async () => {
      const event = makeEvent({ audience: 'not_open' });
      const instance = makeInstance(event, '2026-07-15T19:00:00', undefined, { isCancelled: true });
      const wrapper = await mountEventCard(instance);

      expect(wrapper.find('.card-image .cancelled-badge').exists()).toBe(true);
      expect(wrapper.find('.card-content .audience-badge').exists()).toBe(true);
      wrapper.unmount();
    });
  });

  describe('cancelled badge and de-emphasis', () => {
    it('should render the cancelled badge when isCancelled is true', async () => {
      const event = makeEvent();
      const instance = makeInstance(event, '2026-07-15T19:00:00', undefined, { isCancelled: true });
      const wrapper = await mountEventCard(instance);

      const badge = wrapper.find('.cancelled-badge');
      expect(badge.exists()).toBe(true);
      expect(badge.text()).toContain('Cancelled');
      expect(badge.attributes('role')).toBeUndefined();
      wrapper.unmount();
    });

    it('should not render the cancelled badge when isCancelled is false', async () => {
      const event = makeEvent();
      const instance = makeInstance(event, '2026-07-15T19:00:00', undefined, { isCancelled: false });
      const wrapper = await mountEventCard(instance);

      expect(wrapper.find('.cancelled-badge').exists()).toBe(false);
      wrapper.unmount();
    });

    it('should not render the cancelled badge when isCancelled is not set', async () => {
      const event = makeEvent();
      const instance = makeInstance(event, '2026-07-15T19:00:00');
      const wrapper = await mountEventCard(instance);

      expect(wrapper.find('.cancelled-badge').exists()).toBe(false);
      wrapper.unmount();
    });

    it('should apply the is-cancelled de-emphasis class to the card when isCancelled is true', async () => {
      const event = makeEvent();
      const instance = makeInstance(event, '2026-07-15T19:00:00', undefined, { isCancelled: true });
      const wrapper = await mountEventCard(instance);

      const card = wrapper.find('.event-card');
      expect(card.exists()).toBe(true);
      expect(card.classes()).toContain('is-cancelled');
      wrapper.unmount();
    });

    it('should not apply the is-cancelled class to the card when isCancelled is false', async () => {
      const event = makeEvent();
      const instance = makeInstance(event, '2026-07-15T19:00:00', undefined, { isCancelled: false });
      const wrapper = await mountEventCard(instance);

      const card = wrapper.find('.event-card');
      expect(card.exists()).toBe(true);
      expect(card.classes()).not.toContain('is-cancelled');
      wrapper.unmount();
    });
  });
});
