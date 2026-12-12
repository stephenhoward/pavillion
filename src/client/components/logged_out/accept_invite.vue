<template>
  <!-- Expired Invitation State -->
  <div v-if="!state.codeValidated" class="welcome-card">
    <h3>{{ t('bad_invite_title') }}</h3>
    <p class="instructions">{{ t('bad_invite_explanation') }}</p>

    <router-link
      class="forgot"
      :to="{ name: 'login' }"
    >
      {{ t("go_login") }}
    </router-link>
  </div>

  <!-- Password Setup Form -->
  <form
    v-else
    class="welcome-card"
    @submit.prevent="setPassword"
    novalidate
  >
    <h3>{{ t('new_account_password_title') }}</h3>
    <p class="instructions">{{ t('registration_new_password') }}</p>

    <ErrorAlert id="accept-invite-error" :error="state.passwordError ? translateError(state.passwordError) : (state.form_error ? translateError(state.form_error) : '')" />

    <div class="form-stack">
      <div class="form-field">
        <label for="invite-email">{{ t('email_label') }}</label>
        <input
          type="email"
          id="invite-email"
          class="auth-field"
          :value="state.email"
          readonly
          autocomplete="username"
          dir="ltr"
        />
      </div>

      <div class="form-field">
        <label for="invite-password" class="sr-only">{{ t('password_placeholder') }}</label>
        <input
          type="password"
          id="invite-password"
          class="auth-field"
          :placeholder="t('password_placeholder')"
          v-model="state.password"
          @blur="validatePasswordField"
          :aria-invalid="(state.passwordError || state.form_error) ? 'true' : 'false'"
          :aria-describedby="(state.passwordError || state.form_error) ? 'accept-invite-password-rules accept-invite-error' : 'accept-invite-password-rules'"
          autocomplete="new-password"
          required
        />
        <p id="accept-invite-password-rules" class="auth-field__help">
          {{ t('password_rules_help', { min: MIN_PASSWORD_LENGTH }) }}
        </p>
      </div>

      <label for="invite-password2" class="sr-only">{{ t('password2_placeholder') }}</label>
      <input
        type="password"
        id="invite-password2"
        class="auth-field"
        :placeholder="t('password2_placeholder')"
        v-model="state.password2"
        :aria-invalid="(state.passwordError || state.form_error) ? 'true' : 'false'"
        :aria-describedby="(state.passwordError || state.form_error) ? 'accept-invite-error' : undefined"
        autocomplete="new-password"
        @keyup.enter="setPassword"
        required
      />

      <button
        class="btn btn--pill btn--primary"
        type="submit"
        :aria-describedby="(state.passwordError || state.form_error) ? 'accept-invite-error' : undefined"
      >
        {{ t('set_password_button') }}
      </button>
    </div>
  </form>
</template>



<script setup>
import { inject, onBeforeMount, reactive } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useTranslation } from 'i18next-vue';
import { validatePassword, MIN_PASSWORD_LENGTH } from '@/common/validation/password';
import { ACCOUNT_CREATED_NOTICE } from '@/client/service/authn';
import ErrorAlert from './error-alert.vue';

const router = useRouter();
const route = useRoute();
const authn = inject('authn');

const { t } = useTranslation('registration', {
  keyPrefix: 'accept_invite',
});


const state = reactive({
  form_error: '',
  passwordError: '',
  invite_code: route.query.code || '',
  codeValidated: false,
  email: '',
  password: '',
  password2: '',
});

onBeforeMount(async () => {
  if ( state.invite_code ) {
    await checkInvitationCode();
  }
});
async function checkInvitationCode() {

  state.form_error = '';
  try {
    const response = await authn.check_invite_token(state.invite_code);
    if ( response.valid ) {
      state.codeValidated = true;
      state.email = response.email;
    }
    else {
      state.codeValidated = false;
      state.form_error = 'bad_token';
    }
  }
  catch (error) {
    state.codeValidated = false;
    state.form_error = 'bad_token';
    console.error("Error checking invitation code:", error);
  }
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

// Every message key this page can show. A key outside this set shows
// unknown_error, so no key is ever built from server or exception text.
const KNOWN_ERROR_KEYS = [
  'bad_token',
  'missing_password',
  'missing_password2',
  'bad_password_match',
  'password_too_short',
  'password_needs_variety',
  'unknown_error',
];

// errorName values the accept route returns that this page can explain.
// The password errorNames are the validator's own keys.
const ERROR_NAME_KEYS = {
  InvitationAcceptanceError: 'bad_token',
  password_too_short: 'password_too_short',
  password_needs_variety: 'password_needs_variety',
};

/**
 * Translates a message key to user-facing text, showing the unknown-error
 * copy for any key this page does not know.
 */
function translateError(errorKey) {
  return t(KNOWN_ERROR_KEYS.includes(errorKey) ? errorKey : 'unknown_error');
}

/**
 * Maps a rejected accept to a message key from the server's errorName.
 * The exception message is never used.
 */
function errorKeyFor(error) {
  const errorName = error?.response?.data?.errorName;
  return (typeof errorName === 'string' && Object.hasOwn(ERROR_NAME_KEYS, errorName))
    ? ERROR_NAME_KEYS[errorName]
    : 'unknown_error';
}

async function setPassword() {
  if ( ! state.password.length ) {
    state.form_error = 'missing_password';
    return;
  }
  if ( ! state.password2.length ) {
    state.form_error = 'missing_password2';
    return;
  }
  if ( state.password != state.password2 ) {
    state.form_error = 'bad_password_match';
    return;
  }

  // Validate password strength
  const passwordValidation = validatePassword(state.password);
  if (!passwordValidation.valid) {
    state.form_error = passwordValidation.errors[0];
    return;
  }

  state.form_error = '';
  try {
    const { signedIn } = await authn.accept_invitation(state.invite_code, state.password, state.email);

    // replace, not push: Back must not return to a used invitation.
    if ( signedIn ) {
      router.replace('/calendar');
    }
    else {
      router.replace({ name: 'login', query: { email: state.email, notice: ACCOUNT_CREATED_NOTICE } });
    }
  }
  catch (error) {
    state.form_error = errorKeyFor(error);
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

.form-field {
  display: flex;
  flex-direction: column;
  gap: 0.5rem; /* 8px */

  label:not(.sr-only) {
    font-size: 1rem; /* 16px */
    font-weight: var(--pav-font-weight-medium);
    color: var(--pav-text-primary);
  }
}
</style>
