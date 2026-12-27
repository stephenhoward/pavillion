import { ref, nextTick, onScopeDispose } from 'vue';
import type { Router, RouteLocationNormalized } from 'vue-router';
import { CalendarEvent } from '@/common/model/events';

/**
 * Composable for tracking unsaved changes and handling navigation guards
 * Manages dirty state, snapshots, and confirmation dialogs when leaving a form with unsaved data
 */
export function useUnsavedChanges() {
  const isDirty = ref(false);
  const snapshotReady = ref(false);
  const showUnsavedChangesDialog = ref(false);
  const originalEventSnapshot = ref<string | null>(null);
  // Navigation handleBack held back; confirmLeave runs it.
  const pendingNavigation = ref<(() => void) | null>(null);
  // Resolver for the route guard's promise; vue-router is waiting on it.
  let resolvePendingGuard: ((leave: boolean) => void) | null = null;

  /**
   * Create a snapshot of the current event state for comparison
   * Uses _content (Record) from the TranslatedModel base class
   */
  const createEventSnapshot = (
    event: CalendarEvent | null,
    selectedCategories: string[],
    mediaId: string | null,
  ) => {
    if (!event) return null;

    // Get content from _content Record and convert to a sorted array for consistent comparison
    const contentEntries = event._content
      ? Object.entries(event._content).sort(([a], [b]) => a.localeCompare(b)).map(([lang, c]) => ({
        language: lang,
        name: c.name || '',
        description: c.description || '',
      }))
      : [];

    // Create a serializable snapshot of the event data
    return JSON.stringify({
      calendarId: event.calendarId,
      audience: event.audience,
      contents: contentEntries,
      location: event.location ? {
        name: event.location.name || '',
        address: event.location.address || '',
        city: event.location.city || '',
        state: event.location.state || '',
        postalCode: event.location.postalCode || '',
      } : {},
      schedules: event.schedules?.map(s => ({
        startDate: s.startDate,
        endDate: s.endDate,
        allDay: s.allDay,
        rrule: s.rrule,
      })) || [],
      categories: [...selectedCategories].sort(),
      mediaId: mediaId,
    });
  };

  /**
   * Initialize the original snapshot for dirty state tracking
   * Call this after the component has mounted and rendered
   */
  const initializeSnapshot = async (
    event: CalendarEvent | null,
    selectedCategories: string[],
    mediaId: string | null,
  ) => {
    // Wait for the next tick(s) to ensure the template has rendered
    // and any v-model bindings have initialized the content
    await nextTick();
    await nextTick();
    await nextTick();

    // Now take the snapshot - this captures the state after template rendering
    originalEventSnapshot.value = createEventSnapshot(event, selectedCategories, mediaId);
    snapshotReady.value = true;
  };

  /**
   * Reset the snapshot to current state (e.g., after save)
   */
  const resetSnapshot = (
    event: CalendarEvent | null,
    selectedCategories: string[],
    mediaId: string | null,
  ) => {
    originalEventSnapshot.value = createEventSnapshot(event, selectedCategories, mediaId);
    isDirty.value = false;
  };

  /**
   * Check if the current event state differs from the original snapshot
   */
  const checkDirtyState = (
    event: CalendarEvent | null,
    selectedCategories: string[],
    mediaId: string | null,
  ) => {
    if (!originalEventSnapshot.value || !event || !snapshotReady.value) {
      return false;
    }

    const currentSnapshot = createEventSnapshot(event, selectedCategories, mediaId);
    return currentSnapshot !== originalEventSnapshot.value;
  };

  /**
   * Handle back button navigation with unsaved changes check
   */
  const handleBack = (router: Router) => {
    if (isDirty.value) {
      // Show confirmation dialog
      showUnsavedChangesDialog.value = true;
      pendingNavigation.value = () => {
        if (window.history.length > 1) {
          router.back();
        }
        else {
          // 'calendars' is the bare /calendar route, which resolves to the current calendar.
          router.push({ name: 'calendars' });
        }
      };
    }
    else {
      // Navigate back directly
      if (window.history.length > 1) {
        router.back();
      }
      else {
        router.push({ name: 'calendars' });
      }
    }
  };

  /**
   * Answer the route guard's pending promise, if there is one
   * @returns Whether a guard was waiting
   */
  const settlePendingGuard = (leave: boolean): boolean => {
    const resolve = resolvePendingGuard;
    resolvePendingGuard = null;
    resolve?.(leave);
    return resolve !== null;
  };

  /**
   * Confirm leaving with unsaved changes
   */
  const confirmLeave = () => {
    showUnsavedChangesDialog.value = false;
    isDirty.value = false; // Reset dirty state to allow navigation

    const navigate = pendingNavigation.value;
    pendingNavigation.value = null;

    // vue-router completes a guarded navigation itself; only handleBack's
    // has to be started here.
    if (!settlePendingGuard(true)) {
      navigate?.();
    }
  };

  /**
   * Cancel leaving and stay on the page
   */
  const cancelLeave = () => {
    showUnsavedChangesDialog.value = false;
    pendingNavigation.value = null;
    settlePendingGuard(false);
  };

  /**
   * Navigation guard to check for unsaved changes
   * Call this function with onBeforeRouteLeave from the component, returning its result
   *
   * When there are unsaved changes the returned promise waits for the owner's
   * choice, so vue-router completes or cancels the original navigation.
   */
  const setupNavigationGuard = (
    _to: RouteLocationNormalized,
    _from: RouteLocationNormalized,
  ): boolean | Promise<boolean> => {
    // A newer navigation replaces the one the dialog was opened for.
    const superseded = settlePendingGuard(false);

    if (!isDirty.value) {
      return true;
    }
    if (showUnsavedChangesDialog.value && !superseded) {
      // The dialog is already asking about a handleBack navigation
      return false;
    }

    showUnsavedChangesDialog.value = true;
    return new Promise<boolean>((resolve) => {
      resolvePendingGuard = resolve;
    });
  };

  // A page unmounted before its navigation completes (its access was lost, say)
  // has no dialog left to answer, so the navigation goes ahead.
  onScopeDispose(() => {
    isDirty.value = false;
    settlePendingGuard(true);
  }, true);

  return {
    isDirty,
    snapshotReady,
    showUnsavedChangesDialog,
    initializeSnapshot,
    resetSnapshot,
    checkDirtyState,
    handleBack,
    confirmLeave,
    cancelLeave,
    setupNavigationGuard,
  };
}
