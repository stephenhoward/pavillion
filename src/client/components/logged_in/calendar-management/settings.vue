<template>
  <div class="settings-tab">
    <div role="status" aria-live="polite">
      <!-- Error Display -->
      <div v-if="state.error" class="alert alert--error">
        {{ state.error }}
      </div>

      <!-- Success Display -->
      <div v-if="state.success" class="alert alert--success">
        {{ state.success }}
      </div>
    </div>

    <!-- Loading State -->
    <LoadingMessage v-if="state.isLoading || !localCalendar" :description="t('loading')" />

    <!-- Settings Form -->
    <div v-else class="settings-content">
      <div class="settings-container">
        <!-- Calendar Title & Description (Translatable) -->
        <div class="setting-card">
          <h2 class="setting-label">{{ t('calendar_content_section') }}</h2>
          <p class="input-description">{{ t('calendar_title_help') }}</p>

          <LanguageTabSelector
            ref="contentLangTabs"
            v-model="currentLanguage"
            :languages="localCalendar ? localCalendar.getLanguages() : []"
            :errored-tabs="erroredTabs"
            @add-language="openLanguagePicker"
            @remove-language="removeLanguage"
          />

          <div
            :id="contentLangTabs?.panelId(currentLanguage)"
            role="tabpanel"
            :aria-labelledby="contentLangTabs?.tabId(currentLanguage)"
            :dir="iso6391.getDir(currentLanguage) === 'rtl' ? 'rtl' : 'ltr'"
            class="translatable-fields translatable-form-fields"
          >
            <div class="form-field">
              <label class="field-label" :for="`calendarTitle-${currentLanguage}`">
                {{ t('calendar_title_label') }}
              </label>
              <input
                :id="`calendarTitle-${currentLanguage}`"
                type="text"
                class="setting-input"
                v-model="localCalendar.content(currentLanguage).name"
                :placeholder="t('calendar_title_placeholder')"
              />
            </div>

            <div class="form-field">
              <label class="field-label" :for="`calendarDescription-${currentLanguage}`">
                {{ t('calendar_description_label') }}
              </label>
              <p class="input-description">{{ t('calendar_description_help') }}</p>
              <textarea
                :id="`calendarDescription-${currentLanguage}`"
                class="setting-textarea"
                v-model="localCalendar.content(currentLanguage).description"
                :placeholder="t('calendar_description_placeholder')"
                rows="3"
              />
            </div>

            <button
              v-if="localCalendar && localCalendar.getLanguages().length > 1"
              type="button"
              class="remove-translation-link"
              @click="removeLanguage(currentLanguage)"
            >
              {{ t('remove_language', { language: languageDisplayName(currentLanguage, i18next.language) }) }}
            </button>
          </div>
        </div>

        <!-- Default Date Range -->
        <div class="setting-card">
          <h2 id="defaultDateRange-label" class="setting-label">{{ t('default_date_range_label') }}</h2>
          <p id="defaultDateRange-help" class="input-description">{{ t('default_date_range_help') }}</p>
          <select
            id="defaultDateRange"
            aria-labelledby="defaultDateRange-label"
            aria-describedby="defaultDateRange-help"
            class="setting-select"
            v-model="state.defaultDateRange"
          >
            <option v-if="!savedState?.defaultDateRange" value="">
              {{ t('default_date_range_instance') }}
            </option>
            <option v-for="range in DEFAULT_DATE_RANGES" :key="range" :value="range">
              {{ t(`date_range_${range}`) }}
            </option>
          </select>
        </div>

        <!-- Default audience for new events. The group's legend is the card's heading. -->
        <div class="setting-card">
          <AudienceRadioGroup
            v-model="state.defaultEventAudience"
            :legend="t('default_audience_label')"
            heading-class="setting-label"
            aria-describedby="defaultAudience-help"
          />
          <p id="defaultAudience-help" class="input-description">{{ t('default_audience_help') }}</p>
        </div>

        <!--
          Listed on the instance's calendar list (/discover).

          The heading holds the checkbox's label so the heading text is a tap
          target too. The help text's "still public" sentence is load-bearing:
          unlisting takes the calendar off one list and nothing more.
        -->
        <div class="setting-card">
          <div class="setting-checkbox-row">
            <h2 class="setting-label">
              <label for="listed">{{ t('listed_label') }}</label>
            </h2>
            <input
              id="listed"
              type="checkbox"
              class="setting-checkbox"
              aria-describedby="listed-help"
              v-model="state.listed"
            />
          </div>
          <p id="listed-help" class="input-description">{{ t('listed_help') }}</p>
        </div>

        <!-- Default Event Image -->
        <div class="setting-card">
          <h2 class="setting-label">{{ t('default_event_image_label') }}</h2>
          <p class="input-description">{{ t('default_event_image_help') }}</p>

          <!--
            Preview of the staged image. An upload is shown from the local file
            until a Save attaches it, because the server does not serve it
            before then. The frame is one fixed size for both, so the change
            from one to the other moves nothing. alt="" for the same reason as
            in EventImage: the owner has just picked this picture.
          -->
          <div v-if="state.defaultEventImage" class="default-image-preview">
            <div class="default-image-frame">
              <img
                v-if="state.uploadPreviewUrl"
                :src="state.uploadPreviewUrl"
                alt=""
              />
              <EventImage
                v-else
                :media="state.defaultEventImage"
                size="medium"
              />
            </div>
            <button
              ref="removeImageButton"
              type="button"
              class="remove-image-btn"
              @click="removeDefaultImage"
            >
              {{ t('default_event_image_remove_button') }}
            </button>
          </div>

          <!-- Upload zone (shown when no image is set) -->
          <div v-else ref="imageUploadArea" class="default-image-upload">
            <ImageUpload
              :calendar-id="props.calendarId"
              :multiple="false"
              @upload-complete="handleDefaultImageUpload"
            />
          </div>

          <!--
            Alt text for the default image is per-language content on the
            calendar, so it follows the language tab chosen in the content card
            above rather than carrying a selector of its own — the editor's own
            textarea label names that language, which is what keeps it
            unambiguous this far from the tabs. Its description is content and
            is sent with the rest of the calendar's content when the owner
            taps Save.
          -->
          <div
            v-if="state.defaultEventImage && localCalendar"
            class="default-image-alt"
          >
            <ImageAltEditor
              :model="localCalendar"
              :language="currentLanguage"
            />
          </div>
        </div>

        <!--
          Extended Features: rendered only while the gate is open.

          A closed gate is shown where the gated feature is used — the Widget
          page's funding upsell (widget-domains.vue), where the owner meets
          embedding — not here. A new calendar's first visit to General should
          not open with a funding ask. An unknown gate renders nothing either:
          an unreadable funding state is not an uncovered one.

          No standing "these features need funding" line under the heading: on
          an instance that does not charge at all every gate is open, and the
          badge below is the whole truth.

          What the calendar may do comes from the feature gate; the badge
          wording comes from the display status, which is the only thing that
          vocabulary decides.
        -->
        <div v-if="extendedFeaturesAccess === 'granted'" class="setting-card">
          <h2 class="setting-label">
            {{ t('extended_features_label') }}
          </h2>

          <div class="setting-extended-status">
            <span class="setting-badge setting-badge--enabled">
              {{ t(extendedFeaturesBadgeKey) }}
            </span>

            <template v-if="canCancelPlan">
              <template v-if="!state.showDisableConfirm">
                <button
                  type="button"
                  class="setting-disable-btn"
                  @click="state.showDisableConfirm = true"
                >
                  {{ t('extended_features_disable_button') }}
                </button>
              </template>
              <div v-else class="setting-confirm">
                <p class="setting-confirm-message">{{ t('confirm_disable_message') }}</p>
                <div class="setting-confirm-actions">
                  <button
                    type="button"
                    class="setting-disable-btn"
                    :disabled="state.isDisabling"
                    @click="disableExtendedFeatures"
                  >
                    {{ state.isDisabling ? t('extended_features_disabling') : t('confirm_disable_button') }}
                  </button>
                  <button
                    type="button"
                    class="setting-cancel-btn"
                    :disabled="state.isDisabling"
                    @click="state.showDisableConfirm = false"
                  >
                    {{ t('confirm_cancel_button') }}
                  </button>
                </div>
              </div>
            </template>
          </div>
        </div>
      </div>

      <!--
        Every control above edits local state only; this Save sends all of it
        in one request. Extended Features is not a setting of this calendar
        and keeps its own immediate actions.

        The status and the error are siblings, both always mounted so that
        assistive technology announces their text when it changes; nesting the
        alert in the status would re-announce every status change as an alert.
        The button is never disabled while saving — that would drop focus.
      -->
      <div class="save-bar">
        <div class="save-bar__status" role="status">{{ saveStatusText }}</div>
        <div class="save-bar__error" role="alert">{{ saveErrorText }}</div>
        <button
          ref="saveButton"
          type="button"
          class="btn btn--primary"
          @click="saveSettings"
        >
          {{ t('save_button') }}
        </button>
      </div>
    </div>
  </div>

  <LanguagePicker
    v-if="showLanguagePicker"
    :languages="availableLanguages"
    :selectedLanguages="localCalendar ? localCalendar.getLanguages() : []"
    @select="handleAddLanguage"
    @close="closeLanguagePicker"
  />

  <!-- Asked by the route guards before unsaved changes are discarded -->
  <ModalLayout
    v-if="showUnsavedChangesDialog"
    :title="tEditor('unsaved_changes_title')"
    :aria-describedby="leaveMessageId"
    @close="stayOnPage"
  >
    <div class="leave-dialog">
      <p :id="leaveMessageId" class="dialog-description">{{ tEditor('unsaved_changes_message') }}</p>
      <div class="dialog-actions">
        <PillButton variant="ghost" autofocus @click="stayOnPage">
          {{ tEditor('unsaved_changes_cancel') }}
        </PillButton>
        <PillButton variant="danger" @click="confirmLeave">
          {{ tEditor('unsaved_changes_confirm') }}
        </PillButton>
      </div>
    </div>
  </ModalLayout>
</template>

<script setup lang="ts">
import { reactive, ref, computed, watch, nextTick, onBeforeUnmount, onMounted, useId } from 'vue';
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router';
import { useTranslation } from 'i18next-vue';
import i18next from 'i18next';
import iso6391 from 'iso-639-1-dir';
import { languageDisplayName } from '@/common/i18n/language-names';
import { Calendar, CalendarContent, DEFAULT_DATE_RANGES } from '@/common/model/calendar';
import type { DefaultDateRange } from '@/common/model/calendar';
import type { EventAudience } from '@/common/model/events';
import type { Media } from '@/common/model/media';
import type { FundingGatedFeature } from '@/common/model/funding-plan';
import { ValidationError } from '@/common/exceptions/base';
import CalendarService from '@/client/service/calendar';
import FundingService from '@/client/service/funding';
import type { UploadResult } from '@/client/service/media';
import { useLanguageManagement } from '@/client/composables/useLanguageManagement';
import { useUnsavedChanges } from '@/client/composables/useUnsavedChanges';
import LoadingMessage from '@/client/components/common/loading_message.vue';
import ModalLayout from '@/client/components/common/modal.vue';
import PillButton from '@/client/components/common/pill-button.vue';
import AudienceRadioGroup from '@/client/components/common/audience-radio-group.vue';
import ImageUpload from '@/client/components/common/media/image-upload.vue';
import EventImage from '@/client/components/common/media/event-image.vue';
import ImageAltEditor from '@/client/components/common/media/ImageAltEditor.vue';
import { clearImageAlt } from '@/client/components/common/media/image-alt';
import LanguageTabSelector from '@/client/components/common/language-tab-selector.vue';
import LanguagePicker from '@/client/components/common/language-picker.vue';
import { useFundingAccess } from '@/client/composables/useFundingAccess';
import { useCheckoutReturn } from '@/client/composables/useCheckoutReturn';

// Props
const props = defineProps<{
  calendarId: string;
}>();

// Translations
const { t } = useTranslation('calendars', {
  keyPrefix: 'settings',
});
// The leave dialog says what the event editor's does.
const { t: tEditor } = useTranslation('event_editor', {
  keyPrefix: 'editor',
});

// Services
const calendarService = new CalendarService();
const fundingService = new FundingService();

// The calendar's funding gate. `extendedFeaturesAccess` decides what the
// section may offer; `fundingStatus` only labels it. They are separate reads
// because they answer separate questions and are allowed to disagree.
const {
  status: fundingStatus,
  accessState: fundingAccessState,
  ensureLoaded: ensureFundingLoaded,
  refresh: refreshFundingAccess,
} = useFundingAccess(props.calendarId);

// Local calendar clone for translatable content editing
const localCalendar = ref<Calendar | null>(null);
const contentLangTabs = ref<InstanceType<typeof LanguageTabSelector> | null>(null);
const imageUploadArea = ref<HTMLElement | null>(null);
const removeImageButton = ref<HTMLButtonElement | null>(null);
const saveButton = ref<HTMLButtonElement | null>(null);
const leaveMessageId = useId();

/** Why the last Save failed: the request did not go through, or the server refused a value. */
type SaveFailure = 'request' | 'invalid';

// Component state
const state = reactive<{
  isLoading: boolean;
  isSaving: boolean;
  /** Set by a failed Save; cleared by the next Save attempt or the next edit. */
  saveFailed: SaveFailure | null;
  /** Whether a Save has confirmed the screen matches the server since load. */
  hasSavedOnce: boolean;
  /** Blanks the status for one frame so an unchanged text is announced again. */
  reannounce: boolean;
  /** Load errors and Extended Features messages. Save outcomes go to the save bar. */
  error: string;
  success: string;
  /** Empty while the calendar has no window of its own and uses the instance default. */
  defaultDateRange: DefaultDateRange | '';
  /** Whether the calendar appears on the instance's public calendar list. */
  listed: boolean;
  /** The audience a new event on this calendar starts on. */
  defaultEventAudience: EventAudience;
  /** The default image as staged here; `defaultEventImageId` is what Save sends. */
  defaultEventImage: Media | null;
  defaultEventImageId: string | null;
  /** Blob URL of an upload no Save has attached yet. */
  uploadPreviewUrl: string | null;
  isDisabling: boolean;
  showDisableConfirm: boolean;
}>({
  isLoading: false,
  isSaving: false,
  saveFailed: null,
  hasSavedOnce: false,
  reannounce: false,
  error: '',
  success: '',
  defaultDateRange: '',
  listed: true,
  defaultEventAudience: 'open',
  defaultEventImage: null,
  defaultEventImageId: null,
  uploadPreviewUrl: null,
  isDisabling: false,
  showDisableConfirm: false,
});

/**
 * The registry key this section gates on.
 *
 * Annotated so that the string is checked against `FUNDING_GATED_FEATURES`
 * here, in the script, rather than only where it is consumed: a renamed or
 * removed key is a compile error at this line.
 */
const EXTENDED_FEATURE: FundingGatedFeature = 'widget_embedding';

/**
 * The gate answer this section is about.
 *
 * "Extended features" is the user-facing name for the funding-gated set, and
 * widget embedding is the whole of that set today. When a second feature is
 * registered this becomes a fold over the registry rather than one key.
 */
const extendedFeaturesAccess = computed(() => fundingAccessState(EXTENDED_FEATURE));

/**
 * Whether there is a plan to cancel.
 *
 * This is the one place a control's presence follows the display status, and
 * it is not an entitlement check: what the calendar may do is already settled
 * by `extendedFeaturesAccess`. The question here is which funding relationship
 * grants it, because only a plan is something the owner can end — an admin
 * exemption and a grant have nothing to cancel.
 */
const canCancelPlan = computed(() => fundingStatus.value === 'covered');

/**
 * Which badge names the granted state. Display vocabulary only — nothing about
 * what the calendar may do is decided here.
 *
 * Every status is listed so that a new `FundingStatus` value fails to compile
 * here instead of silently inheriting the "enabled" wording. `null` is the
 * not-yet-loaded value, which the granted branch never renders.
 */
const extendedFeaturesBadgeKey = computed(() => {
  const status = fundingStatus.value;
  switch (status) {
    case 'admin_exempt':
      return 'extended_features_admin_exempt';
    case 'grant':
      return 'extended_features_grant';
    case 'covered':
    case 'not_covered':
    case null:
      return 'extended_features_enabled';
    default: {
      const unhandled: never = status;
      throw new Error(`Unhandled funding status: ${String(unhandled)}`);
    }
  }
});

// Language management composable. Entity-level side effects (adding/dropping
// per-language content on the calendar) are wired through the hooks; the
// composable owns only UI state (active languages, current selection,
// picker modal visibility). Destructured so refs auto-unwrap in the
// template.
const {
  languages,
  availableLanguages,
  currentLanguage,
  showLanguagePicker,
  addLanguage,
  removeLanguage,
  openLanguagePicker,
  closeLanguagePicker,
} = useLanguageManagement({
  onLanguageAdded: (language) => {
    if (!localCalendar.value) return;
    if (localCalendar.value.getLanguages().includes(language)) return;
    localCalendar.value.addContent(new CalendarContent(language, '', ''));
  },
  onLanguageRemoved: (language) => {
    if (!localCalendar.value) return;
    localCalendar.value.dropContent(language);
    focusCurrentLanguageTab();
  },
});

/**
 * Moves focus to the selected language tab. Removing a language takes its tab,
 * and possibly the Remove link, off the page; without this focus falls to body.
 */
const focusCurrentLanguageTab = async () => {
  await nextTick();
  const tabId = contentLangTabs.value?.tabId(currentLanguage.value);
  if (tabId) document.getElementById(tabId)?.focus();
};

const erroredTabs = computed(() => {
  if (!localCalendar.value) return [];
  const calendar = localCalendar.value;
  return calendar.getLanguages().filter((lang) => {
    const content = calendar.content(lang);
    return !content || !content.name || content.name.trim().length === 0;
  });
});

/**
 * Clear messages with a timeout
 */
const clearMessages = (delay = 5000) => {
  setTimeout(() => {
    state.error = '';
    state.success = '';
  }, delay);
};

/**
 * Load calendar settings
 */
const loadSettings = async () => {
  try {
    state.isLoading = true;
    state.error = '';

    const calendar = await calendarService.getCalendarById(props.calendarId);
    if (calendar) {
      localCalendar.value = calendar.clone();
      state.defaultDateRange = calendar.defaultDateRange || '';
      state.listed = calendar.listed;
      state.defaultEventAudience = calendar.defaultEventAudience;
      state.defaultEventImage = calendar.defaultEventImage || null;
      state.defaultEventImageId = calendar.defaultEventImage?.id ?? null;

      // Re-seed the composable's `languages` with exactly the languages this
      // calendar has. They are what the picker modal excludes and what
      // removeLanguage selects from, so a language the calendar lacks would be
      // selected after a removal and gain an empty translation. The visible
      // tab row comes from localCalendar.getLanguages() directly.
      const calendarLanguages = localCalendar.value.getLanguages();
      if (calendarLanguages.length > 0) {
        languages.value = calendarLanguages;
        currentLanguage.value = calendarLanguages[0];
      }
    }
  }
  catch (error) {
    console.error('Error loading settings:', error);
    state.error = t('error_loading');
    clearMessages();
  }
  finally {
    state.isLoading = false;
  }

  if (localCalendar.value) {
    // After the first render: the template creates an empty row for the
    // language it shows if the calendar has none, and that row belongs to the
    // loaded state rather than being an edit.
    await nextTick();
    savedState.value = currentSettingsState();
  }
};

/**
 * The translated-content payload a save carries.
 *
 * `imageAlt` is sent for every language on every save, never only when it
 * changed: the server replaces rather than patches it, so an omitted value
 * clears the stored column. That is what lets the editor's Decorative
 * choice — which is the absence of alt text, not a stored flag — persist,
 * and it is also why a partial payload would silently destroy alt text.
 *
 * The map starts from the model's `toObject()` so that a translation removed
 * in this session arrives as a `null` entry, which tells the server to delete
 * that language's row; without it the row would survive and return on reload.
 *
 * @returns {Record<string, { name: string; description: string; imageAlt: string } | null>}
 *   Content keyed by language code; `null` for a removed language
 */
const buildContentPayload = () => {
  const contentPayload: Record<string, { name: string; description: string; imageAlt: string } | null> = {};
  if (localCalendar.value) {
    const content: Record<string, Record<string, string> | null> = localCalendar.value.toObject().content;
    for (const [lang, c] of Object.entries(content)) {
      contentPayload[lang] = c === null ? null : {
        name: c.name,
        description: c.description,
        imageAlt: c.imageAlt,
      };
    }
  }
  return contentPayload;
};

/** One language's translated content, as the settings request carries it. */
type SettingsContent = { name: string; description: string; imageAlt: string };

/**
 * The settings state: everything Save sends, in the shape it is sent.
 */
type SettingsState = {
  /** Keyed by language code; `null` for a language removed since load. */
  content: Record<string, SettingsContent | null>;
  defaultDateRange: DefaultDateRange | '';
  listed: boolean;
  defaultEventAudience: EventAudience;
  defaultEventImageId: string | null;
};

/**
 * The settings state as the screen holds it now.
 *
 * @returns {SettingsState} The live settings state
 */
const currentSettingsState = (): SettingsState => ({
  content: buildContentPayload(),
  defaultDateRange: state.defaultDateRange,
  listed: state.listed,
  defaultEventAudience: state.defaultEventAudience,
  defaultEventImageId: state.defaultEventImageId,
});

/**
 * Serializes a settings state for comparison.
 *
 * A `null` language counts as absent, so a Save that removed a language
 * matches the screen afterwards even though the model still carries the
 * removal. Languages are sorted so the order rows were added in is not a
 * difference.
 *
 * @param {SettingsState} s - The settings state to serialize
 * @returns {string} A string equal for equal settings
 */
const settingsSnapshot = (s: SettingsState): string => {
  const content = Object.entries(s.content)
    .filter(([, c]) => c !== null)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([language, c]) => ({
      language,
      name: c?.name || '',
      description: c?.description || '',
      imageAlt: c?.imageAlt || '',
    }));
  return JSON.stringify({
    content,
    defaultDateRange: s.defaultDateRange,
    listed: s.listed,
    defaultEventAudience: s.defaultEventAudience,
    defaultEventImageId: s.defaultEventImageId,
  });
};

/**
 * The last settings state the server accepted.
 *
 * Written in two places only: at the end of the load, and by `markSaved`.
 * Null until the load completes, so the screen never reads as unsaved while
 * it is still arriving.
 */
const savedState = ref<SettingsState | null>(null);

const liveSnapshot = computed(() => (localCalendar.value ? settingsSnapshot(currentSettingsState()) : null));

const hasUnsavedChanges = computed(() => (
  savedState.value !== null
  && liveSnapshot.value !== null
  && liveSnapshot.value !== settingsSnapshot(savedState.value)
));

// The leave guard reads the composable's flag; it follows this screen's own.
const {
  isDirty,
  showUnsavedChangesDialog,
  confirmLeave,
  cancelLeave,
  setupNavigationGuard,
} = useUnsavedChanges();
watch(hasUnsavedChanges, (unsaved) => {
  isDirty.value = unsaved;
}, { immediate: true });

onBeforeRouteLeave((to, from) => setupNavigationGuard(to, from));
// Switching calendar keeps this route and changes its param.
onBeforeRouteUpdate((to, from) => setupNavigationGuard(to, from));

/**
 * Closes the leave dialog and keeps the changes.
 *
 * The dialog returns focus to the element that had it when the guard fired.
 * Save takes focus only when there was no such element or it has left the page.
 */
const stayOnPage = async () => {
  cancelLeave();
  await nextTick();
  if (!document.activeElement || document.activeElement === document.body) {
    saveButton.value?.focus();
  }
};

/** Asks the browser to confirm a reload or a closed tab. iOS ignores it. */
const warnBeforeUnload = (event: BeforeUnloadEvent) => {
  event.preventDefault();
};
watch(hasUnsavedChanges, (unsaved) => {
  if (unsaved) {
    window.addEventListener('beforeunload', warnBeforeUnload);
  }
  else {
    window.removeEventListener('beforeunload', warnBeforeUnload);
  }
});
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', warnBeforeUnload);
});

// An edit answers a failed Save: the error has been read and acted on.
watch(liveSnapshot, () => {
  state.saveFailed = null;
});

/**
 * Records a successful Save.
 *
 * @param {SettingsState} sent - The settings state captured when the request
 *   was sent; anything changed while it was in flight stays unsaved
 */
const markSaved = (sent: SettingsState) => {
  savedState.value = sent;
  state.hasSavedOnce = true;
};

/**
 * What the bar's status says. Derived, never stored, so it cannot read
 * "All changes saved" beside unsaved text or a failure.
 */
const saveStatusText = computed(() => {
  if (state.reannounce) return '';
  if (state.isSaving) return t('status_saving');
  if (hasUnsavedChanges.value) return t('status_unsaved');
  if (state.saveFailed) return '';
  if (state.hasSavedOnce) return t('status_saved');
  return '';
});

const saveErrorText = computed(() => {
  switch (state.saveFailed) {
    case 'invalid':
      return t('error_saving_invalid');
    case 'request':
      return t('error_saving_content');
    default:
      return '';
  }
});

/**
 * Save the screen's settings.
 *
 * Content is always sent: the server replaces `imageAlt` rather than patching
 * it, so every language travels on every Save. The other settings are
 * sent only when they differ from what was last saved, which keeps a date
 * range the owner never chose from being sent — while it is unset the public
 * site falls back to the instance default.
 *
 * A tap while a Save is in flight is ignored here rather than by disabling the
 * button, which would drop focus. A failure reverts nothing; the next Save
 * computes its payload afresh against `savedState` and so retries every change.
 */
const saveSettings = async () => {
  const saved = savedState.value;
  if (state.isSaving || !saved) return;
  state.saveFailed = null;

  const sent = currentSettingsState();
  if (settingsSnapshot(sent) === settingsSnapshot(saved)) {
    // Nothing to send, but a tap is never silent. A polite region announces
    // only a change of text, so an unchanged status is blanked for a frame.
    const before = saveStatusText.value;
    state.hasSavedOnce = true;
    if (saveStatusText.value === before) {
      state.reannounce = true;
      requestAnimationFrame(() => {
        state.reannounce = false;
      });
    }
    return;
  }

  const payload: Parameters<CalendarService['updateCalendarSettings']>[1] = { content: sent.content };
  if (sent.defaultDateRange !== saved.defaultDateRange && sent.defaultDateRange !== '') {
    payload.defaultDateRange = sent.defaultDateRange;
  }
  if (sent.listed !== saved.listed) {
    payload.listed = sent.listed;
  }
  if (sent.defaultEventAudience !== saved.defaultEventAudience) {
    payload.defaultEventAudience = sent.defaultEventAudience;
  }
  if (sent.defaultEventImageId !== saved.defaultEventImageId) {
    payload.defaultEventImageId = sent.defaultEventImageId;
  }

  state.isSaving = true;
  try {
    const updated = await calendarService.updateCalendarSettings(props.calendarId, payload);
    markSaved(sent);
    // Hand the preview to EventImage, which waits for the server to approve
    // the file, unless another was uploaded while this Save was in flight. The
    // response carries no image while the server is still processing it.
    if (state.uploadPreviewUrl && state.defaultEventImageId === sent.defaultEventImageId) {
      state.defaultEventImage = updated.defaultEventImage ?? state.defaultEventImage;
      state.uploadPreviewUrl = null;
    }
  }
  catch (error) {
    console.error('Error saving settings:', error);
    state.saveFailed = error instanceof ValidationError ? 'invalid' : 'request';
  }
  finally {
    state.isSaving = false;
  }
};

/**
 * Handle adding a language from the picker. Delegates to the composable
 * for state and entity side effects (via onLanguageAdded), then closes
 * the picker modal.
 */
const handleAddLanguage = (language: string) => {
  addLanguage(language);
  closeLanguagePicker();
};

/**
 * Stage an uploaded default image for the next Save.
 *
 * A failed upload stages nothing; ImageUpload reports it in its own alert.
 * If focus is still in the upload control, or already on the page body, it
 * moves to the Remove button, the first control of the preview that replaces
 * the upload control. A user who has moved to another control keeps focus.
 */
const handleDefaultImageUpload = async (results: UploadResult[]) => {
  const uploaded = results.find((r) => r.success && r.media);
  if (!uploaded?.media) return;

  // Read before staging: the preview replaces the upload control.
  const active = document.activeElement;
  const takeFocus = !active
    || active === document.body
    || imageUploadArea.value?.contains(active);

  state.defaultEventImage = uploaded.media;
  state.defaultEventImageId = uploaded.media.id;
  state.uploadPreviewUrl = uploaded.previewUrl ?? null;

  await nextTick();
  if (takeFocus) {
    removeImageButton.value?.focus();
  }
};

/**
 * Stage the removal of the default image.
 *
 * Its description goes with it in every language: left behind, it would
 * describe the wrong picture if another were uploaded. Focus moves to the
 * upload control because the Remove button leaves the page.
 */
const removeDefaultImage = async () => {
  state.defaultEventImage = null;
  state.defaultEventImageId = null;
  state.uploadPreviewUrl = null;
  if (localCalendar.value) {
    clearImageAlt(localCalendar.value);
  }

  await nextTick();
  imageUploadArea.value?.querySelector<HTMLElement>('.upload-zone')?.focus();
};

/**
 * Disable extended features by removing calendar from funding plan
 */
const disableExtendedFeatures = async () => {
  try {
    state.isDisabling = true;
    state.error = '';
    await fundingService.removeCalendarFromFundingPlan(props.calendarId);
    state.success = t('extended_features_disable_success');
    state.showDisableConfirm = false;
    clearMessages();
    await refreshFundingAccess();
  }
  catch (error) {
    console.error('Error disabling extended features:', error);
    state.error = t('extended_features_disable_error');
    clearMessages();
  }
  finally {
    state.isDisabling = false;
  }
};

// This leaf is the Stripe return URL. A redirect-based payment method lands
// here with ?session_id= and the funding sheet closed, so confirm it here.
//
// A complete session is not yet an open gate: the provider's confirmation can
// reach the server after the owner does. Success is claimed only once the
// re-read gate is granted; until then the page says the payment is pending.
//
// The pending message is not put on a timer: it is the only sign the payment
// is still being confirmed, so it stays until the owner leaves or reloads
// (WCAG 2.2.1). The success message clears as every other report here does.
useCheckoutReturn(async (outcome) => {
  if (outcome === 'success') {
    await refreshFundingAccess();
    if (extendedFeaturesAccess.value === 'granted') {
      state.success = t('extended_features_enabled_success');
      clearMessages();
    }
    else {
      state.success = t('extended_features_payment_pending');
    }
    return;
  }
  state.error = t('extended_features_checkout_error');
  clearMessages();
});

// Load settings and funding status when component mounts.
onMounted(() => {
  loadSettings();
  ensureFundingLoaded();
});
</script>

<style scoped lang="scss">
@use '../../../assets/style/components/calendar-admin' as *;

.settings-tab {
  padding: var(--pav-space-4) 0;

  @media (min-width: 640px) {
    padding: var(--pav-space-6) 0;
  }
}

.settings-content {
  display: flex;
  flex-direction: column;
  gap: var(--pav-space-6);
}

.settings-container {
  max-width: 36rem; // 576px (max-w-xl)
  display: flex;
  flex-direction: column;
  gap: var(--pav-space-4);
}

.setting-card {
  background: var(--pav-surface-primary);
  border-radius: 0.75rem;
  padding: var(--pav-space-4);

  @media (min-width: 640px) {
    padding: var(--pav-space-6);
  }
}

// :deep() reaches the heading AudienceRadioGroup renders from its headingClass.
.setting-label,
.setting-card :deep(.audience-radio-group .setting-label) {
  font-size: 1rem;
  font-weight: 500;
  color: var(--pav-text-primary);
  margin: 0;
}

// Not for the group's heading, which its legend spaces.
.setting-label {
  margin-block-end: var(--pav-space-2);
}

.audience-radio-group + .input-description {
  margin: var(--pav-space-2) 0 0;
}

.setting-checkbox-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--pav-space-3);

  .setting-label {
    flex: 1;
    margin: 0;

    label {
      cursor: pointer;
    }
  }
}

.setting-checkbox {
  flex-shrink: 0;
  width: 1.5rem;
  height: 1.5rem;
  margin: 0;
  cursor: pointer;
  accent-color: var(--pav-color-brand-primary);
}

.setting-checkbox-row + .input-description {
  margin: var(--pav-space-2) 0 0;
}

.setting-input {
  width: 100%;
  max-width: 24rem;
  padding: 0.75rem 1rem;
  border: 0;
  border-radius: 0.75rem;
  background: var(--pav-color-neutral-100);
  color: var(--pav-text-primary);
  font-size: 1rem;
  transition: box-shadow 0.2s;

  &:focus {
    outline: none;
    box-shadow: var(--pav-shadow-focus-brand);
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.setting-textarea {
  width: 100%;
  max-width: 24rem;
  padding: 0.75rem 1rem;
  border: 0;
  border-radius: 0.75rem;
  background: var(--pav-color-neutral-100);
  color: var(--pav-text-primary);
  font-size: 1rem;
  transition: box-shadow 0.2s;
  resize: vertical;
  font-family: inherit;
  line-height: 1.5;

  &:focus {
    outline: none;
    box-shadow: var(--pav-shadow-focus-brand);
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.setting-select {
  width: 100%;
  max-width: 20rem; // 320px (max-w-xs)
  padding: 0.75rem 1rem;
  border: 0;
  border-radius: 0.75rem;
  background: var(--pav-color-neutral-100);
  color: var(--pav-text-primary);
  font-size: 1rem;
  transition: box-shadow 0.2s;
  cursor: pointer;

  &:focus {
    outline: none;
    box-shadow: var(--pav-shadow-focus-brand);
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

/*
 * `.form-field` and `.field-label` styles inside `.translatable-fields`
 * are provided by the shared `_translatable-form.scss` partial via the
 * `.translatable-form-fields` class added on the .translatable-fields
 * container. Local override below preserves the legacy
 * .translatable-fields container's margin-top spacing the partial does
 * not set; the partial's column flex/gap layout matches the original.
 */
.translatable-fields {
  margin-top: var(--pav-space-4);
}

.remove-translation-link {
  align-self: flex-start;
  padding: 0;
  border: none;
  background: none;
  color: var(--pav-text-error);
  font-size: 0.875rem;
  font-weight: 500;
  text-align: start;
  /* The global button style does not wrap; enlarged text in the md content column needs it to */
  white-space: normal;
  cursor: pointer;
  transition: color 0.15s ease;

  &:hover {
    color: var(--pav-text-error-hover);
    text-decoration: underline;
  }
}

.default-image-preview {
  display: flex;
  flex-direction: column;
  gap: var(--pav-space-3);
  max-width: 24rem;
}

/* EventImage sizes to its picture; here both previews fill the frame instead. */
.default-image-frame {
  aspect-ratio: 3 / 2;

  :deep(.event-image) {
    block-size: 100%;
    margin: 0;
  }

  img,
  :deep(.event-image img) {
    display: block;
    inline-size: 100%;
    block-size: 100%;
    object-fit: contain;
    border-radius: var(--pav-border-radius-sm);
    box-shadow: none;
  }
}

.remove-image-btn {
  align-self: flex-start;
  padding: 0.5rem 1rem;
  border: 1px solid var(--pav-border-error);
  border-radius: 0.5rem;
  background: transparent;
  color: var(--pav-text-error);
  font-size: 0.875rem;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.2s, color 0.2s;

  &:hover {
    background: var(--pav-surface-error);
    color: var(--pav-text-error-hover);
  }
}

.default-image-upload {
  max-width: 24rem;
}

.setting-extended-status {
  display: flex;
  align-items: center;
  gap: var(--pav-space-3);
  flex-wrap: wrap;
}

.setting-badge {
  display: inline-flex;
  align-items: center;
  padding: 0.25rem 0.75rem;
  border-radius: 9999px;
  font-size: 0.75rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;

  &--enabled {
    background-color: var(--pav-badge-emerald-bg);
    color: var(--pav-badge-emerald-text);
  }
}

.setting-disable-btn {
  padding: 0.5rem 1rem;
  border: 1px solid var(--pav-border-error);
  border-radius: 0.5rem;
  background: transparent;
  color: var(--pav-text-error);
  font-size: 0.875rem;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.2s, color 0.2s;

  &:hover {
    background: var(--pav-surface-error);
    color: var(--pav-text-error-hover);
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.setting-cancel-btn {
  padding: 0.5rem 1rem;
  border: 1px solid var(--pav-border-primary);
  border-radius: 0.5rem;
  background: transparent;
  color: var(--pav-text-secondary);
  font-size: 0.875rem;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.2s;

  &:hover {
    background: var(--pav-interactive-hover);
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.setting-confirm {
  width: 100%;
}

.setting-confirm-message {
  margin: 0 0 var(--pav-space-3) 0;
  color: var(--pav-text-secondary);
  font-size: 0.875rem;
}

.setting-confirm-actions {
  display: flex;
  gap: var(--pav-space-2);
}

.leave-dialog {
  @include admin-dialog-layout;
}

// The tab is not a flex column, so the alerts carry their own spacing.
.alert {
  margin-block-end: var(--pav-space-4);
}
</style>
