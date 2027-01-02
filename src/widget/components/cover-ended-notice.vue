<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { useTranslation } from 'i18next-vue';
import { calendarPath } from '@/common/routing/public-paths';
import { useLocale } from '@/common/ui/composables/useLocale';

const { t } = useTranslation('system');
const route = useRoute();
const { localizedPath } = useLocale();

// From the route, not the store: the store's calendar name already changes
// while the next calendar is still loading.
const publicPagePath = computed(() => localizedPath(calendarPath(route.params.urlName as string)));
</script>

<template>
  <main class="cover-ended-notice">
    <h1>{{ t('cover_ended.message') }}</h1>
    <p>
      <a :href="publicPagePath" target="_blank" rel="noopener">{{ t('cover_ended.link') }}</a>
    </p>
  </main>
</template>

<style scoped lang="scss">
@use '@/common/ui/assets/mixins' as *;

.cover-ended-notice {
  padding: $public-space-md;
  // The iframe is transparent, so the notice paints its own surface;
  // otherwise its ink lands on the host page.
  background: var(--pav-surface-primary);
  color: var(--pav-text-primary);
  font-size: $public-font-size-base;
  line-height: $public-line-height-normal;

  h1,
  p {
    margin: 0;
    font-size: inherit;
    font-weight: $public-font-weight-regular;
  }

  a {
    display: inline-block;
    min-height: 24px;
    padding-block: $public-space-xs;
    color: inherit;
    text-decoration: underline;

    // Replaces the reset's accent ring: the owner picks the accent, so it is
    // not guaranteed to contrast with the surface (DEC-019).
    &:focus-visible {
      outline: 2px solid currentColor;
    }
  }
}
</style>
