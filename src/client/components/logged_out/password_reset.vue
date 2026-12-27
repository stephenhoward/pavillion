<template>
  <!-- Check in flight -->
  <div v-if="state.status === 'checking'" class="welcome-card">
    <p class="confirm-message" role="status" aria-live="polite">{{ t('checking') }}</p>
  </div>

  <!-- Refused link, or no code in the address -->
  <div v-else-if="state.status === 'invalid'" class="welcome-card">
    <h3 ref="resultHeading" tabindex="-1">{{ t('invalid_link_title') }}</h3>
    <p class="instructions" role="alert">{{ t('invalid_link') }}</p>

    <router-link
      class="forgot"
      :to="{ name: 'forgot_password' }"
    >
      {{ t('request_new_link') }}
    </router-link>
  </div>

  <!-- Check could not be completed: says nothing about the link itself -->
  <div v-else-if="state.status === 'check_failed'" class="welcome-card">
    <h3 ref="resultHeading" tabindex="-1">{{ t('check_failed_title') }}</h3>
    <p class="instructions" role="alert">{{ t('check_failed') }}</p>

    <button type="button" class="btn btn--pill btn--primary" @click="checkResetCode">
      {{ t('try_again') }}
    </button>
  </div>

  <!-- Password Entry Step -->
  <form
    v-else
    class="welcome-card"
    @submit.prevent="setPassword"
    novalidate
  >
    <h3 ref="resultHeading" tabindex="-1">{{ state.isRegistration ? t('new_account_password_title') : t('code_validated_title') }}</h3>
    <p class="instructions">{{ state.isRegistration ? t('registration_new_password') : t('set_password_prompt') }}</p>

    <ErrorAlert id="reset-password-error" :error="state.passwordError ? translateError(state.passwordError) : (state.form_error ? translateError(state.form_error) : '')" />

    <div class="form-stack">
      <label for="new-password" class="sr-only">{{ t('password_placeholder') }}</label>
      <input
        type="password"
        id="new-password"
        class="auth-field"
        :placeholder="t('password_placeholder')"
        v-model="state.password"
        :aria-invalid="entryInvalid ? 'true' : 'false'"
        :aria-describedby="(state.passwordError || state.form_error) ? 'reset-password-error' : undefined"
        @blur="validatePasswordField"
        autocomplete="new-password"
        required
      />

      <label for="confirm-password" class="sr-only">{{ t('password2_placeholder') }}</label>
      <input
        type="password"
        id="confirm-password"
        class="auth-field"
        :placeholder="t('password2_placeholder')"
        v-model="state.password2"
        :aria-invalid="entryInvalid ? 'true' : 'false'"
        :aria-describedby="(state.passwordError || state.form_error) ? 'reset-password-error' : undefined"
        autocomplete="new-password"
        required
      />

      <button
        class="btn btn--pill btn--primary"
        type="submit"
        :aria-describedby="(state.passwordError || state.form_error) ? 'reset-password-error' : undefined"
      >
        {{ t("set_password_button") }}
      </button>
    </div>
  </form>
</template>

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
</style>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeMount, reactive, ref } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useTranslation } from 'i18next-vue';
import { MIN_PASSWORD_LENGTH, validatePassword } from '@/common/validation/password';
import { errorNameKey } from '@/client/composables/errorNameKey';
import ErrorAlert from './error-alert.vue';

const router = useRouter();
const route = useRoute();
const { t } = useTranslation('authentication', {
  keyPrefix: 'reset_password',
});
const authn = inject('authn');

// The only error keys this page may show; anything else becomes unknown_error.
const KNOWN_ERROR_KEYS = [
  'missing_password',
  'missing_password2',
  'bad_password_match',
  'password_too_short',
  'password_needs_variety',
  'RateLimitError',
  'PasswordResetError',
  'password_not_changed',
  'unknown_error',
];

// The errors about what was typed. Only these mark the fields invalid; a
// refused or dropped request says nothing about the entries.
const ENTRY_ERROR_KEYS = [
  'missing_password',
  'missing_password2',
  'bad_password_match',
  'password_too_short',
  'password_needs_variety',
];

// Server errorName values this page shows a message for.
const ERROR_NAME_KEYS = {
  RateLimitError: 'RateLimitError',
  PasswordResetError: 'PasswordResetError',
  password_too_short: 'password_too_short',
  password_needs_variety: 'password_needs_variety',
};

type ResetStatus = 'checking' | 'invalid' | 'check_failed' | 'ready';

const resetCode = typeof route.query.code === 'string' ? route.query.code : '';

const state = reactive({
  reset_code: resetCode,
  status: (resetCode ? 'checking' : 'invalid') as ResetStatus,
  isRegistration: false,
  password: '',
  password2: '',
  form_error: '',
  passwordError: '',
  submitting: false,
});

const entryInvalid = computed(() => !!state.passwordError || ENTRY_ERROR_KEYS.includes(state.form_error));

// Heading of whichever result view is showing. Focus moves here when the check
// settles, so a screen reader announces what replaced the loading message.
const resultHeading = ref<HTMLElement | null>(null);

onBeforeMount(async () => {
  if (state.reset_code) {
    await checkResetCode();
  }
});

/**
 * Checks the link's code with the server. Only an answer without `valid` makes
 * the link invalid; a check that throws says nothing about the link.
 */
async function checkResetCode() {
  state.status = 'checking';
  try {
    const response = await authn.check_password_reset_token(state.reset_code);

    if (response?.valid === true) {
      state.isRegistration = response.isNewAccount || false;
      state.status = 'ready';
    }
    else {
      state.status = 'invalid';
    }
  }
  catch {
    // Not logged: the request URL carries the reset code.
    state.status = 'check_failed';
  }
  await nextTick();
  resultHeading.value?.focus();
}

/**
 * Validates the password field and sets appropriate error state.
 */
function validatePasswordField() {
  if (!state.password) {
    state.passwordError = '';
    return;
  }

  const validation = validatePassword(state.password);
  if (!validation.valid) {
    state.passwordError = validation.errors[0];
  }
  else {
    state.passwordError = '';
  }
}

/**
 * Translates an error key to a user-facing message, never showing an unknown key.
 */
function translateError(errorKey: string) {
  return t(KNOWN_ERROR_KEYS.includes(errorKey) ? errorKey : 'unknown_error', { min: MIN_PASSWORD_LENGTH });
}

async function setPassword() {
  if (state.submitting) {
    return;
  }
  if ( ! state.password.length ) {
    state.form_error = 'missing_password';
  }
  else if ( ! state.password2.length ) {
    state.form_error = 'missing_password2';
  }
  else if ( state.password != state.password2 ) {
    state.form_error = 'bad_password_match';
  }
  else {
    // Validate password strength
    const passwordValidation = validatePassword(state.password);
    if (!passwordValidation.valid) {
      state.form_error = passwordValidation.errors[0];
      return;
    }

    state.form_error = '';
    state.passwordError = '';
    state.submitting = true;
    try {
      await authn.use_password_reset_token(state.reset_code, state.password);
      router.push('/auth/login');
    }
    catch (error: any) {
      const fallback = error?.response?.status === 429 ? 'RateLimitError' : 'password_not_changed';
      state.form_error = errorNameKey(error, ERROR_NAME_KEYS, fallback);
      // Released only on failure: once the password is set the link is used, so
      // a submit before the page changes would wrongly report a failure.
      state.submitting = false;
    }
  }
}

</script>
