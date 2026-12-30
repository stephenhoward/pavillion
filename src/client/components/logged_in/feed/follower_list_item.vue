<script setup lang="ts">
import { ref } from 'vue';
import { useTranslation } from 'i18next-vue';
import type { FollowerRelationship } from '@/client/service/feed';

defineProps<{
  follower: FollowerRelationship;
  disabled?: boolean;
  /** Whether this row's own request is running: the button keeps focus, inert. */
  busy?: boolean;
}>();

const emit = defineEmits<{
  removeAndBlock: [];
}>();

const { t } = useTranslation('feed', {
  keyPrefix: 'followers',
});

const actionButton = ref<HTMLButtonElement | null>(null);

defineExpose({ focus: () => actionButton.value?.focus() });
</script>

<template>
  <div class="follower-list-item">
    <div class="follower-info">
      <div class="follower-info__name"><bdi>{{ follower.calendarActorId }}</bdi></div>
    </div>
    <div class="follower-actions">
      <button
        ref="actionButton"
        type="button"
        class="btn btn--sm btn--danger"
        :disabled="disabled"
        :aria-disabled="busy ? 'true' : undefined"
        :aria-label="t('aria_remove_and_block', { follower: follower.calendarActorId })"
        @click="emit('removeAndBlock')"
      >
        {{ t('remove_and_block_button') }}
      </button>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '../../../assets/style/components/calendar-admin' as *;

.follower-list-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--pav-space-3);
  padding: var(--pav-space-4);
  background: var(--pav-surface-primary);
  border: var(--pav-border-width-1) solid var(--pav-border-primary);
  border-radius: var(--pav-border-radius-card);
}

.follower-info {
  @include admin-item-info;

  // A basis, so the actions wrap below instead of squeezing the identifier.
  flex-basis: 12rem;
  min-inline-size: 0;
  overflow-wrap: anywhere;
}

.follower-actions {
  @include admin-item-actions;

  [aria-disabled="true"] {
    opacity: 0.6;
    cursor: not-allowed;
  }
}
</style>
