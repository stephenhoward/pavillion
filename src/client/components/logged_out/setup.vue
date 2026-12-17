<template>
  <div class="setup-container">
    <!-- Success State -->
    <div v-if="state.setupComplete" class="welcome-card">
      <SuccessState>
        <h3 class="success-heading">{{ t('success_title') }}</h3>
        <p class="success-message">{{ t('success_message') }}</p>
      </SuccessState>

      <button class="btn btn--primary" type="button" @click="navigateToLogin">
        {{ t('continue_to_login') }}
      </button>
    </div>

    <!-- Language Selection -->
    <div v-else-if="!state.languageSelected" class="welcome-card">
      <h3>{{ t('language_select_title') }}</h3>
      <p class="instructions">{{ t('language_select_description') }}</p>

      <div class="form-stack">
        <div class="form-field">
          <label for="setup-language-select">{{ t('language_label') }}</label>
          <select
            id="setup-language-select"
            v-model="state.defaultLanguage"
            @change="selectLanguage(state.defaultLanguage)"
          >
            <option
              v-for="lang in AVAILABLE_LANGUAGES"
              :key="lang.code"
              :value="lang.code"
            >
              {{ lang.nativeName }}
            </option>
          </select>
        </div>

        <button class="btn btn--primary" type="button" @click="proceedToSetup">
          {{ t('continue_button') }}
        </button>
      </div>
    </div>

    <!-- Setup Form -->
    <form
      v-else
      class="welcome-card"
      @submit.prevent="handleSubmit"
      novalidate
    >
      <h3>{{ t('title') }}</h3>
      <p class="instructions">{{ t('description') }}</p>

      <ErrorAlert
        id="setup-error"
        :error="displayedError ? translateError(displayedError) : ''"
      />

      <div class="form-stack">
        <div class="form-field">
          <label for="setup-token">{{ t('setup_token_label') }}</label>
          <input
            type="text"
            id="setup-token"
            class="auth-field"
            :class="{ 'form-control--error': invalidField === 'token' }"
            v-model="state.setupToken"
            :aria-invalid="invalidField === 'token' ? 'true' : 'false'"
            :aria-describedby="invalidField === 'token' ? 'setup-token-description setup-error' : 'setup-token-description'"
            autocomplete="off"
            spellcheck="false"
            required
          />
          <div id="setup-token-description" class="auth-field__help">{{ t('setup_token_description') }}</div>
        </div>

        <label for="setup-email" class="sr-only">{{ t('email_label') }}</label>
        <input
          type="email"
          id="setup-email"
          class="auth-field"
          :class="{ 'form-control--error': invalidField === 'email' }"
          :placeholder="t('email_placeholder')"
          v-model="state.email"
          :aria-invalid="invalidField === 'email' ? 'true' : 'false'"
          :aria-describedby="invalidField === 'email' ? 'setup-error' : undefined"
          autocomplete="email"
          required
        />

        <label for="setup-password" class="sr-only">{{ t('password_label') }}</label>
        <input
          type="password"
          id="setup-password"
          class="auth-field"
          :class="{ 'form-control--error': invalidField === 'password' }"
          :placeholder="t('password_placeholder')"
          v-model="state.password"
          @blur="validatePasswordField"
          :aria-invalid="invalidField === 'password' ? 'true' : 'false'"
          :aria-describedby="invalidField === 'password' ? 'setup-error' : undefined"
          autocomplete="new-password"
          required
        />

        <label for="setup-password-confirm" class="sr-only">{{ t('password_confirm_label') }}</label>
        <input
          type="password"
          id="setup-password-confirm"
          class="auth-field"
          :class="{ 'form-control--error': invalidField === 'password' }"
          :placeholder="t('password_confirm_placeholder')"
          v-model="state.passwordConfirm"
          :aria-invalid="invalidField === 'password' ? 'true' : 'false'"
          :aria-describedby="invalidField === 'password' ? 'setup-error' : undefined"
          autocomplete="new-password"
          required
        />

        <div class="form-field">
          <label for="setup-site-title">{{ t('site_title_label') }}</label>
          <input
            type="text"
            id="setup-site-title"
            class="auth-field"
            :class="{ 'form-control--error': invalidField === 'siteTitle' }"
            :placeholder="t('site_title_placeholder')"
            v-model="state.siteTitle"
            :aria-invalid="invalidField === 'siteTitle' ? 'true' : 'false'"
            :aria-describedby="invalidField === 'siteTitle' ? 'setup-site-title-description setup-error' : 'setup-site-title-description'"
            required
          />
          <div id="setup-site-title-description" class="auth-field__help">{{ t('site_title_description') }}</div>
        </div>

        <div class="form-field">
          <label for="setup-registration-mode">{{ t('registration_mode_label') }}</label>
          <select
            id="setup-registration-mode"
            v-model="state.registrationMode"
            aria-describedby="setup-registration-mode-description"
            required
          >
            <option value="open">{{ t('registration_mode_open') }}</option>
            <option value="apply">{{ t('registration_mode_apply') }}</option>
            <option value="invitation">{{ t('registration_mode_invitation') }}</option>
            <option value="closed">{{ t('registration_mode_closed') }}</option>
          </select>
          <div id="setup-registration-mode-description" class="auth-field__help">{{ t('registration_mode_description') }}</div>
        </div>

        <div class="button-group">
          <button class="btn btn--secondary" type="button" @click="goBackToLanguage">
            {{ t('back_button') }}
          </button>
          <button
            class="btn btn--primary"
            type="submit"
            :disabled="state.submitting"
            :aria-describedby="displayedError ? 'setup-error' : undefined"
          >
            {{ state.submitting ? t('submitting_button') : t('submit_button') }}
          </button>
        </div>
      </div>
    </form>
  </div>
</template>

<script setup>
import { inject, reactive, computed, onMounted } from 'vue';
import { useTranslation } from 'i18next-vue';
import i18next from 'i18next';
import { MIN_PASSWORD_LENGTH, validatePassword } from '@/common/validation/password';
import { isValidEmail } from '@/common/validation/email';
import { AVAILABLE_LANGUAGES, getBrowserLanguage } from '@/common/i18n/languages';
import SetupService from '@/client/service/setup';
import ErrorAlert from './error-alert.vue';
import SuccessState from './success-state.vue';

// Allow injection of setup service for testing
const injectedSetupService = inject('setupService', null);
const setupService = injectedSetupService || new SetupService();

const { t } = useTranslation('setup');

// Detect browser language for initial setup screen
const detectedLanguage = getBrowserLanguage();

const state = reactive({
  setupToken: '',
  email: '',
  password: '',
  passwordConfirm: '',
  siteTitle: '',
  registrationMode: 'invitation',
  defaultLanguage: detectedLanguage,
  languageSelected: false,
  formError: '',
  passwordError: '',
  submitting: false,
  setupComplete: false,
});

// The error key currently shown in the alert; a blur-time password error wins.
const displayedError = computed(() => state.passwordError || state.formError);

// Which input the displayed error is about. Errors tied to no single field
// (e.g. setup_already_completed, unknown server errors) map to none.
const ERROR_FIELDS = {
  error_missing_setup_token: 'token',
  setup_token_invalid: 'token',
  error_missing_email: 'email',
  error_invalid_email: 'email',
  error_missing_password: 'password',
  error_missing_password_confirm: 'password',
  error_passwords_mismatch: 'password',
  password_too_short: 'password',
  password_needs_variety: 'password',
  error_missing_site_title: 'siteTitle',
};
const invalidField = computed(() => ERROR_FIELDS[displayedError.value] || '');

// Set UI language to browser language on mount
onMounted(() => {
  i18next.changeLanguage(detectedLanguage);
});

/**
 * Selects a language and updates the UI immediately.
 */
function selectLanguage(langCode) {
  state.defaultLanguage = langCode;
  i18next.changeLanguage(langCode);
}

/**
 * Proceeds from language selection to the main setup form.
 */
function proceedToSetup() {
  state.languageSelected = true;
}

/**
 * Goes back to language selection from the main setup form.
 */
function goBackToLanguage() {
  state.languageSelected = false;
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
    // Use the first error
    state.passwordError = validation.errors[0];
  }
  else {
    state.passwordError = '';
  }
}

// Every code the page may show, mapped to its translation key. Anything not
// listed (including server or exception text) becomes error_unknown.
const ERROR_KEYS = {
  error_missing_setup_token: 'error_missing_setup_token',
  error_missing_email: 'error_missing_email',
  error_invalid_email: 'error_invalid_email',
  error_missing_password: 'error_missing_password',
  error_missing_password_confirm: 'error_missing_password_confirm',
  error_missing_site_title: 'error_missing_site_title',
  error_passwords_mismatch: 'error_passwords_mismatch',
  password_too_short: 'password_too_short',
  password_needs_variety: 'password_needs_variety',
  setup_token_invalid: 'error_setup_token_invalid',
  setup_already_completed: 'error_setup_already_completed',
};

/**
 * Translates error codes to user-facing messages.
 */
function translateError(errorKey) {
  const key = typeof errorKey === 'string' && Object.hasOwn(ERROR_KEYS, errorKey)
    ? ERROR_KEYS[errorKey]
    : 'error_unknown';
  return t(key, { min: MIN_PASSWORD_LENGTH });
}

/**
 * Validates the form before submission.
 * @returns {boolean} True if form is valid
 */
function validateForm() {
  // Required field validation
  if (!state.setupToken.trim()) {
    state.formError = 'error_missing_setup_token';
    return false;
  }

  if (!state.email) {
    state.formError = 'error_missing_email';
    return false;
  }

  if (!isValidEmail(state.email)) {
    state.formError = 'error_invalid_email';
    return false;
  }

  if (!state.password) {
    state.formError = 'error_missing_password';
    return false;
  }

  if (!state.passwordConfirm) {
    state.formError = 'error_missing_password_confirm';
    return false;
  }

  if (!state.siteTitle) {
    state.formError = 'error_missing_site_title';
    return false;
  }

  // Password validation
  const passwordValidation = validatePassword(state.password);
  if (!passwordValidation.valid) {
    state.formError = passwordValidation.errors[0];
    return false;
  }

  // Password match validation
  if (state.password !== state.passwordConfirm) {
    state.formError = 'error_passwords_mismatch';
    return false;
  }

  return true;
}

/**
 * Navigates to the login page using a full page reload.
 * This is necessary because the router's global navigation guard
 * blocks vue-router navigation while isSetupMode is true.
 */
function navigateToLogin() {
  window.location.href = '/auth/login';
}

/**
 * Handles form submission.
 */
async function handleSubmit() {
  state.formError = '';

  if (!validateForm()) {
    return;
  }

  state.submitting = true;

  try {
    await setupService.completeSetup({
      email: state.email,
      password: state.password,
      siteTitle: state.siteTitle,
      registrationMode: state.registrationMode,
      defaultLanguage: state.defaultLanguage,
      setupToken: state.setupToken.trim(),
    });

    // Show success state
    state.setupComplete = true;
  }
  catch (error) {
    let errorMessage = 'error_unknown';

    if (error instanceof Error) {
      errorMessage = error.message;
    }
    else if (typeof error === 'string') {
      errorMessage = error;
    }

    state.formError = errorMessage;
  }
  finally {
    state.submitting = false;
  }
}
</script>

<style scoped lang="scss">
.setup-container {
  display: flex;
  justify-content: center;
  width: 100%;
}

.instructions {
  font-size: 1.125rem; /* 18px */
  color: var(--pav-color-stone-600);
  margin-bottom: 2rem; /* 32px */
  text-align: center;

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

  label {
    font-size: 1rem; /* 16px */
    font-weight: var(--pav-font-weight-medium);
    color: var(--pav-color-stone-800);

    @media (prefers-color-scheme: dark) {
      color: var(--pav-color-stone-200);
    }
  }

  select {
    width: 100%;
    border-radius: 9999px; /* Pill shape */
    border: 1px solid var(--pav-color-stone-300);
    padding: 1.125rem 1.5rem; /* 18px 24px */
    font-size: 1.125rem; /* 18px */
    background-color: white;
    color: var(--pav-color-stone-900);
    cursor: pointer;
    transition: all 0.2s ease-in-out;

    &:focus {
      outline: none;
      border-color: var(--pav-color-orange-400);
      box-shadow: var(--pav-shadow-focus-brand);
    }

    @media (prefers-color-scheme: dark) {
      background-color: var(--pav-color-stone-700);
      border-color: var(--pav-color-stone-600);
      color: var(--pav-color-stone-100);
    }
  }
}

.button-group {
  display: flex;
  gap: 1rem; /* 16px */
  margin-top: 0.5rem;

  button {
    flex: 1;
  }

  .btn--secondary {
    &:hover:not(:disabled) {
      border-color: var(--pav-color-orange-400);
      color: var(--pav-color-orange-600);
    }

    @media (prefers-color-scheme: dark) {
      &:hover:not(:disabled) {
        border-color: var(--pav-color-orange-400);
        color: var(--pav-color-orange-400);
      }
    }
  }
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
