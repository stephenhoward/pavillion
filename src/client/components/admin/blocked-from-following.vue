<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref } from 'vue';
import { useTranslation } from 'i18next-vue';
import i18next from 'i18next';
import { useModerationStore } from '@/client/stores/moderation-store';
import FeedService from '@/client/service/feed';
import LoadingMessage from '@/client/components/common/loading_message.vue';
import Modal from '@/client/components/common/modal.vue';
import type { BlockedActor } from '@/common/model/follow';
import {
  ActivityPubNotSupportedError,
  InvalidRemoteCalendarIdentifierError,
  RemoteCalendarNotFoundError,
  RemoteDomainUnreachableError,
  RemoteProfileFetchError,
} from '@/common/exceptions/activitypub';
import { RateLimitError } from '@/common/exceptions/report';

const { t } = useTranslation('admin', {
  keyPrefix: 'blocked_from_following',
});

const moderationStore = useModerationStore();
const feedService = new FeedService();

// Matched by class: most of these leave `error.name` as 'Error'.
const ERROR_KEYS: [new (message?: string) => Error, string][] = [
  [InvalidRemoteCalendarIdentifierError, 'error_invalid_identifier'],
  [RemoteCalendarNotFoundError, 'error_not_found'],
  [RemoteDomainUnreachableError, 'error_unreachable'],
  [ActivityPubNotSupportedError, 'error_not_supported'],
  [RemoteProfileFetchError, 'error_profile_fetch'],
  [RateLimitError, 'error_rate_limited'],
];

/** Failures the administrator fixes by changing the input. */
const INPUT_FAULTS = ['error_required', 'error_invalid_identifier', 'error_not_found', 'error_not_supported'];

const state = reactive({
  actor: '',
  isBlocking: false,
  isUnblocking: false,
  inputErrorKey: '',
  successMessage: '',
  unblockError: '',
  /** A resolved handle whose actor the administrator has to confirm. */
  pendingBlock: null as { handle: string; actorUri: string; isLocal: boolean } | null,
  pendingUnblock: null as BlockedActor | null,
});

const isInputInvalid = computed(() => INPUT_FAULTS.includes(state.inputErrorKey));

const headingRef = ref<HTMLElement | null>(null);
const listRef = ref<HTMLElement | null>(null);

onMounted(async () => {
  try {
    await moderationStore.fetchBlockedActors();
  }
  catch {
    // The store keeps the failure, which the template shows.
  }
});

function errorKey(error: unknown, fallbackKey: string): string {
  const known = ERROR_KEYS.find(([type]) => error instanceof type);
  return known ? known[1] : fallbackKey;
}

function parseUri(value: string): URL | null {
  try {
    return new URL(value);
  }
  catch {
    return null;
  }
}

function clearMessages() {
  state.inputErrorKey = '';
  state.successMessage = '';
  state.unblockError = '';
}

/**
 * Runs one step of blocking, showing its progress and any failure.
 */
async function whileBlocking(step: () => Promise<void>) {
  state.isBlocking = true;
  try {
    await step();
  }
  catch (error) {
    console.error('Error blocking actor from following:', error);
    state.inputErrorKey = errorKey(error, 'error_block');
  }
  finally {
    state.isBlocking = false;
  }
}

async function submitActor() {
  if (state.isBlocking) {
    return;
  }
  clearMessages();

  const input = state.actor.trim();
  if (!input) {
    state.inputErrorKey = 'error_required';
    return;
  }

  await whileBlocking(() => (parseUri(input) ? blockActorUri(input) : blockHandle(input)));
}

/**
 * Blocks the actor a handle leads to. The handle's own server chooses that
 * actor, so the handle is resolved first and the resolved URI is what gets
 * blocked. The administrator confirms that URI when it is on another host, or
 * when the name had no domain and so named a calendar here.
 */
async function blockHandle(handle: string) {
  const { actorUrl } = await feedService.lookupRemoteCalendar(handle);
  const uri = parseUri(actorUrl);
  if (!uri) {
    throw new RemoteProfileFetchError();
  }
  // Compared, shown and posted in this one form, so what is confirmed is what
  // is blocked.
  uri.hash = '';

  const domain = handle.split('@')[1];
  if (!domain || new URL(`https://${domain}`).host !== uri.host) {
    state.pendingBlock = { handle, actorUri: uri.href, isLocal: !domain };
    return;
  }
  await blockActorUri(uri.href);
}

async function confirmBlock() {
  const pending = state.pendingBlock;
  if (!pending) {
    return;
  }

  state.pendingBlock = null;
  await whileBlocking(() => blockActorUri(pending.actorUri));
}

async function blockActorUri(actorUri: string) {
  const blocked = await moderationStore.blockActor(actorUri);
  state.successMessage = t('block_success', { actor: blocked.actorUri });
  state.actor = '';
}

function showUnblockConfirm(blocked: BlockedActor) {
  clearMessages();
  state.pendingUnblock = blocked;
}

async function confirmUnblock() {
  const blocked = state.pendingUnblock;
  if (!blocked || state.isUnblocking) {
    return;
  }

  const index = moderationStore.blockedActors.findIndex((entry) => entry.id === blocked.id);
  state.isUnblocking = true;
  try {
    await moderationStore.unblockActor(blocked.id);
  }
  catch (error) {
    console.error('Error unblocking actor:', error);
    state.unblockError = t(errorKey(error, 'error_unblock'));
    return;
  }
  finally {
    state.isUnblocking = false;
    state.pendingUnblock = null;
  }

  state.successMessage = t('unblock_success', { actor: blocked.actorUri });
  // The dialog hands focus back as it unmounts, so move it after that.
  await nextTick();
  focusEntryAt(index);
}

/** Focuses the Unblock button now at `index`, or the heading if none is left. */
function focusEntryAt(index: number) {
  const buttons = listRef.value?.querySelectorAll<HTMLElement>('button') ?? [];
  const target = buttons[Math.min(index, buttons.length - 1)] ?? headingRef.value;
  target?.focus();
}

function formatDate(date: Date): string {
  return new Intl.DateTimeFormat(i18next.language, { dateStyle: 'medium' }).format(date);
}
</script>

<template>
  <section class="blocked-from-following" aria-labelledby="blocked-from-following-heading">
    <header class="section-header">
      <h2 id="blocked-from-following-heading" ref="headingRef" tabindex="-1">{{ t('title') }}</h2>
    </header>

    <div class="section-body">
      <div>
        <p class="section-help">{{ t('help') }}</p>
        <!-- Mounted before the load can fail, so the failure is announced. -->
        <div role="alert">
          <p v-if="moderationStore.blockedActorsError" class="alert alert--error alert--sm load-error">{{ t('error_load') }}</p>
        </div>
      </div>

      <LoadingMessage v-if="moderationStore.loadingBlockedActors" :description="t('loading')" />

      <!-- Shown once the list has loaded: a load still running would overwrite a newer block. -->
      <template v-else>
        <form class="block-actor-form" novalidate @submit.prevent="submitActor">
          <div>
            <label for="blocked-actor-input" class="form__label">{{ t('input_label') }}</label>
            <input
              id="blocked-actor-input"
              v-model="state.actor"
              type="text"
              class="input"
              :class="{ 'input--error': isInputInvalid }"
              autocapitalize="none"
              autocomplete="off"
              spellcheck="false"
              required
              :readonly="state.isBlocking"
              :aria-invalid="isInputInvalid"
              :aria-describedby="state.inputErrorKey ? 'blocked-actor-error blocked-actor-help' : 'blocked-actor-help'"
            />
            <div role="alert">
              <p v-if="state.inputErrorKey" id="blocked-actor-error" class="form__error">{{ t(state.inputErrorKey) }}</p>
            </div>
            <p id="blocked-actor-help" class="form__help">{{ t('input_help') }}</p>
          </div>

          <!-- aria-disabled, not disabled: a disabled button drops the focus the dialog returns to. -->
          <button
            type="submit"
            class="btn btn--primary"
            :aria-disabled="state.isBlocking ? 'true' : undefined"
          >
            {{ state.isBlocking ? t('adding') : t('add_button') }}
          </button>
        </form>

        <!-- Live regions stay mounted; the wrapper keeps empty ones from adding gaps. -->
        <div>
          <div role="status">
            <p v-if="state.isBlocking" class="sr-only">{{ t('adding') }}</p>
            <p v-else-if="state.successMessage" class="alert alert--success alert--sm">{{ state.successMessage }}</p>
          </div>
          <div role="alert">
            <p v-if="state.unblockError" class="alert alert--error alert--sm">{{ state.unblockError }}</p>
          </div>
        </div>

        <!-- Safari drops the list role from a list without markers. -->
        <ul
          v-if="moderationStore.blockedActors.length"
          ref="listRef"
          class="blocked-actor-list"
          role="list"
        >
          <li v-for="blocked in moderationStore.blockedActors" :key="blocked.id" class="blocked-actor">
            <div class="blocked-actor-info">
              <span class="blocked-actor-info__name">{{ blocked.actorIdentifier }}</span>
              <div class="blocked-actor-info__meta">
                <!-- The identifier can hide the port and path; the URI is what is blocked. -->
                <span v-if="blocked.actorIdentifier !== blocked.actorUri">{{ blocked.actorUri }}</span>
                <span>{{ t('blocked_on', { date: formatDate(blocked.createdAt) }) }}</span>
              </div>
            </div>
            <div class="blocked-actor-actions">
              <button
                type="button"
                class="btn btn--sm btn--secondary"
                :aria-label="t('aria_unblock', { actor: blocked.actorUri })"
                @click="showUnblockConfirm(blocked)"
              >
                {{ t('unblock_button') }}
              </button>
            </div>
          </li>
        </ul>
        <p v-else-if="!moderationStore.blockedActorsError" class="blocked-actor-empty">{{ t('empty') }}</p>
      </template>
    </div>

    <Modal
      v-if="state.pendingBlock"
      :title="t('confirm_block_title')"
      @close="state.pendingBlock = null"
    >
      <div class="confirm-body">
        <p class="dialog-description">
          {{ t(state.pendingBlock.isLocal ? 'confirm_block_local' : 'confirm_block_other_host', { handle: state.pendingBlock.handle }) }}
        </p>
        <p class="confirm-actor-uri">{{ state.pendingBlock.actorUri }}</p>
        <div class="dialog-actions">
          <button type="button" class="btn btn--secondary" @click="state.pendingBlock = null">
            {{ t('cancel_button') }}
          </button>
          <button
            type="button"
            class="btn btn--danger"
            data-test="confirm-block"
            @click="confirmBlock"
          >
            {{ t('add_button') }}
          </button>
        </div>
      </div>
    </Modal>

    <Modal
      v-if="state.pendingUnblock"
      :title="t('confirm_unblock_title')"
      @close="state.pendingUnblock = null"
    >
      <div class="confirm-body">
        <p class="confirm-actor-uri">{{ state.pendingUnblock.actorUri }}</p>
        <p class="dialog-description">{{ t('confirm_unblock_message') }}</p>
        <div class="dialog-actions">
          <button type="button" class="btn btn--secondary" @click="state.pendingUnblock = null">
            {{ t('cancel_button') }}
          </button>
          <button
            type="button"
            class="btn btn--primary"
            data-test="confirm-unblock"
            :disabled="state.isUnblocking"
            @click="confirmUnblock"
          >
            {{ t('unblock_button') }}
          </button>
        </div>
      </div>
    </Modal>
  </section>
</template>

<style scoped lang="scss">
@use '../../assets/style/components/calendar-admin' as *;

.blocked-from-following {
  background: var(--pav-color-surface-primary);
  border: var(--pav-border-width-1) solid var(--pav-border-color-light);
  border-radius: var(--pav-border-radius-card);

  p {
    margin-block: 0;
  }

  .load-error {
    margin-block-start: var(--pav-space-5);
  }
}

.section-header {
  padding: var(--pav-space-4) var(--pav-space-6);
  border-block-end: var(--pav-border-width-1) solid var(--pav-border-color-light);

  h2 {
    margin: 0;
    font-size: var(--pav-font-size-base);
    font-weight: var(--pav-font-weight-medium);
    color: var(--pav-color-text-primary);
  }
}

.section-body {
  display: flex;
  flex-direction: column;
  gap: var(--pav-space-5);
  padding: var(--pav-space-6);
}

.section-help,
.blocked-actor-empty {
  font-size: var(--pav-font-size-xs);
  color: var(--pav-color-text-muted);
}

.block-actor-form {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--pav-space-4);
  max-inline-size: 40rem;

  > div {
    inline-size: 100%;
  }

  .form__error,
  .form__help {
    margin-block-start: var(--pav-space-1);
  }

  .btn[aria-disabled='true'] {
    cursor: not-allowed;
    opacity: 0.6;
  }
}

.blocked-actor-list {
  @include admin-item-list;

  margin: 0;
  padding: 0;
  list-style: none;
}

.blocked-actor {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--pav-space-3);
  padding-block-end: var(--pav-space-3);
  border-block-end: var(--pav-border-width-1) solid var(--pav-border-color-light);

  &:last-child {
    padding-block-end: 0;
    border-block-end: none;
  }
}

.blocked-actor-info {
  @include admin-item-info;

  // The basis makes the button wrap below rather than squeeze the address.
  flex-basis: 16rem;
  min-inline-size: 0;
  overflow-wrap: anywhere;

  &__meta {
    flex-wrap: wrap;
  }
}

.blocked-actor-actions {
  @include admin-item-actions;
}

// These show a URI or handle, where a drawn hyphen would read as part of it.
.alert,
.confirm-actor-uri,
.dialog-description {
  hyphens: manual;
  overflow-wrap: anywhere;
}

.confirm-body {
  @include admin-dialog-layout;
}

.confirm-actor-uri {
  color: var(--pav-text-primary);
  font-weight: var(--pav-font-weight-medium);
}
</style>
