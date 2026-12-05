import { describe, it, expect, afterEach, vi } from 'vitest';
import { revealBelowHeader } from '@/client/composables/revealBelowHeader';
import { installMatchMedia, FakeMatchMedia } from '@/client/test/lib/match-media';

const elementAt = (top: number, bottom = top) => {
  const el = document.createElement('div');
  el.getBoundingClientRect = () => ({ top, bottom } as DOMRect);
  return el;
};

describe('revealBelowHeader', () => {
  let media: FakeMatchMedia;

  afterEach(() => {
    media?.restore();
    vi.restoreAllMocks();
  });

  it('scrolls so the element sits 16px below the header bottom', () => {
    media = installMatchMedia(false);
    const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    revealBelowHeader(elementAt(500), elementAt(0, 80));
    expect(scrollBy).toHaveBeenCalledWith({ top: 500 - 80 - 16, behavior: 'smooth' });
  });

  it('treats a null header as zero height', () => {
    media = installMatchMedia(false);
    const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    revealBelowHeader(elementAt(300), null);
    expect(scrollBy).toHaveBeenCalledWith({ top: 300 - 16, behavior: 'smooth' });
  });

  it('does not animate under prefers-reduced-motion', () => {
    media = installMatchMedia(true);
    const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    revealBelowHeader(elementAt(300), null);
    expect(scrollBy).toHaveBeenCalledWith({ top: 300 - 16, behavior: 'auto' });
  });

  it('focuses the element without a second scroll', () => {
    media = installMatchMedia(false);
    vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    const el = elementAt(300);
    const focus = vi.spyOn(el, 'focus');
    revealBelowHeader(el, null);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });
});
