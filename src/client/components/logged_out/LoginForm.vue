<script setup lang="ts">
import { reactive, inject, watch } from 'vue';
import { useTranslation } from 'i18next-vue';
import { isValidEmail } from '@/common/validation/email';
import { applySavedAccountLanguage } from '@/client/service/locale';
import { errorNameKey } from '@/client/composables/errorNameKey';
import ErrorAlert from './error-alert.vue';

interface Props {
  initialEmail?: string;
}

const props = withDefaults(defineProps<Props>(), {
  initialEmail: '',
});

const emit = defineEmits<{
  (e: 'success'): void;
  (e: 'update:email', value: string): void;
}>();

const authn = inject('authn') as any;
const { t } = useTranslation('authentication', {
  keyPrefix: 'login',
});

const ERROR_NAME_KEYS = {
  RateLimitError: 'RateLimitError',
};

const state = reactive({
  err      : '',
  email    : props.initialEmail,
  password : '',
});

// Propagate typed email to parent so sibling affordances (register/apply/forgot
// links in login.vue) can bind their ?email= query params to the live value.
// Consumer wiring lands in pv-rh4z.2.2 (login.vue update).
watch(() => state.email, (value) => {
  emit('update:email', value);
});

async function doLogin() {
  if ( state.email == '' || state.password == '' ) {
    state.err = t('MissingLogin');
    return;
  }
  if ( !isValidEmail(state.email) ) {
    state.err = t('InvalidEmail');
    return;
  }
  try {

    if ( await authn.login(state.email,state.password) ) {
      state.err = '';
      await applySavedAccountLanguage(authn);
      emit('success');
    }
    else {
      state.err = t('400');
    }
  }
  catch(error) {
    state.err = t(errorNameKey(error, ERROR_NAME_KEYS));
  }
}
</script>

<template>
  <form class="welcome-card-form"
        @submit.prevent="doLogin"
        novalidate>
    <ErrorAlert id="login-error" :error="state.err" />

    <div class="form-stack">
      <label for="login-email" class="sr-only">{{ t('email') }}</label>
      <input type="email"
             id="login-email"
             autofocus
             class="auth-field"
             :class="{ 'form-control--error': state.err }"
             :placeholder="t('email')"
             v-model="state.email"
             :aria-invalid="state.err ? 'true' : 'false'"
             :aria-describedby="state.err ? 'login-error' : undefined"
             autocomplete="email"
             required/>

      <label for="login-password" class="sr-only">{{ t('password') }}</label>
      <input type="password"
             id="login-password"
             class="auth-field"
             :class="{ 'form-control--error': state.err }"
             :placeholder="t('password')"
             v-model="state.password"
             :aria-invalid="state.err ? 'true' : 'false'"
             :aria-describedby="state.err ? 'login-error' : undefined"
             autocomplete="current-password"
             @keyup.enter="doLogin"
             required/>

      <button class="btn btn--pill btn--primary"
              type="submit"
              :aria-describedby="state.err ? 'login-error' : undefined">
        {{ t("login_button") }}
      </button>
    </div>
  </form>
</template>

<style scoped lang="scss">
.form-stack {
  display: flex;
  flex-direction: column;
  gap: 1.5rem; /* 24px */
}
</style>
