import type { InjectionKey, Ref } from 'vue';

// Space left between the sticky page header and a revealed element: the
// page's 1rem rhythm.
export const REVEAL_GAP_PX = 16;

/**
 * Provided by a page that owns a sticky header, so a nested form can reveal
 * its error below that header.
 */
export const STICKY_HEADER_KEY: InjectionKey<Ref<HTMLElement | null>> = Symbol('stickyHeader');

/**
 * Scroll the document so the element's top sits REVEAL_GAP_PX below the
 * sticky header's bottom edge, then focus it without a second scroll. A
 * native focus() or scrollIntoView() aligns to the viewport top and leaves
 * the element under the header, which wraps to two lines on phones.
 *
 * @param el - The element to reveal and focus
 * @param header - The sticky header to clear, if rendered
 */
export function revealBelowHeader(el: HTMLElement, header: HTMLElement | null): void {
  const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  window.scrollBy({
    top: el.getBoundingClientRect().top - (header?.getBoundingClientRect().bottom ?? 0) - REVEAL_GAP_PX,
    behavior,
  });
  el.focus({ preventScroll: true });
}
