import { createRouter, createWebHistory, type RouteRecordRaw, type RouterScrollBehavior } from 'vue-router';
import { INSTANCE_SLUG_PATTERN } from '@/common/utils/instance-slug';
import { useWidgetStore } from './stores/widgetStore';
import WidgetContainer from './components/widget-container.vue';
import EventDetailOverlay from './components/event-detail-overlay.vue';

const routes: RouteRecordRaw[] = [
  {
    path: '/widget/:urlName',
    name: 'widget-calendar',
    component: WidgetContainer,
  },
  {
    path: `/widget/:urlName/events/:eventId/:startTime(${INSTANCE_SLUG_PATTERN})?`,
    name: 'widget-event-detail',
    component: EventDetailOverlay,
  },
];

/**
 * Calendars whose config load found their cover ended. Kept per calendar
 * because the load and the navigation that shows its outcome are separate
 * steps, and a calendar already loaded is not fetched again.
 */
const coverEndedUrlNames = new Set<string>();

/**
 * Whether a widget endpoint response says the calendar's cover has ended.
 *
 * Both the status and the `errorName` must match: a server that could not read
 * the cover answers 500, and that must never hide a calendar.
 *
 * @param response - Response from the widget calendar endpoint
 * @returns True only for a 402 naming SubscriptionRequiredError
 */
async function isCoverEndedResponse(response: Response): Promise<boolean> {
  if (response.status !== 402) {
    return false;
  }
  const body = await response.json();
  return body?.errorName === 'SubscriptionRequiredError';
}

/**
 * Load the calendar's widget display config (view/accentColor/colorMode)
 * into the store, once per calendar.
 *
 * Runs from a router guard rather than a component hook because the guard
 * holds navigation until it resolves: every route — including a direct entry
 * to event detail, which never mounts widget-container.vue — renders with the
 * calendar's configured theme and accent rather than the defaults.
 *
 * Server config is authoritative; admin-preview URL params are applied AFTER
 * it so they take precedence (see `widgetStore.parseConfig`). A failed fetch
 * falls back to defaults and still lets the navigation through, as does ended
 * cover, which is recorded in `coverEndedUrlNames` for afterEach to apply.
 *
 * @param urlName - Calendar URL name from the route
 */
async function loadWidgetConfig(urlName: string): Promise<void> {
  const store = useWidgetStore();
  if (store.configLoadedForUrlName === urlName) {
    return;
  }

  coverEndedUrlNames.delete(urlName);
  try {
    const response = await fetch(`/api/widget/v1/calendars/${encodeURIComponent(urlName)}`, {
      credentials: 'omit',
      headers: { 'Accept': 'application/json' },
    });
    if (response.ok) {
      const data = await response.json();
      store.applyServerConfig(data.widgetConfig);
    }
    else {
      store.applyServerConfig(null);
      if (await isCoverEndedResponse(response)) {
        coverEndedUrlNames.add(urlName);
      }
    }
  }
  catch (err) {
    console.warn('[widget-router] Failed to load widget config from server, using defaults.', err);
    store.applyServerConfig(null);
  }

  store.parseConfig(new URLSearchParams(window.location.search));
  store.setConfigLoadedForUrlName(urlName);
}

/**
 * Where the widget's window scroll lands after an in-widget navigation.
 *
 * Without this, opening an event from partway down the list leaves the detail
 * at the same scroll offset, with its title and Back link off-screen. The rule
 * matches the site's (`siteScrollBehavior` in src/site/routes.ts):
 *
 * - Back/forward restores the position the browser saved for that entry.
 * - Arriving at a different view (list → detail) starts at the top.
 * - Staying on the same view (filter or date changes rewriting the query)
 *   keeps the reader's place.
 *
 * This covers a widget loaded directly, where its own window scrolls. Embedded
 * in an iframe that resizes to its content, the widget window never scrolls
 * and the host page owns scrolling; that case is handled separately.
 *
 * @returns The saved position, the top of the page, or false to leave scroll alone
 */
export const widgetScrollBehavior: RouterScrollBehavior = (to, from, savedPosition) => {
  if (savedPosition) {
    return savedPosition;
  }

  const toView = to.matched[0]?.components?.default;
  const fromView = from.matched[0]?.components?.default;
  if (toView !== fromView) {
    return { top: 0 };
  }

  return false;
};

const router = createRouter({
  history: createWebHistory(),
  routes,
  scrollBehavior: widgetScrollBehavior,
});

router.beforeEach(async (to) => {
  if (typeof to.params.urlName !== 'string') {
    return;
  }

  useWidgetStore().setCalendarUrlName(to.params.urlName);
  await loadWidgetConfig(to.params.urlName);
});

// Show or clear the cover-ended notice for the calendar just arrived at. Done
// here, not in the guard above: while the guard runs the current route is still
// the previous calendar's, so clearing the flag there would mount that
// calendar's view and request its events. Here the route has changed and
// nothing has rendered yet.
//
// Remember the list's query whenever the visitor leaves it for event detail,
// so the detail's Back button can restore the same filters and date range.
// Done here rather than in each view's click handler because the list, week
// and month views all reach detail by different means (the list through the
// shared site event card), and this is the one place all of them pass.
// The recorded query belongs to one calendar, so it is dropped whenever
// navigation moves to another; Back must never apply one calendar's filters
// to another calendar's list.
router.afterEach((to, from, failure) => {
  if (failure) {
    return;
  }
  const store = useWidgetStore();
  const { urlName } = to.params;
  store.setCoverEnded(typeof urlName === 'string' && coverEndedUrlNames.has(urlName));
  if (from.params.urlName !== to.params.urlName) {
    store.clearLastListQuery();
    return;
  }
  if (from.name === 'widget-calendar' && to.name === 'widget-event-detail') {
    store.setLastListQuery(from.query);
  }
});

export default router;
