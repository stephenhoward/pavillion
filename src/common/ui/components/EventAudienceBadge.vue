<template>
  <span v-if="props.audience === 'not_open'" class="ui-event-audience-badge">{{ t('not_open_badge') }}</span>
</template>

<script setup lang="ts">
/**
 * Labels an event that is not open to the public; an open event gets nothing.
 * It says who the event is for, never who may see it (DEC-004).
 *
 * The single root element takes the caller's class and id, so the caller sets
 * the spacing and can point aria-describedby at the badge.
 */
import { useTranslation } from 'i18next-vue';
import type { EventAudience } from '@/common/model/events';

const props = defineProps<{
  audience: EventAudience;
}>();

const { t } = useTranslation('ui', { keyPrefix: 'audience' });
</script>

<style scoped lang="scss">
// Metrics are plain rem values: the shared runtime token set (TOKENS.md)
// carries colours and shadows only.
.ui-event-audience-badge {
  display: inline-flex;
  align-items: center;
  padding: 0.25rem 0.625rem;
  border: 1px solid var(--pav-border-medium);
  border-radius: 9999px;
  background-color: var(--pav-surface-tertiary);
  color: var(--pav-text-secondary);
  font-size: 0.75rem;
  font-weight: 500;
}
</style>
