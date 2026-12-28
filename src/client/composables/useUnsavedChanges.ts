import { ref, nextTick, onScopeDispose } from 'vue';
import type { Router, RouteLocationNormalized } from 'vue-router';
import { CalendarEvent } from '@/common/model/events';
import { normalizeEventForSave } from '@/client/composables/useEventEditor';

/**
 * Everything the event editor's Save sends: the event, and the state the
 * editor holds beside it.
 */
export interface EventSnapshotInput {
  event: CalendarEvent | null;
  selectedCategories: string[];
  mediaId: string | null;
  focalPoint: { x: number; y: number };
  zoom: number;
  seriesId: string | null;
  eventZone: string | null;
}

/**
 * Serialize what Save would send, so two snapshots differ only when there is
 * something to save. The whole event is serialized rather than a list of its
 * fields, so a field added to the model later is covered without a change here.
 *
 * @param input - The editor's current state, which is left as it is
 * @returns The snapshot, or null when there is no event
 */
export function createEventSnapshot(input: EventSnapshotInput): string | null {
  if (!input.event) return null;

  const event = CalendarEvent.fromObject(input.event.toObject());
  event.schedules = event.schedules.filter(schedule => !schedule.isExclusion);
  normalizeEventForSave(event);

  // The editor clears a blank link and its prompt on Save, and an emptied
  // input holds '' where an untouched one holds null.
  if (!event.externalUrl?.trim()) {
    event.externalUrl = null;
    event.urlPrompt = null;
  }

  // Opening a language tab adds an empty entry, which is not a change.
  const content = event.getLanguages()
    .sort()
    .map(language => event.content(language))
    .filter(entry => !entry.isEmpty())
    .map(entry => entry.toObject());

  return JSON.stringify({
    event: {
      ...event.toObject(),
      content,
      // Cancelling or restoring the event is saved at once by its own control.
      status: undefined,
      // Save fills this in from the editor's mediaId, which is compared below.
      mediaId: undefined,
    },
    selectedCategories: [...input.selectedCategories].sort(),
    mediaId: input.mediaId,
    focalPoint: { x: input.focalPoint.x, y: input.focalPoint.y },
    zoom: input.zoom,
    seriesId: input.seriesId,
    eventZone: input.eventZone,
  });
}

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
   * Initialize the original snapshot for dirty state tracking
   * Call this after the component has mounted and rendered
   */
  const initializeSnapshot = async (input: EventSnapshotInput) => {
    // Wait for the next tick(s) to ensure the template has rendered
    // and any v-model bindings have initialized the content
    await nextTick();
    await nextTick();
    await nextTick();

    // Now take the snapshot - this captures the state after template rendering
    originalEventSnapshot.value = createEventSnapshot(input);
    snapshotReady.value = true;
  };

  /**
   * Reset the snapshot to current state (e.g., after save)
   */
  const resetSnapshot = (input: EventSnapshotInput) => {
    originalEventSnapshot.value = createEventSnapshot(input);
    isDirty.value = false;
  };

  /**
   * Check if the current event state differs from the original snapshot
   */
  const checkDirtyState = (input: EventSnapshotInput) => {
    if (!originalEventSnapshot.value || !input.event || !snapshotReady.value) {
      return false;
    }

    const currentSnapshot = createEventSnapshot(input);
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
