import { onBeforeUnmount, toValue, watch, type MaybeRefOrGetter } from 'vue';

/**
 * Asks the browser to confirm a reload or a closed tab while `active` is true.
 * The prompt and its wording are the browser's own; Safari on iOS shows none.
 *
 * Call it from a component's setup: the listener goes when that component unmounts.
 *
 * @param active - Whether leaving now would lose something
 */
export function useBeforeUnload(active: MaybeRefOrGetter<boolean>): void {
  const warnBeforeUnload = (event: BeforeUnloadEvent) => {
    event.preventDefault();
  };

  const stopWarning = () => {
    window.removeEventListener('beforeunload', warnBeforeUnload);
  };

  watch(() => toValue(active), (isActive) => {
    if (isActive) {
      window.addEventListener('beforeunload', warnBeforeUnload);
    }
    else {
      stopWarning();
    }
  }, { immediate: true });

  onBeforeUnmount(stopWarning);
}
