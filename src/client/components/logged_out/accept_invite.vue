<template>
  <!-- Check in flight -->
  <div v-if="state.check === 'checking'" class="welcome-card">
    <p class="confirm-message" role="status" aria-live="polite">{{ t('checking') }}</p>
  </div>

  <!-- Refused invitation: one message whatever the cause -->
  <div v-else-if="state.check === 'invalid'" class="welcome-card">
    <h3 ref="resultHeading" tabindex="-1">{{ t('bad_invite_title') }}</h3>
    <p class="instructions" role="alert">{{ t('bad_invite_explanation') }}</p>

    <router-link
      class="forgot"
      :to="{ name: 'login' }"
    >
      {{ t("go_login") }}
    </router-link>
  </div>

  <!-- Rate limited / check could not be completed -->
  <div v-else-if="state.check === 'rate_limited' || state.check === 'failed'" class="welcome-card">
    <h3 ref="resultHeading" tabindex="-1">
      {{ t(state.check === 'rate_limited' ? 'rate_limited_title' : 'check_failed_title') }}
    </h3>
    <p class="instructions" role="alert">
      {{ t(state.check === 'rate_limited' ? 'rate_limited' : 'check_failed') }}
    </p>

    <button type="button" class="btn btn--pill btn--primary" @click="checkInvitationCode">
      {{ t('try_again') }}
    </button>

    <router-link
      class="forgot"
      :to="{ name: 'login' }"
    >
      {{ t("go_login") }}
    </router-link>
  </div>

  <!-- Accepting would replace this session, so it has to end first -->
  <div v-else-if="state.signedInAs" class="welcome-card">
    <h3 ref="resultHeading" tabindex="-1">{{ t('signed_in_title') }}</h3>
    <p class="instructions signed-in">{{ t('signed_in_explanation', { email: state.signedInAs }) }}</p>

    <button type="button" class="btn btn--pill btn--primary" @click="signOut">
      {{ t('sign_out_button') }}
    </button>
  </div>

  <!-- Password Setup Form -->
  <form
    v-else
    class="welcome-card"
    @submit.prevent="setPassword"
    novalidate
  >
    <h3 ref="resultHeading" tabindex="-1">{{ t('new_account_password_title') }}</h3>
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
import { inject, nextTick, onBeforeMount, reactive, ref } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useTranslation } from 'i18next-vue';
import { validatePassword, MIN_PASSWORD_LENGTH } from '@/common/validation/password';
import { ACCOUNT_CREATED_NOTICE } from '@/client/service/authn';
import { resetUserStores } from '@/client/stores/reset-user-stores';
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
  // 'checking' | 'valid' | 'invalid' | 'rate_limited' | 'failed'
  check: route.query.code ? 'checking' : 'invalid',
  email: '',
  // The signed-in account's email, or null when signed out.
  signedInAs: authn.userEmail(),
  password: '',
  password2: '',
  submitting: false,
});

// Template ref to the heading of whichever result view is showing. After the
// check settles focus moves here so a screen reader announces the result
// that replaced the in-flight status line.
const resultHeading = ref(null);

onBeforeMount(async () => {
  if ( state.invite_code ) {
    await checkInvitationCode();
  }
});

/**
 * Classifies a rejected invitation check from the server's errorName and
 * status. Only a code the server refuses is 'invalid'; anything unexplained
 * is 'failed' so it never tells someone to ask for a new invitation.
 */
function checkOutcomeFor(error) {
  if ( error?.response?.data?.errorName === 'InvalidInviteCodeError' ) {
    return 'invalid';
  }
  if ( error?.response?.data?.errorName === 'RateLimitError' || error?.response?.status === 429 ) {
    return 'rate_limited';
  }
  return 'failed';
}

async function checkInvitationCode() {

  state.form_error = '';
  state.check = 'checking';
  try {
    const response = await authn.check_invite_token(state.invite_code);
    if ( response?.valid === true ) {
      state.check = 'valid';
      state.email = response.email;
    }
    else {
      state.check = 'invalid';
    }
  }
  catch (error) {
    // Not logged: the request URL carries the invitation code.
    state.check = checkOutcomeFor(error);
  }
  await nextTick();
  resultHeading.value?.focus();
}

async function signOut() {
  // Same order as the logout view: the stores re-read storage on reset.
  // That view is not used here because it leaves the page and loses the code.
  authn.logout();
  resetUserStores();
  state.signedInAs = null;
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

// Every message key this page can show. A key outside this set shows
// unknown_error, so no key is ever built from server or exception text.
const KNOWN_ERROR_KEYS = [
  'bad_token',
  'missing_password',
  'missing_password2',
  'bad_password_match',
  'password_too_short',
  'password_needs_variety',
  'rate_limited',
  'unknown_error',
];

// errorName values the accept route returns that this page can explain.
// The password errorNames are the validator's own keys.
const ERROR_NAME_KEYS = {
  InvitationAcceptanceError: 'bad_token',
  RateLimitError: 'rate_limited',
  password_too_short: 'password_too_short',
  password_needs_variety: 'password_needs_variety',
};

/**
 * Translates a message key to user-facing text, showing the unknown-error
 * copy for any key this page does not know.
 */
function translateError(errorKey) {
  return t(KNOWN_ERROR_KEYS.includes(errorKey) ? errorKey : 'unknown_error', { min: MIN_PASSWORD_LENGTH });
}

/**
 * Maps a rejected accept to a message key from the server's errorName.
 * The exception message is never used.
 */
function errorKeyFor(error) {
  const errorName = error?.response?.data?.errorName;
  if (typeof errorName === 'string' && Object.hasOwn(ERROR_NAME_KEYS, errorName)) {
    return ERROR_NAME_KEYS[errorName];
  }
  return error?.response?.status === 429 ? 'rate_limited' : 'unknown_error';
}

async function setPassword() {
  if ( state.submitting ) {
    return;
  }
  // Someone may have signed in from another tab since the form was shown.
  state.signedInAs = authn.userEmail();
  if ( state.signedInAs ) {
    await nextTick();
    resultHeading.value?.focus();
    return;
  }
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
  state.submitting = true;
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
  finally {
    state.submitting = false;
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

// A long address must wrap rather than overflow the card.
.signed-in {
  overflow-wrap: anywhere;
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
