<script setup lang="ts">
import { reactive, ref, inject, nextTick, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { useTranslation } from 'i18next-vue';

import type AuthenticationService from '@/client/service/authn';

const { t } = useTranslation('authentication', {
  keyPrefix: 'email_confirm',
});

const route = useRoute();
const authn = inject('authn') as AuthenticationService;

/**
 * Render state for the email-change confirmation page.
 *
 * - 'confirming': consume in flight (also the initial state)
 * - 'success':    token consumed; the email change is committed
 * - 'invalid':    token rejected, expired or missing
 * - 'failed':     no answer, a server fault or a rate limit; can be retried
 *
 * Anti-enumeration posture (mirrors the backend collapse and apply-confirm):
 * every refusal — unknown / expired / already-consumed / address-now-taken —
 * renders the same single 'invalid' copy. The page never reveals which one
 * occurred.
 */
type RenderState = 'confirming' | 'success' | 'invalid' | 'failed';

const state = reactive({
  render: 'confirming' as RenderState,
});

// Template ref to the heading of whichever branch is shown. After the async
// consume settles we move focus here so the screen reader announces the title +
// message on the freshly-swapped view (WCAG 4.1.3 / 2.4.3) — the in-flight live
// region is unreliable. A retry also moves focus here, since the button that had
// it is removed.
const resultHeading = ref<HTMLElement | null>(null);

onMounted(async () => {
  const token = route.params.token as string;
  // Defensive: a missing token short-circuits to invalid without ever hitting
  // the network. The router param is required, but be explicit.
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
    const result = await authn.confirmEmailChange(token);
    if (result?.valid === true) {
      state.render = 'success';
      // Propagate the new email into the current session, if one exists. This
      // page may be opened anonymously or on a different device, so a missing
      // or failed refresh is non-fatal — the change is already committed
      // server-side and the success state must stand regardless.
      await authn.refreshToken();
    }
    else {
      state.render = 'invalid';
    }
  }
  catch (error) {
    // Not logged: the request URL carries the token.
    const status = (error as { status?: number }).status;
    const refused = status !== undefined && status < 500 && status !== 429;
    state.render = refused ? 'invalid' : 'failed';
  }
  // Move focus to the terminal-state heading after the view swaps.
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
    <!-- Confirming state (initial + while the consume is in flight) -->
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
        :to="{ name: 'login' }"
      >{{ t('go_login') }}</router-link>
    </div>
  </div>
</template>

<style scoped lang="scss">
h2 {
  margin-block-end: var(--pav-space-4);
}
</style>
