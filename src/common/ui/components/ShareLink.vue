<template>
  <div class="ui-share-link" :class="{ 'ui-share-link--compact': props.compact }">
    <button
      v-bind="$attrs"
      type="button"
      class="ui-share-link__button"
      :aria-label="ariaLabel"
      :aria-busy="pending ? 'true' : undefined"
      @click="activate"
      @blur="onBlur"
    >
      <component
        :is="icon"
        class="ui-share-link__icon"
        :size="iconSize"
        aria-hidden="true"
      />
      <span v-if="!props.compact">{{ label }}</span>
    </button>
    <p
      class="ui-share-link__status"
      :class="{
        'ui-share-link__status--filled': status !== '',
        'ui-share-link__status--failed': failedUrl !== '',
      }"
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >{{ status }}{{ failedUrl ? ' ' : '' }}<bdi v-if="failedUrl" dir="ltr">{{ failedUrl }}</bdi></p>
  </div>
</template>

<script lang="ts">
import { ref } from 'vue';

/**
 * The instance activated most recently, shared by every ShareLink on the page,
 * so a compact control can clear its confirmation when another one is used.
 */
const lastActivated = ref<{ by: symbol } | null>(null);
</script>

<script setup lang="ts">
/**
 * Offers a stable link: the device's share sheet where the browser has one,
 * otherwise a copy-link button. Shared by the site and the client, so it is
 * presentational — callers supply the URL and title, which are written
 * verbatim — and takes its colours from shared-tier --pav-* tokens only.
 *
 * The button and the status line are always mounted and the button is never
 * disabled, so focus stays where the user left it whatever the outcome. The
 * status line is a polite live region outside the button; a failed copy shows
 * the URL there as selectable text that stays until the next attempt. The
 * client's CopyButton also reports failure, in its own live region, but the
 * message reverts after a fixed time and shows no URL, leaving nothing to
 * copy from the control itself.
 *
 * Error paths are silent: nothing is logged, stored or sent (DEC-004).
 *
 * `compact` renders the icon alone with a named aria-label, for a row of icon
 * buttons; the caller's classes then govern the button's look and focus ring.
 * It expects a wrapping flex row (`display: flex; flex-wrap: wrap`) whose own
 * items keep the default `order: 0`; a caller that wraps the control gives the
 * wrapper `display: contents`. The component owns the status line's layout in
 * that row: it sorts after the buttons, adds no inline size, takes its own line
 * only while it has text and leaves the flow while empty. The one other class
 * a caller may rely on is `.ui-share-link__status--failed`, present from a
 * failed copy until the next activation, for example to select with `:has()`
 * and keep its row visible. No other class is public.
 */
import { computed, nextTick, watch } from 'vue';
import { useTranslation } from 'i18next-vue';
import { Link, Share } from 'lucide-vue-next';

defineOptions({ inheritAttrs: false });

const props = defineProps<{
  url: string;
  title: string;
  compact?: boolean;
}>();

const { t } = useTranslation('ui', { keyPrefix: 'share_link' });

// Read once: the mode, and so the label, never changes after mount.
const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

const icon = canShare ? Share : Link;
const iconSize = computed(() => (props.compact ? 18 : 16));

const self = Symbol('share-link');
const pending = ref(false);
const status = ref('');
const failedUrl = ref('');

const name = computed(() => props.title.trim());

const label = computed(() => (canShare ? t('share_button') : t('copy_link_button')));

const ariaLabel = computed(() => {
  if (!props.compact) return undefined;
  if (!name.value) return label.value;
  return canShare
    ? t('aria_share_named', { name: name.value })
    : t('aria_copy_link_named', { name: name.value });
});

function clearStatus() {
  status.value = '';
  failedUrl.value = '';
}

/** Clears the region first so a repeated message is announced again. */
async function announce(message: string, url = '') {
  clearStatus();
  await nextTick();
  status.value = message;
  failedUrl.value = url;
}

async function copy() {
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard) {
      throw new Error('clipboard unavailable');
    }
    await navigator.clipboard.writeText(props.url);
  }
  catch {
    await announce(t('error_copy_failed'), props.url);
    return;
  }
  const named = props.compact && name.value;
  await announce(named ? t('success_copied_named', { name: name.value }) : t('success_copied'));
}

async function activate() {
  if (pending.value) return;
  pending.value = true;
  lastActivated.value = { by: self };
  try {
    if (canShare) {
      // A copy resets the region itself (announce); a share announces nothing,
      // so it clears a message left by an earlier fallback copy here.
      clearStatus();
      try {
        await navigator.share({ title: props.title, url: props.url });
      }
      catch (error) {
        if ((error as { name?: string } | null)?.name !== 'AbortError') {
          await copy();
        }
      }
    }
    else {
      await copy();
    }
  }
  finally {
    pending.value = false;
  }
}

// A compact confirmation is transient: it goes when focus leaves the button.
// A failure stays until the next activation, so its URL can be selected.
function onBlur() {
  if (props.compact && failedUrl.value === '') clearStatus();
}

watch(lastActivated, (activated) => {
  if (props.compact && activated !== null && activated.by !== self) clearStatus();
});
</script>

<style scoped lang="scss">
// Metrics are plain rem values: the shared runtime token set (TOKENS.md)
// carries colours and shadows only. The full form's button rules and focus
// ring are keyed to the non-compact form, because scoped styles are unlayered
// and would otherwise beat the client's layered .btn classes in compact form.
.ui-share-link {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.25rem;
}

.ui-share-link--compact {
  display: contents;
}

.ui-share-link__icon {
  flex-shrink: 0;
}

.ui-share-link:not(.ui-share-link--compact) .ui-share-link__button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  min-block-size: 2.75rem;
  padding-block: 0.75rem;
  padding-inline: 1rem;
  border: 1px solid var(--pav-border-medium);
  border-radius: 0.75rem;
  background: transparent;
  color: var(--pav-text-primary);
  font-family: inherit;
  font-size: 0.875rem;
  font-weight: 500;
  cursor: pointer;

  @media (prefers-reduced-motion: no-preference) {
    transition: background-color 150ms cubic-bezier(0.4, 0, 0.2, 1);
  }

  &:hover {
    background-color: var(--pav-interactive-hover);
  }

  // No shared-tier focus token exists, and the public focus mixin draws the
  // accent, so the ring follows the button's own ink.
  &:focus-visible {
    outline: 2px solid currentColor;
    outline-offset: 2px;
  }
}

.ui-share-link--compact .ui-share-link__button {
  min-block-size: 2.75rem;
  min-inline-size: 2.75rem;
}

.ui-share-link__status {
  margin: 0;
  font-size: 0.875rem;
  color: var(--pav-text-secondary);
}

.ui-share-link:not(.ui-share-link--compact) .ui-share-link__status {
  min-block-size: 1.25rem;
}

// In compact form the root is display: contents, so the status is a flex item
// of the caller's row. It sorts after the row's buttons so a filled line never
// splits them, contributes no inline size so its text never widens the row
// (which would move the button just pressed), takes a line of its own only
// while it has text, and while empty leaves the flow so it adds no gap.
.ui-share-link--compact .ui-share-link__status {
  order: 1;
  contain: inline-size;
}

.ui-share-link--compact .ui-share-link__status--filled {
  flex-basis: 100%;
}

.ui-share-link--compact .ui-share-link__status:not(.ui-share-link__status--filled) {
  position: absolute;
}

.ui-share-link__status--failed {
  color: var(--pav-text-error);
  overflow-wrap: anywhere;
  user-select: text;
  text-align: start;
}
</style>
