<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { TranslationComponent, useTranslation } from 'i18next-vue';
import { FollowRelationshipNotFoundError } from '@/common/exceptions/activitypub';
import { RateLimitError } from '@/common/exceptions/report';
import type { BlockedActor } from '@/common/model/follow';
import type { FollowerRelationship } from '@/client/service/feed';
import { useFeedStore } from '@/client/stores/feedStore';
import { useFeedFollowers } from '@/client/composables/useFeedFollowers';
import { useToast } from '@/client/composables/useToast';
import EmptyLayout from '@/client/components/common/empty_state.vue';
import Modal from '@/client/components/common/modal.vue';
import FollowerListItem from './follower_list_item.vue';
import BlockedFollowerListItem from './blocked_follower_list_item.vue';

const props = defineProps<{
  /** Whether the page's own load of either list is still running. */
  listsLoading?: boolean;
  /** Whether the page's load of the removed followers failed. */
  removedLoadFailed?: boolean;
}>();

interface Focusable {
  focus: () => void;
}

const { t } = useTranslation('feed', {
  keyPrefix: 'followers',
});
const { t: tFeed } = useTranslation('feed');

const feedStore = useFeedStore();
const toast = useToast();
const { isLoading, loadFollowers, blockFollower, unblockFollower } = useFeedFollowers();

const followers = computed(() => feedStore.followers);
const blockedFollowers = computed(() => feedStore.blockedFollowers);

const followerToRemove = ref<FollowerRelationship | null>(null);
/** The row whose block or undo is running, if any. */
const savingRowId = ref<string | null>(null);
const isSaving = computed(() => savingRowId.value !== null);
/** What the status region says; set once the action is done. */
const announcement = ref('');

// A list load in flight could overwrite a newer block or undo with its older
// snapshot, so neither may start until the lists have settled.
const actionsDisabled = computed(() => props.listsLoading || isLoading.value || isSaving.value);

const removedHeading = ref<HTMLElement | null>(null);
/** The rendered rows of both lists, by follower or block ID. */
const rows = new Map<string, Focusable>();

const setRow = (id: string, row: unknown) => {
  if (row) {
    rows.set(id, row as Focusable);
  }
  else {
    rows.delete(id);
  }
};

/**
 * Focus a row's button, or the "Removed followers" heading when there is no
 * such row. Does nothing if the user has moved focus elsewhere meanwhile.
 */
const recoverFocus = async (rowId: string | undefined) => {
  await nextTick();
  if (document.activeElement && document.activeElement !== document.body) {
    return;
  }
  const row = rowId === undefined ? undefined : rows.get(rowId);
  (row ?? removedHeading.value)?.focus();
};

/**
 * The row to focus once `removedId` is gone: the next one still listed, or
 * the last one when the removed row had none after it.
 */
const rowAfter = (removedId: string, before: string[], after: string[]) =>
  before.slice(before.indexOf(removedId) + 1).find((id) => after.includes(id)) ?? after.at(-1);

const showActionError = (error: unknown, key: string) => {
  console.error('Error updating followers:', error);
  toast.error(error instanceof RateLimitError ? t('error_rate_limited') : t(key));
};

const openConfirmation = (follower: FollowerRelationship) => {
  if (actionsDisabled.value) {
    return;
  }
  // Safari does not focus a clicked button; the modal returns focus to
  // whatever held it when it opened.
  rows.get(follower.id)?.focus();
  followerToRemove.value = follower;
};

const closeConfirmation = () => {
  followerToRemove.value = null;
};

/** Reload the followers, reporting a failure unless the calendar was switched. */
const reloadFollowers = async (calendarId: string | null) => {
  await loadFollowers().catch(() => {
    if (feedStore.selectedCalendarId === calendarId) {
      toast.error(tFeed('load_error'));
    }
  });
};

const confirmRemove = async () => {
  const follower = followerToRemove.value;
  if (!follower || isSaving.value) {
    return;
  }

  const calendarId = feedStore.selectedCalendarId;
  const idsBefore = followers.value.map(({ id }) => id);
  let focusId: string | undefined = follower.id;
  let done = false;

  announcement.value = '';
  savingRowId.value = follower.id;
  try {
    await blockFollower(follower.id);
    done = true;
    if (feedStore.selectedCalendarId === calendarId) {
      // The server ends every follow this actor holds, not only this row's.
      await reloadFollowers(calendarId);
      focusId = rowAfter(follower.id, idsBefore, followers.value.map(({ id }) => id));
    }
  }
  catch (error) {
    if (feedStore.selectedCalendarId === calendarId) {
      // The follower is already gone, so this row is out of date.
      if (error instanceof FollowRelationshipNotFoundError) {
        await reloadFollowers(calendarId);
        const idsAfter = followers.value.map(({ id }) => id);
        if (!idsAfter.includes(follower.id)) {
          focusId = rowAfter(follower.id, idsBefore, idsAfter);
        }
      }
      // Checked again: the calendar may have been switched during the reload.
      if (feedStore.selectedCalendarId === calendarId) {
        showActionError(error, 'error_block');
      }
    }
  }
  finally {
    savingRowId.value = null;
  }

  if (feedStore.selectedCalendarId === calendarId) {
    closeConfirmation();
    await recoverFocus(focusId);
    if (done) {
      // Only now: a region outside an open modal dialog is not announced.
      announcement.value = t('status_removed', { follower: follower.calendarActorId });
    }
  }
};

const undoRemove = async (blockedFollower: BlockedActor) => {
  if (actionsDisabled.value) {
    return;
  }

  const calendarId = feedStore.selectedCalendarId;
  const idsBefore = blockedFollowers.value.map(({ id }) => id);
  let focusId: string | undefined = blockedFollower.id;
  let done = false;

  // Safari does not focus a clicked button, and recoverFocus() acts only on lost focus.
  rows.get(blockedFollower.id)?.focus();
  announcement.value = '';
  savingRowId.value = blockedFollower.id;
  try {
    await unblockFollower(blockedFollower.id);
    done = true;
    focusId = rowAfter(blockedFollower.id, idsBefore, blockedFollowers.value.map(({ id }) => id));
  }
  catch (error) {
    if (feedStore.selectedCalendarId === calendarId) {
      showActionError(error, 'error_unblock');
    }
  }
  finally {
    savingRowId.value = null;
  }

  if (feedStore.selectedCalendarId === calendarId) {
    await recoverFocus(focusId);
    if (done) {
      announcement.value = t('status_undone', { follower: blockedFollower.actorIdentifier });
    }
  }
};

// The confirmation and the announcement name a follower of the previous calendar.
watch(() => feedStore.selectedCalendarId, () => {
  closeConfirmation();
  announcement.value = '';
});
</script>

<template>
  <div class="status" role="status">{{ announcement }}</div>

  <section v-if="isLoading && !followers.length" class="loading">
    {{ t('loading') }}
  </section>
  <section v-else-if="followers.length" class="followers-list">
    <h2>{{ t('title') }}</h2>

    <ul class="followers-items" role="list">
      <li v-for="follower in followers" :key="follower.id">
        <FollowerListItem
          :ref="(row) => setRow(follower.id, row)"
          :follower="follower"
          :disabled="actionsDisabled && savingRowId !== follower.id"
          :busy="savingRowId === follower.id"
          @remove-and-block="openConfirmation(follower)"
        />
      </li>
    </ul>
  </section>
  <EmptyLayout
    v-else
    :title="t('no_followers')"
  />

  <section class="followers-list" aria-labelledby="removed-followers-heading">
    <h2 id="removed-followers-heading" ref="removedHeading" tabindex="-1">{{ t('removed_title') }}</h2>

    <p v-if="removedLoadFailed" class="removed-error">{{ t('error_load_removed') }}</p>
    <p v-if="blockedFollowers.length" class="removed-help">{{ t('removed_help') }}</p>
    <ul v-if="blockedFollowers.length" class="followers-items" role="list">
      <li v-for="blockedFollower in blockedFollowers" :key="blockedFollower.id">
        <BlockedFollowerListItem
          :ref="(row) => setRow(blockedFollower.id, row)"
          :blocked-follower="blockedFollower"
          :disabled="actionsDisabled && savingRowId !== blockedFollower.id"
          :busy="savingRowId === blockedFollower.id"
          @undo="undoRemove(blockedFollower)"
        />
      </li>
    </ul>
    <p v-else-if="!listsLoading && !removedLoadFailed" class="removed-empty">{{ t('removed_empty') }}</p>
  </section>

  <Modal
    v-if="followerToRemove"
    :title="t('confirm_remove_title')"
    @close="closeConfirmation"
  >
    <div class="remove-dialog">
      <p class="dialog-description">
        <TranslationComponent :translation="t('confirm_remove_message')">
          <template #follower><bdi>{{ followerToRemove.calendarActorId }}</bdi></template>
        </TranslationComponent>
      </p>
      <div class="dialog-actions">
        <button
          type="button"
          class="btn btn--secondary"
          :disabled="isSaving"
          @click="closeConfirmation"
        >
          {{ t('cancel_button') }}
        </button>
        <button
          type="button"
          class="btn btn--danger"
          :aria-disabled="isSaving ? 'true' : undefined"
          @click="confirmRemove"
        >
          {{ t('remove_and_block_button') }}
        </button>
      </div>
    </div>
  </Modal>
</template>

<style scoped lang="scss">
@use '../../../assets/style/components/calendar-admin' as *;
@use '../../../assets/style/mixins/visibility' as *;

.status {
  @include sr-only;
}

section.loading {
  display: flex;
  justify-content: center;
  align-items: center;
  min-block-size: 200px;
  color: var(--pav-text-primary);
  font-style: italic;
}

section.followers-list {
  display: flex;
  flex-direction: column;
  gap: var(--pav-space-4);
  padding: var(--pav-space-4);

  h2 {
    margin: 0;
    font-size: 1.5rem;
    font-weight: var(--pav-font-weight-medium);
    color: var(--pav-text-primary);
  }

  .followers-items {
    @include admin-item-list;

    margin: 0;
    padding: 0;
    list-style: none;
  }

  .removed-empty,
  .removed-help,
  .removed-error {
    margin: 0;
    color: var(--pav-text-secondary);
  }

  .removed-error {
    color: var(--pav-text-error);
  }
}

.remove-dialog {
  @include admin-dialog-layout;

  .dialog-description {
    // The base layer hyphenates paragraphs, which would add a hyphen to the name.
    hyphens: manual;
    overflow-wrap: anywhere;
  }

  [aria-disabled="true"] {
    opacity: 0.6;
    cursor: not-allowed;
  }
}
</style>
