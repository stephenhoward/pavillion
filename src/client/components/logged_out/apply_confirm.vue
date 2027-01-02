<script setup lang="ts">
import { reactive, ref, inject, nextTick, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { useTranslation } from 'i18next-vue';

import type AuthenticationService from '@/client/service/authn';

const { t } = useTranslation('registration', {
  keyPrefix: 'apply_confirm',
});

const route = useRoute();
const authn = inject('authn') as AuthenticationService;

/**
 * Render state for the confirmation page.
 *
 * - 'confirming': POST in flight (also the initial state)
 * - 'success':    POST succeeded; show success copy
 * - 'invalid':    token rejected, expired or missing
 * - 'failed':     no answer, a server fault or a rate limit; can be retried
 *
 * Anti-enumeration / email-scanner protection: every refusal (unknown,
 * expired, already-consumed) collapses to the same 'invalid' state and the
 * same single user-facing copy.
 */
type RenderState = 'confirming' | 'success' | 'invalid' | 'failed';

const state = reactive({
  render: 'confirming' as RenderState,
});

// Template ref to the heading of whichever branch is shown. Focus moves there
// once the POST settles, so the screen reader announces the swapped-in view
// (WCAG 4.1.3 / 2.4.3), and on a retry, since the button that had it is removed.
const resultHeading = ref<HTMLElement | null>(null);

onMounted(async () => {
  const token = route.params.token as string;
  // Defensive: a missing token short-circuits to invalid without ever
  // hitting the network. The router param is required, but be explicit.
  if (!token) {
    state.render = 'invalid';
    await focusHeading();
    return;
  }

  await confirm(token);
});

async function focusHeading() {
  await nextTick();
  resultHeading.value?.focus();
}

async function confirm(token: string) {
  try {
    const confirmed = await authn.confirmApplication(token);
    state.render = confirmed ? 'success' : 'invalid';
  }
  catch (error) {
    // Not logged: the request URL carries the token.
    const status = (error as { status?: number }).status;
    const refused = status !== undefined && status < 500 && status !== 429;
    state.render = refused ? 'invalid' : 'failed';
  }
  await focusHeading();
}

async function retry() {
  if (state.render !== 'failed') {
    return;
  }
  state.render = 'confirming';
  await focusHeading();
  await confirm(route.params.token as string);
}
</script>

<template>
  <div>
    <!-- Confirming state (initial + while POST is in flight) -->
    <div v-if="state.render === 'confirming'" class="welcome-card">
      <h2
        ref="resultHeading"
        tabindex="-1"
      >{{ t('title') }}</h2>
      <p
        class="status-message confirm-message"
        role="status"
        aria-live="polite"
      >
        {{ t('confirming') }}
      </p>
    </div>

    <!-- Success state -->
    <div v-else-if="state.render === 'success'" class="welcome-card">
      <h2
        ref="resultHeading"
        tabindex="-1"
      >{{ t('title') }}</h2>
      <p
        class="success-message confirm-message"
        role="status"
        aria-live="polite"
      >{{ t('success_message') }}</p>
      <router-link
        class="forgot"
        :to="{ name: 'login' }"
      >{{ t('go_login') }}</router-link>
    </div>

    <!-- Could not be confirmed: says nothing about the link itself -->
    <div v-else-if="state.render === 'failed'" class="welcome-card">
      <h2
        ref="resultHeading"
        tabindex="-1"
      >{{ t('title') }}</h2>
      <p
        class="confirm-message"
        role="alert"
      >{{ t('confirm_failed') }}</p>
      <button type="button" class="btn btn--pill btn--primary" @click="retry">
        {{ t('try_again') }}
      </button>
      <router-link
        class="forgot"
        :to="{ name: 'login' }"
      >{{ t('go_login') }}</router-link>
    </div>

    <!-- Invalid / expired state -->
    <div v-else class="welcome-card">
      <h2
        ref="resultHeading"
        tabindex="-1"
      >{{ t('title') }}</h2>
      <p
        class="invalid-message confirm-message"
        role="alert"
      >{{ t('invalid_message') }}</p>
      <router-link
        class="forgot"
        :to="{ name: 'register-apply' }"
      >{{ t('reapply_link') }}</router-link>
    </div>
  </div>
</template>

<style scoped lang="scss">
h2 {
  margin-block-end: var(--pav-space-4);
}
</style>
