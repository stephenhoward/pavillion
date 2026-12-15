<template>
  <!-- Success state -->
  <div v-if="state.showSuccess" class="welcome-card">
    <SuccessState>
      <h3 class="success-heading">{{ t('success_title') }}</h3>
      <p class="success-message">
        {{ t('success_message', { email: state.email }) }}
      </p>
    </SuccessState>
    <router-link
      class="forgot"
      :to="{ name: 'login', query: { email: state.email }}"
    >
      {{ t("login_link") }}
    </router-link>
  </div>

  <!-- Form state -->
  <form
    v-else
    class="welcome-card"
    @submit.prevent="startReset"
    novalidate
  >
    <h3>{{ t('title') }}</h3>
    <p class="instructions">{{ t('instructions') }}</p>

    <ErrorAlert id="forgot-error" :error="state.error" />

    <div class="form-stack">
      <label for="reset-email" class="sr-only">{{ t('email') }}</label>
      <input
        type="email"
        id="reset-email"
        name="email"
        class="auth-field"
        :placeholder="t('email')"
        v-model="state.email"
        :aria-invalid="state.error ? 'true' : 'false'"
        :aria-describedby="state.error ? 'forgot-error' : undefined"
        autocomplete="email"
        required
      />

      <button
        class="btn btn--pill btn--primary"
        type="submit"
        :aria-describedby="state.error ? 'forgot-error' : undefined"
      >
        {{ t('go_button') }}
      </button>
    </div>

    <router-link
      class="forgot"
      :to="{ name: 'login', query: { email: state.email }}"
    >
      {{ t("login_link") }}
    </router-link>
  </form>
</template>

<script setup lang="ts">
import { reactive, inject } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useTranslation } from 'i18next-vue';
import { isValidEmail } from '@/common/validation/email';
import ErrorAlert from './error-alert.vue';
import SuccessState from './success-state.vue';
import { errorNameKey } from '@/client/composables/errorNameKey';

const { t } = useTranslation('authentication', {
  keyPrefix: 'forgot_password',
});

const ERROR_NAME_KEYS = {
  RateLimitError: 'RateLimitError',
  PasswordResetGenerationError: 'PasswordResetGenerationError',
};
const authentication = inject('authn');

const router = useRouter();
const route = useRoute();
const state = reactive({
  error: typeof route.query.err === 'string' ? route.query.err : '',
  email: typeof route.query.email === 'string' ? route.query.email : '',
  showSuccess: false,
});

async function startReset() {
  if (!state.email) {
    state.error = t('no_email_provided');
    return;
  }
  if (!isValidEmail(state.email)) {
    state.error = t('InvalidEmail');
    return;
  }
  try {
    await authentication.reset_password( state.email );
    state.showSuccess = true;
  }
  catch (error: unknown) {
    state.error = t(errorNameKey(error, ERROR_NAME_KEYS));
  }
}
</script>

<style scoped lang="scss">
.instructions {
  font-size: 1.125rem; /* 18px */
  color: var(--pav-color-stone-600);
  margin-bottom: 2rem; /* 32px */

  @media (prefers-color-scheme: dark) {
    color: var(--pav-color-stone-300);
  }
}

.form-stack {
  display: flex;
  flex-direction: column;
  gap: 1.5rem; /* 24px */
}

.success-heading {
  text-align: center;
}

.success-message {
  font-size: 1.125rem; /* 18px */
  color: var(--pav-color-stone-600);
  text-align: center;

  @media (prefers-color-scheme: dark) {
    color: var(--pav-color-stone-300);
  }
}
</style>
