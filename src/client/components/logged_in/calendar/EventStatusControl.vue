<script setup lang="ts">
/**
 * EventStatusControl
 *
 * Cancels a whole saved event, after confirmation, or restores it. Works for
 * one-off and recurring events alike and reads only `event.status`; single
 * dates of a recurring event are EventCancellationsPanel's job.
 *
 * The change takes effect on the server at once. The parent holds the owner's
 * unsaved edits, so it is handed the new status alone rather than the event
 * the server returns.
 *
 * Props:
 * @prop {CalendarEvent} event - The saved event being managed.
 *
 * Emits:
 * @emits status-change - Fired once the server has accepted the change
 *   @param {EventStatus} status
 */

import { computed, nextTick, ref } from 'vue';
import { useTranslation } from 'i18next-vue';

import PillButton from '@/client/components/common/pill-button.vue';
import EventCancelConfirmModal from '@/client/components/logged_in/calendar/EventCancelConfirmModal.vue';
import { useToast } from '@/client/composables/useToast';
import EventService from '@/client/service/event';
import type { CalendarEvent, EventStatus } from '@/common/model/events';

const props = defineProps<{
  event: CalendarEvent;
}>();

const emit = defineEmits<{
  (e: 'status-change', status: EventStatus): void;
}>();

const { t } = useTranslation('event_editor', {
  keyPrefix: 'cancellations',
});

const eventService = new EventService();
const toast = useToast();

const showConfirm = ref(false);
const wasRestored = ref(false);
const isCancelled = computed(() => props.event.status === 'cancelled');

const statusText = computed(() => {
  if (isCancelled.value) return t('event_cancelled_status');
  return wasRestored.value ? t('event_restored_status') : '';
});

const cancelButtonRef = ref<InstanceType<typeof PillButton> | null>(null);
const restoreButtonRef = ref<InstanceType<typeof PillButton> | null>(null);

async function onConfirmCancel() {
  // Closing first lets the sheet return focus to the cancel button before the
  // status change replaces that button.
  showConfirm.value = false;
  try {
    await eventService.cancelEvent(props.event.id);
  }
  catch (error) {
    console.error('EventStatusControl: cancelEvent failed', error);
    return;
  }
  emit('status-change', 'cancelled');
  toast.success(t('event_cancelled_toast'));
  // The pressed button is gone; focus its replacement so focus does not drop
  // to <body> (WCAG 2.4.3).
  await nextTick();
  restoreButtonRef.value?.$el.focus();
}

async function onRestoreClick() {
  try {
    await eventService.restoreEvent(props.event.id);
  }
  catch (error) {
    console.error('EventStatusControl: restoreEvent failed', error);
    return;
  }
  wasRestored.value = true;
  emit('status-change', 'scheduled');
  toast.success(t('event_restored_toast'));
  await nextTick();
  cancelButtonRef.value?.$el.focus();
}
</script>

<template>
  <div class="event-status-control" data-testid="event-status-control">
    <!--
      Always mounted, so a change of text is announced (WCAG 4.1.3). An element
      that enters the DOM already filled is skipped by some screen readers.
    -->
    <p
      class="event-status-control__status"
      role="status"
      data-testid="event-status-message"
    >
      {{ statusText }}
    </p>

    <PillButton
      v-if="isCancelled"
      ref="restoreButtonRef"
      variant="ghost"
      data-testid="event-restore"
      @click="onRestoreClick"
    >
      {{ t('event_restore_button') }}
    </PillButton>

    <PillButton
      v-else
      ref="cancelButtonRef"
      variant="secondary"
      data-testid="event-cancel"
      @click="showConfirm = true"
    >
      {{ t('event_cancel_button') }}
    </PillButton>

    <EventCancelConfirmModal
      v-if="showConfirm"
      scope="event"
      @confirm="onConfirmCancel"
      @close="showConfirm = false"
    />
  </div>
</template>

<style scoped lang="scss">
.event-status-control {
  margin-block-start: var(--pav-space-md);

  &__status {
    margin: 0;
    font-weight: var(--pav-font-weight-semibold);
    color: var(--pav-text-secondary);

    &:not(:empty) {
      margin-block-end: var(--pav-space-sm);
    }
  }
}
</style>
