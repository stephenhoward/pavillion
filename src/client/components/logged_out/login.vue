<script setup lang="ts">
import { ref, inject, computed, onMounted, onBeforeUnmount } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useTranslation } from 'i18next-vue';
// Not named i18next: a script-setup binding with that name shadows the
// globally registered <i18next> component used in the template.
import i18n from 'i18next';
import LoginForm from './LoginForm.vue';
import PolicyLink from '@/client/components/common/PolicyLink.vue';
import { ACCOUNT_CREATED_NOTICE } from '@/client/service/authn';

const router = useRouter();
const route = useRoute();
const site_config = inject('site_config') as any;
const { t } = useTranslation('authentication', {
  keyPrefix: 'login',
});

const settings = computed(() => site_config.settings());

// Captured once from the query so the prefill and notice survive the URL
// strip in onMounted below.
const initialEmail = typeof route.query.email === 'string' ? route.query.email : undefined;
const showAccountCreated = route.query.notice === ACCOUNT_CREATED_NOTICE;

// Local reactive email, seeded from the initial query-param value. Kept in
// sync with LoginForm's <input> via the @update:email emit so the secondary
// router-links (register / apply / forgot-password) can propagate the live
// typed value through their ?email= query params.
const email = ref<string>(initialEmail ?? '');

// The status region is rendered empty and filled shortly after mount. Screen
// readers skip a live region inserted with its text already in place, and the
// email input's autofocus would otherwise leave the notice unheard.
const ACCOUNT_CREATED_ANNOUNCE_DELAY_MS = 100;
const accountCreatedMessage = ref('');
let announceTimer: ReturnType<typeof setTimeout> | undefined;

// Drop email and notice from the address (no history entry) so neither the
// address nor a reload repeats them; other query keys survive.
onMounted(() => {
  if (showAccountCreated) {
    announceTimer = setTimeout(() => {
      accountCreatedMessage.value = t('success_account_created');
    }, ACCOUNT_CREATED_ANNOUNCE_DELAY_MS);
  }
  if (!('email' in route.query) && !('notice' in route.query)) {
    return;
  }
  const { email: _email, notice: _notice, ...rest } = route.query;
  router.replace({ query: rest });
});

onBeforeUnmount(() => clearTimeout(announceTimer));

const registrationMode = computed(() => settings.value.registrationMode);

const infoDescription = computed(() => {
  const desc = settings.value.instanceDescription as Record<string, string> | undefined;
  if (!desc || typeof desc !== 'object') {
    return t('info_panel.default_description');
  }

  const currentLang = i18n.language;
  if (desc[currentLang]) {
    return desc[currentLang];
  }

  const defaultLang = settings.value.defaultLanguage;
  if (defaultLang && desc[defaultLang]) {
    return desc[defaultLang];
  }

  return t('info_panel.default_description');
});

const siteTitle = computed(() => settings.value.siteTitle || '');

function onLoginSuccess() {
  router.push('/calendar');
}
</script>

<template>
  <div class="welcome-card">
    <div class="welcome-card-main">
      <h2>{{ t('title') }}</h2>

      <div v-if="showAccountCreated"
           class="alert alert--success account-created-notice"
           :class="{ 'account-created-notice--pending': !accountCreatedMessage }"
           role="status">
        {{ accountCreatedMessage }}
      </div>

      <LoginForm :initial-email="initialEmail"
                 @update:email="(v) => email = v"
                 @success="onLoginSuccess" />

      <div v-if="registrationMode === 'open' || registrationMode === 'apply'"
           class="secondary-actions">
        <router-link v-if="registrationMode === 'open'"
                     class="btn btn--pill btn--secondary"
                     :to="{ name: 'register', query: { email: email }}">
          {{ t("register_button") }}
        </router-link>
        <router-link v-if="registrationMode === 'apply'"
                     class="btn btn--pill btn--secondary"
                     :to="{ name: 'register-apply', query: { email: email }}">
          {{ t("apply_button") }}
        </router-link>
      </div>

      <router-link class="forgot"
                   :to="{ name: 'forgot_password', query: { email: email }}">
        {{ t("forgot_password") }}
      </router-link>
    </div>

    <aside class="welcome-card-info"
           :aria-label="t('info_panel.welcome') + ' ' + siteTitle">
      <h3 v-if="siteTitle">{{ t('info_panel.welcome') }} {{ siteTitle }}</h3>

      <p>{{ infoDescription }}</p>

      <p>
        <i18next :translation="t('info_panel.powered_by')">
          <template #link>
            <a href="https://pavillion.social"
               target="_blank"
               rel="noopener noreferrer">Pavillion</a>
          </template>
        </i18next>
      </p>

      <PolicyLink source="login" />

      <a href="https://pavillion.social"
         target="_blank"
         rel="noopener noreferrer"
         class="learn-more">
        {{ t('info_panel.learn_more') }}
      </a>

    </aside>
  </div>
</template>

<style scoped lang="scss">
.account-created-notice {
  margin-block-end: var(--pav-space-6);

  // Empty until the text arrives: stay in the document (so the live region
  // is registered) but take no visible space and show no empty box.
  &--pending {
    padding: 0;
    margin: 0;
    border: 0;
    block-size: 0;
    overflow: hidden;
  }
}

.secondary-actions {
  display: flex;
  flex-direction: column;
  gap: var(--pav-space-4);
  margin-block-start: var(--pav-space-6);
}
</style>
