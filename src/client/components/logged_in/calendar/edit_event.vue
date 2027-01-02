<style scoped lang="scss">
@use '@/client/assets/style/tokens/breakpoint-mixins' as *;
/* Full-page event editor container - uses 100vh since it renders as a top-level route */
.event-editor-page {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  background-color: var(--pav-color-stone-50);

  @media (prefers-color-scheme: dark) {
    background-color: var(--pav-color-stone-900);
  }
}

/* Page header with back button, title, and action buttons */
.page-header {
  display: flex;
  align-items: center;
  gap: 1rem;
  padding: 1.5rem 2rem;
  border-bottom: 1px solid var(--pav-color-stone-200);
  background-color: white;
  position: sticky;
  top: 0;
  z-index: 10;

  @media (prefers-color-scheme: dark) {
    background-color: var(--pav-color-stone-800);
    border-bottom-color: var(--pav-color-stone-700);
  }

  .header-actions {
    display: flex;
    align-items: center;
    gap: 1rem;
    margin-left: auto;
  }

  .back-button {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 40px;
    height: 40px;
    border: none;
    border-radius: 0.5rem; // rounded-lg
    background-color: transparent;
    color: var(--pav-color-stone-700);
    cursor: pointer;
    transition: all 0.15s ease;
    flex-shrink: 0;

    svg {
      width: 20px;
      height: 20px;
      min-width: 20px;
      display: block;
      flex-shrink: 0;
    }

    &:hover {
      background-color: var(--pav-color-stone-100);
      color: var(--pav-color-stone-900);
    }

    &:focus-visible {
      outline: 2px solid var(--pav-color-orange-500);
      outline-offset: 2px;
    }

    @media (prefers-color-scheme: dark) {
      color: var(--pav-color-stone-400);

      &:hover {
        background-color: var(--pav-color-stone-800);
        color: var(--pav-color-stone-200);
      }
    }
  }

  h1 {
    margin: 0;
    font-size: 1.25rem; // text-xl (smaller than before)
    font-weight: 500; // font-medium (lighter than semibold)
    color: var(--pav-color-stone-900);

    @media (prefers-color-scheme: dark) {
      color: var(--pav-color-stone-100);
    }
  }

  @media (max-width: 480px) {
    flex-wrap: wrap;
    padding: 1rem;
    gap: 0.5rem;

    h1 {
      flex: 1;
    }

    .header-actions {
      width: 100%;
      margin-left: 0;
      justify-content: flex-end;
    }
  }
}

/* Loading state */
.loading-container {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: var(--pav-space-4xl);
  color: var(--pav-color-text-secondary);

  .loading-spinner {
    font-size: 24px;
    margin-bottom: var(--pav-space-md);
    animation: spin 1s linear infinite;
  }

  @keyframes spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
}

/* Screen reader only class for accessibility */
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* Main form container - single column */
main[role="main"].editor-main {
  flex: 1;
  width: 100%;
  max-width: 800px;
  margin: 0 auto;
  padding: 0;
  box-sizing: border-box;
}

/* Form styling */
form {
  display: flex;
  flex-direction: column;
  gap: 0;
}

.btn-save {
  padding: 0.625rem 1.5rem;
  border: none;
  background: var(--pav-color-orange-500);
  color: white;
  font-size: 0.9375rem;
  font-weight: 500;
  cursor: pointer;
  border-radius: 9999px; // Full pill shape
  transition: all 0.15s ease;

  &:hover {
    background: var(--pav-color-orange-600);
  }

  &:focus-visible {
    outline: 2px solid var(--pav-color-orange-500);
    outline-offset: 2px;
  }
}

/* Single column container */
.editor-container {
  display: flex;
  flex-direction: column;
  gap: 2rem;
  padding: 2rem;

  @include pav-media-down(md) {
    padding: 1rem;
    gap: 1.5rem;
  }
}

/* Section styling */
.editor-section {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

/*
 * :deep() on the header and card lets AudienceRadioGroup, which renders its own
 * heading and options, take the same look through its class props.
 */
.editor-section :deep(.section-header) {
  margin: 0;
  padding: 0;
  font-size: 0.75rem;
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--pav-color-stone-500);

  @media (prefers-color-scheme: dark) {
    color: var(--pav-color-stone-400);
  }
}

.editor-section :deep(.section-card) {
  background: white;
  border: 1px solid var(--pav-color-stone-200);
  border-radius: 0.5rem;
  padding: 1.5rem;

  @media (prefers-color-scheme: dark) {
    background: var(--pav-color-stone-800);
    border-color: var(--pav-color-stone-700);
  }
}

/*
 * Form-field layout (.form-field, .field-label, .field-input,
 * .field-textarea, .field-input--error, .form-error, .form-required,
 * select.field-input chevron, .field-label .info-icon) and the
 * .event-fields / .external-link-row container layout are provided by
 * the shared `_translatable-form.scss` partial via the
 * `.translatable-form-fields` class added on those container elements.
 */

.external-link-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  align-items: flex-start;
}

.external-link-prompt {
  flex: 0 0 auto;
  min-width: 11rem;
}

.external-link-url {
  flex: 1 1 18rem;
  min-width: 0;
}

.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.remove-translation-link {
  align-self: flex-start;
  padding: 0;
  border: none;
  background: none;
  color: var(--pav-color-red-600);
  font-size: 0.875rem;
  font-weight: 500;
  cursor: pointer;
  transition: color 0.15s ease;

  &:hover {
    color: var(--pav-color-red-700);
    text-decoration: underline;
  }

  @media (prefers-color-scheme: dark) {
    color: var(--pav-color-red-400);

    &:hover {
      color: var(--pav-color-red-300);
    }
  }
}

/* Location display/editor */
.location-display {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
}

.location-info {
  flex: 1;
}

.location-name {
  font-size: 1rem;
  font-weight: 500;
  color: var(--pav-color-stone-900);
  margin-bottom: 0.25rem;

  @media (prefers-color-scheme: dark) {
    color: var(--pav-color-stone-100);
  }
}

.location-address {
  font-size: 0.875rem;
  color: var(--pav-color-stone-600);

  @media (prefers-color-scheme: dark) {
    color: var(--pav-color-stone-400);
  }
}

.btn-change {
  padding: 0.5rem 1rem;
  border: 1px solid var(--pav-color-stone-300);
  background: white;
  color: var(--pav-color-stone-700);
  font-size: 0.875rem;
  font-weight: 500;
  border-radius: 0.375rem;
  cursor: pointer;
  transition: all 0.15s ease;

  &:hover {
    background: var(--pav-color-stone-50);
    border-color: var(--pav-color-stone-400);
  }

  @media (prefers-color-scheme: dark) {
    background: var(--pav-color-stone-800);
    border-color: var(--pav-color-stone-600);
    color: var(--pav-color-stone-300);

    &:hover {
      background: var(--pav-color-stone-700);
    }
  }
}

.location-editor {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.location-row {
  display: grid;
  grid-template-columns: 2fr 1fr 1fr;
  gap: 0.5rem;

  @media (max-width: 480px) {
    grid-template-columns: 1fr;
  }
}

/* Event zone, above the schedule list */
.event-zone-field {
  margin-bottom: 1rem;
}

/* Schedule list */
.schedule-list {
  display: flex;
  flex-direction: column;
  gap: 1rem;
  margin-bottom: 1rem;
}

.schedule-item {
  padding: 1rem;
  background: var(--pav-color-stone-50);
  border: 1px solid var(--pav-color-stone-200);
  border-radius: 0.5rem;

  @media (prefers-color-scheme: dark) {
    background: var(--pav-color-stone-900);
    border-color: var(--pav-color-stone-700);
  }
}

.add-schedule-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.75rem;
  border: 2px dashed var(--pav-color-stone-300);
  background: transparent;
  color: var(--pav-color-stone-600);
  font-size: 0.875rem;
  font-weight: 500;
  border-radius: 0.5rem;
  cursor: pointer;
  transition: all 0.15s ease;
  width: 100%;
  justify-content: center;

  &:hover {
    border-color: var(--pav-color-stone-400);
    background: var(--pav-color-stone-50);
  }

  @media (prefers-color-scheme: dark) {
    border-color: var(--pav-color-stone-600);
    color: var(--pav-color-stone-400);

    &:hover {
      border-color: var(--pav-color-stone-500);
      background: var(--pav-color-stone-800);
    }
  }
}

.schedule-help-text {
  margin: 0.75rem 0 0 0;
  font-size: 0.8125rem;
  color: var(--pav-color-stone-500);
  line-height: 1.5;

  @media (prefers-color-scheme: dark) {
    color: var(--pav-color-stone-400);
  }
}

/* Cancellations panel collapsible trigger & container */
.cancellations-trigger-wrapper {
  margin-top: 1rem;
  padding-top: 1rem;
  border-top: 1px solid var(--pav-color-stone-200);

  @media (prefers-color-scheme: dark) {
    border-top-color: var(--pav-color-stone-700);
  }
}

.cancellations-trigger {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--pav-color-stone-300);
  border-radius: 0.375rem;
  background: transparent;
  color: var(--pav-color-stone-700);
  font-size: 0.875rem;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s ease;

  &:hover {
    background: var(--pav-color-stone-50);
    border-color: var(--pav-color-stone-400);
  }

  &:focus-visible {
    outline: 2px solid var(--pav-color-orange-500);
    outline-offset: 2px;
  }

  @media (prefers-color-scheme: dark) {
    border-color: var(--pav-color-stone-600);
    color: var(--pav-color-stone-300);

    &:hover {
      background: var(--pav-color-stone-800);
      border-color: var(--pav-color-stone-500);
    }
  }
}

.cancellations-panel-wrapper {
  margin-top: 1rem;
}

/* Error styling */
.error {
  position: relative;
  color: var(--pav-color-red-700);
  font-size: 0.9rem;
  padding: 1rem 2.5rem 1rem 1.5rem;
  border-radius: 0.75rem; // rounded-xl
  background-color: var(--pav-color-red-50);
  border: 1px solid var(--pav-color-red-200);

  @media (prefers-color-scheme: dark) {
    color: var(--pav-color-red-300);
    background-color: rgba(239, 68, 68, 0.1);
    border-color: var(--pav-color-red-900);
  }

  ul {
    margin: 0;
    padding-left: var(--pav-space-md);
    list-style-type: disc;
  }

  li {
    margin-bottom: var(--pav-space-xs);

    &:last-child {
      margin-bottom: 0;
    }
  }
}

.error-dismiss {
  position: absolute;
  top: 0.5rem;
  right: 0.75rem;
  background: none;
  border: none;
  cursor: pointer;
  font-size: 1.25rem;
  line-height: 1;
  color: var(--pav-color-red-700);
  padding: 0.125rem 0.25rem;
  border-radius: 0.25rem;

  &:hover {
    background-color: var(--pav-color-red-100);
  }

  @media (prefers-color-scheme: dark) {
    color: var(--pav-color-red-300);

    &:hover {
      background-color: rgba(239, 68, 68, 0.2);
    }
  }
}

.error-detail {
  margin-top: 0.5rem;
  font-size: 0.875rem;
  opacity: 0.85;
}

/* Form group styling (for general use) */
.form-group {
  margin-bottom: 0;

  label {
    display: block;
    margin-bottom: var(--pav-space-xs);
    font-weight: var(--pav-font-weight-medium);
    color: var(--pav-color-text-primary);
  }
}

/* Form actions footer */
.form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.75rem;
  padding-top: 2rem;
  margin-top: 2rem;
  border-top: 1px solid var(--pav-color-stone-200);

  @media (prefers-color-scheme: dark) {
    border-top-color: var(--pav-color-stone-700);
  }

  @include pav-media-down(md) {
    flex-direction: column-reverse;

    button {
      width: 100%;
    }
  }
}

/* Local base for this component's bespoke buttons. Two guards work together:
   - :where() keeps the rule at low specificity so the component's own
     `.btn-save`/`.primary`/`.danger` classes still override it; and
   - :not(.btn) excludes design-system buttons entirely, so the global `.btn`
     system styles them (e.g. the ghost Cancel) instead of this legacy base.
   Plain `button` here (0,1,1 once Vue adds [data-v]) used to outrank global
   `.btn--ghost` (0,1,0); a bare :not(.btn) would instead out-specify `.btn-save`. */
:where(button:not(.btn)) {
  font-size: 14px;
  border: 1px solid var(--pav-color-border-primary);
  border-radius: var(--pav-border-radius-sm);
  padding: var(--pav-space-sm) var(--pav-space-lg);
  background-color: var(--pav-color-surface-primary);
  color: var(--pav-color-text-primary);
  cursor: pointer;
  transition: all 0.2s ease;

  &:hover {
    background-color: var(--pav-color-interactive-secondary-hover);
  }

  &:focus {
    outline: none;
    box-shadow: 0 0 0 2px rgba(var(--pav-color-interactive-primary-rgb), 0.2);
  }

  &.primary {
    background-color: var(--pav-color-interactive-primary);
    color: white;
    border-color: var(--pav-color-interactive-primary);

    &:hover {
      opacity: 0.9;
    }
  }

  &.danger {
    background-color: var(--pav-color-danger, #dc3545);
    color: white;
    border-color: var(--pav-color-danger, #dc3545);

    &:hover {
      opacity: 0.9;
    }
  }

  &.remove {
    font-size: 20px;
    background: none;
    border: none;
    display: block;
    float: right;
  }

  img {
    width: 16px;
  }
}

/* Unsaved changes confirmation dialog */
.unsaved-changes-confirmation {
  p {
    margin: 0 0 var(--pav-space-xl) 0;
    color: var(--pav-color-text-primary);
    line-height: 1.5;
  }

  .dialog-actions {
    display: flex;
    gap: var(--pav-space-md);
    justify-content: flex-end;

    @media (max-width: 599px) {
      flex-direction: column-reverse;

      button {
        width: 100%;
      }
    }
  }
}
</style>

<template>
  <div class="event-editor-page">
    <!-- Page Header with Back Button and Actions -->
    <header ref="pageHeader" class="page-header">
      <button type="button"
              class="back-button"
              @click="handleBackClick"
              :aria-label="t('back_button', 'Go back')">
        <ArrowLeft :size="20" aria-hidden="true" />
      </button>
      <h1 ref="pageHeading" tabindex="-1">{{ translatedPageTitle }}</h1>
      <div class="header-actions">
        <HelpButton />
        <button
          type="button"
          class="btn btn--ghost btn--pill"
          @click="handleBackClick"
        >
          {{ t('cancel_button') }}
        </button>
        <button
          type="submit"
          form="event-form"
          class="btn-save"
        >
          {{ t('save_changes_button') }}
        </button>
      </div>
    </header>

    <!-- Loading State -->
    <div
      v-if="editorState.isLoading"
      class="loading-container"
      role="status"
      aria-live="polite"
    >
      <span class="loading-spinner" aria-hidden="true">&#8987;</span>
      <span>{{ t('loading') }}</span>
    </div>

    <!-- Main Content - only render when event is loaded -->
    <main
      v-else-if="editorState.event"
      role="main"
      :aria-label="t('aria_editor')"
      class="editor-main"
    >
      <form
        id="event-form"
        @submit.prevent="handleSaveEvent()"
        :aria-label="t('aria_event_form')"
        novalidate
      >

        <!-- Error Display -->
        <!-- Always mounted so screen readers are already watching the live
             region when the first error text arrives; only content toggles. -->
        <div ref="errorContainer"
             :class="{ error: !!editorState.err }"
             role="alert"
             aria-atomic="true"
             tabindex="-1">
          <template v-if="editorState.err">
            <button
              class="error-dismiss"
              type="button"
              :aria-label="t('aria_dismiss_error')"
              @click="editorState.err = ''; editorState.errDetail = ''"
            >&times;</button>
            <div v-if="Array.isArray(editorState.err)">
              <ul>
                <li v-for="(error, index) in editorState.err" :key="index">{{ error }}</li>
              </ul>
            </div>
            <div v-else>
              {{ editorState.err }}
            </div>
            <div v-if="editorState.errDetail" class="error-detail">
              {{ editorState.errDetail }}
            </div>
          </template>
        </div>

        <!-- Single Column Layout -->
        <div class="editor-container">

          <!-- EVENT DETAILS Section -->
          <section class="editor-section">
            <h2 class="section-header">{{ t('event_details_section') }}</h2>

            <div class="section-card">
              <!-- Language Tabs -->
              <LanguageTabSelector
                ref="contentLangTabs"
                v-model="currentLanguage"
                :languages="languages"
                :errored-tabs="erroredTabs"
                @add-language="openLanguagePicker"
                @remove-language="handleRemoveLanguage"
              />

              <!-- Event Content Fields (for selected language) -->
              <div
                :id="contentLangTabs?.panelId(currentLanguage)"
                role="tabpanel"
                :aria-labelledby="contentLangTabs?.tabId(currentLanguage)"
                :dir="iso6391.getDir(currentLanguage) === 'rtl' ? 'rtl' : 'ltr'"
                class="event-fields translatable-form-fields"
              >
                <div class="form-field">
                  <label :for="`event-name-${currentLanguage}`" class="field-label">
                    {{ t('field_title') }}
                    <span class="form-required" aria-hidden="true">*</span>
                  </label>
                  <input
                    :id="`event-name-${currentLanguage}`"
                    type="text"
                    name="name"
                    v-model="editorState.event.content(currentLanguage).name"
                    class="field-input"
                    :class="{ 'field-input--error': fieldErrors.title }"
                    :aria-invalid="fieldErrors.title ? 'true' : undefined"
                    :aria-describedby="fieldErrors.title ? 'event-title-error' : undefined"
                    @input="clearFieldError('title')"
                  />
                  <p
                    v-if="fieldErrors.title"
                    id="event-title-error"
                    class="form-error"
                    role="alert"
                  >
                    {{ fieldErrors.title }}
                  </p>
                </div>

                <div class="form-field">
                  <label :for="`event-description-${currentLanguage}`" class="field-label">
                    {{ t('field_description') }}
                  </label>
                  <textarea
                    :id="`event-description-${currentLanguage}`"
                    name="description"
                    v-model="editorState.event.content(currentLanguage).description"
                    class="field-textarea"
                    rows="4"
                  />
                </div>

                <div class="form-field">
                  <label :for="`event-accessibility-${currentLanguage}`" class="field-label">
                    {{ t('field_accessibility_info') }}
                    <span class="info-icon" :title="t('field_accessibility_tooltip')">ⓘ</span>
                  </label>
                  <textarea
                    :id="`event-accessibility-${currentLanguage}`"
                    name="accessibility"
                    v-model="editorState.event.content(currentLanguage).accessibilityInfo"
                    class="field-textarea"
                    rows="3"
                  />
                </div>

                <button
                  v-if="languages.length > 1"
                  type="button"
                  class="remove-translation-link"
                  @click="handleRemoveLanguage(currentLanguage)"
                >
                  {{ t('remove_language', { language: languageDisplayName(currentLanguage, i18next.language) }) }}
                </button>
              </div>
            </div>
          </section>

          <!-- AUDIENCE Section -->
          <section class="editor-section">
            <AudienceRadioGroup
              v-model="editorState.event.audience"
              :legend="t('audience_section')"
              heading-class="section-header"
              options-class="section-card"
            />
          </section>

          <!-- LOCATION Section -->
          <section class="editor-section">
            <h2 class="section-header">{{ t('location_section') }}</h2>

            <LocationDisplayCard
              :location="editorState.event.location"
              :space="editorState.event.space"
              @change-location="handleOpenLocationPicker"
              @add-location="handleOpenLocationPicker"
            />
          </section>

          <!-- EXTERNAL LINK Section -->
          <section class="editor-section">
            <h2 class="section-header">{{ tExternalLink('section_title') }}</h2>

            <div class="section-card translatable-form-fields">
              <div class="external-link-row">
                <div class="form-field external-link-prompt">
                  <label for="event-url-prompt" class="visually-hidden">
                    {{ tExternalLink('prompt_label') }}
                  </label>
                  <select
                    id="event-url-prompt"
                    name="urlPrompt"
                    v-model="urlPromptProxy"
                    class="field-input"
                    :class="{ 'field-input--error': fieldErrors.urlPrompt }"
                    :aria-invalid="fieldErrors.urlPrompt ? 'true' : undefined"
                    :aria-describedby="fieldErrors.urlPrompt ? 'event-urlPrompt-error' : undefined"
                    @change="clearFieldError('urlPrompt')"
                  >
                    <option value="more_info">{{ tExternalLink('prompt_options.more_info') }}</option>
                    <option value="tickets">{{ tExternalLink('prompt_options.tickets') }}</option>
                    <option value="rsvp">{{ tExternalLink('prompt_options.rsvp') }}</option>
                  </select>
                  <p
                    v-if="fieldErrors.urlPrompt"
                    id="event-urlPrompt-error"
                    class="form-error"
                    role="alert"
                  >
                    {{ fieldErrors.urlPrompt }}
                  </p>
                </div>

                <div class="form-field external-link-url">
                  <label for="event-external-url" class="visually-hidden">
                    {{ tExternalLink('url_label') }}
                  </label>
                  <input
                    id="event-external-url"
                    type="url"
                    name="externalUrl"
                    maxlength="2048"
                    :placeholder="tExternalLink('url_placeholder')"
                    v-model="editorState.event.externalUrl"
                    class="field-input"
                    :class="{ 'field-input--error': fieldErrors.externalUrl }"
                    :aria-invalid="fieldErrors.externalUrl ? 'true' : undefined"
                    :aria-describedby="fieldErrors.externalUrl ? 'event-externalUrl-error' : undefined"
                    @input="clearFieldError('externalUrl')"
                  />
                  <p
                    v-if="fieldErrors.externalUrl"
                    id="event-externalUrl-error"
                    class="form-error"
                    role="alert"
                  >
                    {{ fieldErrors.externalUrl }}
                  </p>
                </div>
              </div>
            </div>
          </section>

          <!-- EVENT IMAGE Section -->
          <section class="editor-section">
            <h2 class="section-header">{{ t('event_image_section') }}</h2>

            <div class="section-card">
              <!-- Show workspace when an image is attached, uploader otherwise.
                   The alt editor belongs to the attached image, so it shares the
                   workspace's condition rather than carrying its own; it writes
                   straight onto the working event and follows the language tabs
                   above, so the save path needs no knowledge of it.

                   Sharing that condition is also what starts a replacement
                   image off Decorative: replacing detaches the image first, so
                   the editor unmounts with it and the one that comes back is
                   seeded afresh from the cleared model. -->
              <template v-if="eventImage">
                <ImageWorkspace
                  :image="eventImage"
                  @adjust="handleImageAdjust"
                  @replace="handleImageReplace"
                  @remove="handleImageRemove"
                />
                <ImageAltEditor
                  :model="editorState.event"
                  :language="currentLanguage"
                />
              </template>
              <ImageUpload
                v-else
                :calendar-id="editorState.event.calendarId || 'default'"
                :multiple="false"
                @upload-complete="handleImageUpload"
                :aria-label="t('aria_image_upload')"
              />
            </div>
          </section>

          <!-- CATEGORIES Section -->
          <section class="editor-section">
            <h2 class="section-header">{{ t('categories_section') }}</h2>

            <div class="section-card">
              <CategorySelector
                :calendar-id="editorState.event.calendarId"
                :selected-categories="selectedCategories"
                @categories-changed="handleCategoriesChanged"
                :aria-label="t('aria_select_categories')"
              />
            </div>
          </section>

          <!-- SERIES Section -->
          <section class="editor-section">
            <h2 class="section-header">{{ t('series_section') }}</h2>

            <div class="section-card">
              <SeriesSelector
                :calendar-id="editorState.event.calendarId"
                :selected-series-id="selectedSeriesId"
                :event-id="editorState.event.id"
                @series-changed="handleSeriesChanged"
              />
            </div>
          </section>

          <!-- DATE & TIME Section -->
          <section class="editor-section">
            <h2 class="section-header">{{ t('date_time_section') }}</h2>

            <div class="section-card">
              <!-- One zone for the whole event: every schedule is shown and
                   saved in it. Kept outside the schedule group so a schedule
                   error still focuses the first schedule control. -->
              <div class="translatable-form-fields event-zone-field">
                <div class="form-field">
                  <label for="event-timezone" class="field-label">
                    {{ tRecurrence('timezone_label') }}
                  </label>
                  <select
                    id="event-timezone"
                    v-model="eventZone"
                    class="field-input"
                  >
                    <option v-for="tz in timezones" :key="tz" :value="tz">
                      {{ formatTimezone(tz) }}
                    </option>
                  </select>
                </div>
              </div>

              <div
                class="schedule-list"
                role="group"
                :aria-label="t('aria_schedules')"
                :aria-describedby="fieldErrors.schedule ? 'event-schedule-error' : undefined"
                :aria-invalid="fieldErrors.schedule ? 'true' : undefined"
              >
                <div
                  v-for="(schedule, index) in editorState.event.schedules"
                  :key="index"
                  class="schedule-item"
                >
                  <EventRecurrenceView
                    ref="recurrenceViews"
                    :schedule="schedule"
                    :timezone="eventZone"
                    :index="index"
                    :can-remove="editorState.event.schedules.length > 1"
                    @remove-schedule="editorState.event.dropSchedule(index)"
                  />
                </div>
              </div>

              <!-- Always mounted so the live region exists before it is filled. -->
              <p role="status"
                 class="recurrence-warning recurrence-warning--fit"
                 :class="{ 'recurrence-warning--active': hasNoDates }">
                {{ hasNoDates ? tRecurrence('no_dates') : '' }}
              </p>

              <button
                type="button"
                class="add-schedule-btn"
                @click="editorState.event.addSchedule()"
              >
                <Plus :size="16" aria-hidden="true" />
                {{ t('add_schedule_button') }}
              </button>

              <p class="schedule-help-text">
                {{ t('schedule_help_text') }}
              </p>

              <div v-if="fieldErrors.schedule" class="translatable-form-fields">
                <p
                  id="event-schedule-error"
                  class="form-error"
                  role="alert"
                >
                  {{ fieldErrors.schedule }}
                </p>
              </div>

              <!-- Any saved event: cancel or restore the whole event. Only the
                   status is taken back, so unsaved edits are kept. -->
              <EventStatusControl
                v-if="isPersistedEvent"
                :event="editorState.event"
                @status-change="editorState.event.status = $event"
              />

              <!-- Multi-occurrence event (recurring or multiple one-offs):
                   cancellations panel trigger -->
              <div
                v-if="hasMultipleOccurrences"
                class="cancellations-trigger-wrapper"
              >
                <button
                  type="button"
                  class="cancellations-trigger"
                  data-testid="cancellations-trigger"
                  :aria-expanded="showCancellationsPanel"
                  aria-controls="event-cancellations-panel"
                  @click="showCancellationsPanel = !showCancellationsPanel"
                >
                  {{ tCancellations('toggle_button') }}
                </button>

                <div
                  v-if="showCancellationsPanel"
                  id="event-cancellations-panel"
                  class="cancellations-panel-wrapper"
                >
                  <EventCancellationsPanel
                    :event="editorState.event"
                  />
                </div>
              </div>
            </div>
          </section>

        </div>
      </form>
    </main>

    <!-- Error state when event failed to load -->
    <main v-else role="main" :aria-label="t('aria_editor_error')">
      <div class="error" role="alert">
        {{ t(editorState.err || 'error_loading_event') }}
      </div>
    </main>
  </div>

  <div v-if="showLanguagePicker">
    <language-picker :languages="availableLanguages"
                     :selectedLanguages="languages"
                     @close="closeLanguagePicker"
                     @select="handleAddLanguage" />
  </div>

  <!-- Location Picker Modal -->
  <LocationPickerModal
    v-if="showLocationPicker"
    ref="locationPickerRef"
    :locations="availableLocations"
    :selected-location-id="editorState.event?.locationId || null"
    :selected-space-id="editorState.event?.space?.id || null"
    :initial-search="locationInitialSearch"
    @location-selected="handleLocationSelected"
    @create-new="createNewLocation"
    @remove-location="handleRemoveLocation"
    @add-space="handleAddSpace"
    @close="showLocationPicker = false"
  />

  <!-- Create Location Form Modal -->
  <CreateLocationForm
    v-if="showCreateLocationForm"
    :languages="languages"
    :field-errors="locationFieldErrors"
    :submission-error="locationSubmissionError"
    @create-location="handleLocationCreated"
    @back-to-search="backToSearch"
    @close="showCreateLocationForm = false"
  />

  <!-- Add Space Sheet -->
  <AddSpaceSheet
    v-if="showAddSpace && addSpaceTargetPlace && editorState.event"
    :place="addSpaceTargetPlace"
    :calendar-id="editorState.event.calendarId"
    @saved="saveAddSpace"
    @cancelled="cancelAddSpace"
  />

  <!-- Unsaved Changes Confirmation Dialog -->
  <ModalLayout
    v-if="showUnsavedChangesDialog"
    :title="t('unsaved_changes_title')"
    :aria-describedby="leaveMessageId"
    @close="stayOnPage"
  >
    <div class="unsaved-changes-confirmation">
      <p :id="leaveMessageId">{{ t('unsaved_changes_message') }}</p>
      <div class="dialog-actions">
        <PillButton
          type="button"
          variant="ghost"
          autofocus
          @click="stayOnPage"
        >
          {{ t('unsaved_changes_cancel') }}
        </PillButton>
        <PillButton
          type="button"
          variant="secondary"
          class="danger"
          @click="confirmLeave"
        >
          {{ t('unsaved_changes_confirm') }}
        </PillButton>
      </div>
    </div>
  </ModalLayout>
</template>

<script setup>
import { ref, onBeforeMount, onMounted, computed, watch, nextTick, useId } from 'vue';
import { useRouter, onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router';
import { useTranslation } from 'i18next-vue';
import i18next from 'i18next';
import { ArrowLeft, Plus } from 'lucide-vue-next';
import EventRecurrenceView from './event_recurrence.vue';
import { browserTimezone, formatTimezone, timezoneOptions } from './event-zones';
import { eventHasNoDates } from './recurrence-occurrences';
import EventCancellationsPanel from './EventCancellationsPanel.vue';
import EventStatusControl from './EventStatusControl.vue';
import languagePicker from '@/client/components/common/language-picker.vue';
import AudienceRadioGroup from '@/client/components/common/audience-radio-group.vue';
import ImageUpload from '@/client/components/common/media/image-upload.vue';
import ImageWorkspace from '@/client/components/common/media/image-workspace.vue';
import ImageAltEditor from '@/client/components/common/media/ImageAltEditor.vue';
import { clearImageAlt } from '@/client/components/common/media/image-alt';
import CategorySelector from './category-selector.vue';
import SeriesSelector from './series-selector.vue';
import ModalLayout from '@/client/components/common/modal.vue';
import PillButton from '@/client/components/common/pill-button.vue';
import LanguageTabSelector from '@/client/components/common/language-tab-selector.vue';
import HelpButton from '@/client/components/common/help-button.vue';
import LocationDisplayCard from '@/client/components/common/location-display-card.vue';
import LocationPickerModal from '@/client/components/common/location-picker-modal.vue';
import CreateLocationForm from '@/client/components/common/create-location-form.vue';
import AddSpaceSheet from '@/client/components/common/add-space-sheet.vue';
import { ValidationError } from '@/common/exceptions';
import { DEFAULT_LANGUAGE_CODE } from '@/common/i18n/languages';
import iso6391 from 'iso-639-1-dir';
import { languageDisplayName } from '@/common/i18n/language-names';

// Composables
import { useBeforeUnload } from '@/client/composables/useBeforeUnload';
import { useEventEditor } from '@/client/composables/useEventEditor';
import { useLocationManagement } from '@/client/composables/useLocationManagement';
import { createEventSnapshot, useUnsavedChanges } from '@/client/composables/useUnsavedChanges';
import { useLanguageManagement } from '@/client/composables/useLanguageManagement';

import { revealBelowHeader } from '@/client/composables/revealBelowHeader';

// Props for edit mode (eventId passed from route)
const props = defineProps({
  eventId: {
    type: String,
    default: null,
  },
});

// Router
const router = useRouter();

// Translation
const { t } = useTranslation('event_editor', {
  keyPrefix: 'editor',
});
const { t: tExternalLink } = useTranslation('event_editor', {
  keyPrefix: 'external_link',
});
const { t: tCancellations } = useTranslation('event_editor', {
  keyPrefix: 'cancellations',
});
const { t: tRecurrence } = useTranslation('event_editor', {
  keyPrefix: 'recurrence',
});

// Event editor composable
const {
  state: editorState,
  selectedCategories,
  selectedSeriesId,
  mediaId,
  fieldErrors,
  clearFieldError,
  initializeEvent,
  saveEvent,
  pageTitle,
} = useEventEditor(DEFAULT_LANGUAGE_CODE);

// Location management composable
const {
  availableLocations,
  showLocationPicker,
  showCreateLocationForm,
  showAddSpace,
  addSpaceTargetPlaceId,
  locationFieldErrors,
  locationSubmissionError,
  initialSearch: locationInitialSearch,
  fetchLocations,
  openLocationPicker,
  selectLocation,
  createNewLocation,
  createLocation,
  removeLocation,
  backToSearch,
  openAddSpace,
  saveAddSpace,
  cancelAddSpace,
} = useLocationManagement();

/**
 * Resolved Place for the add-space sheet. Looks up the target placeId in
 * availableLocations; returns null if the target is unset or the place
 * is no longer present (defensive — should not happen in practice).
 */
const addSpaceTargetPlace = computed(() =>
  availableLocations.value.find(loc => loc.id === addSpaceTargetPlaceId.value) ?? null,
);

// Unsaved changes composable
const {
  isDirty,
  snapshotReady,
  showUnsavedChangesDialog,
  initializeSnapshot,
  resetSnapshot,
  checkDirtyState,
  handleBack,
  confirmLeave,
  cancelLeave,
  setupNavigationGuard,
} = useUnsavedChanges();
useBeforeUnload(isDirty);

// Language management composable.
// onLanguageRemoved drops the per-language content from the event so the
// edit_event.vue is responsible for entity-level side effects; the
// composable owns only UI state.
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
  onLanguageRemoved: (language) => {
    editorState.event?.dropContent(language);
    focusCurrentLanguageTab();
  },
});

// Names the content panel after its language tab
const contentLangTabs = ref(null);

/**
 * Moves focus to the selected language tab. Removing a language takes its tab,
 * and possibly the Remove link, off the page; without this focus falls to body.
 */
const focusCurrentLanguageTab = async () => {
  await nextTick();
  const tabId = contentLangTabs.value?.tabId(currentLanguage.value);
  if (tabId) document.getElementById(tabId)?.focus();
};

// Error container and sticky header refs for revealing errors
const errorContainer = ref(null);
const pageHeader = ref(null);

// Takes focus after Stay when the dialog has nothing to return it to
const pageHeading = ref(null);

// Links the leave dialog to its message
const leaveMessageId = useId();

// Modal refs
const locationPickerRef = ref(null);

// One schedule editor per schedule (v-for ref, so an array)
const recurrenceViews = ref([]);

/**
 * The event's one time zone (DEC-023): every schedule is shown and saved in
 * it. It opens in the base schedule's zone, and in the browser's only when no
 * schedule has a start (a new event). The zone it opened in is always offered,
 * even when the browser's list lacks it, so an edit never silently moves the
 * event to another zone.
 */
const loadedZone = ref(browserTimezone());
const eventZone = ref(loadedZone.value);
const timezones = computed(() => timezoneOptions(loadedZone.value));

// Runs before the form renders (pre flush), so the schedule editors mount in
// the loaded zone rather than re-zoning from a provisional one.
watch(
  () => editorState.event,
  (event) => {
    if (!event) return;
    loadedZone.value = event.baseSchedule()?.startDate?.zoneName ?? browserTimezone();
    eventZone.value = loadedZone.value;
  },
  { immediate: true },
);

/**
 * Puts every positive schedule in the event's zone at its own instants. A
 * schedule the user did not touch can still carry another zone from storage.
 */
const applyEventZone = (event) => {
  const zone = eventZone.value;
  for (const schedule of event.schedules) {
    if (schedule.isExclusion) continue;
    schedule.startDate = schedule.startDate?.setZone(zone) ?? null;
    schedule.endDate = schedule.endDate?.setZone(zone) ?? null;
    schedule.eventEndTime = schedule.eventEndTime?.setZone(zone) ?? null;
  }
};

// The dropdown shows 'more_info' when the event has no prompt set; the
// value is only persisted as urlPrompt when the user actually provides a
// URL (see handleSaveEvent, which strips urlPrompt to null when the URL
// is empty to satisfy the backend's both-or-neither rule).
const urlPromptProxy = computed({
  get: () => editorState.event?.urlPrompt ?? 'more_info',
  set: (value) => {
    if (!editorState.event) return;
    editorState.event.urlPrompt = value || null;
  },
});

/**
 * Positive (non-exclusion) schedules. Exclusion rows are cancellation/EXDATE
 * markers, not occurrence-producing schedules, so the cancel-UI gating reasons
 * only over positive schedules.
 */
const positiveSchedules = computed(() => {
  return (editorState.event?.schedules ?? []).filter((schedule) => !schedule.isExclusion);
});

/**
 * Whether the schedules being edited produce no date (an end before the start,
 * say). Judged on the rules alone: the editor holds no exclusion rows, so a
 * hidden cancellation does not count here as it does in the event list. Save
 * stays enabled; an owner may save such a draft on purpose.
 */
const hasNoDates = computed(() => eventHasNoDates(positiveSchedules.value, eventZone.value));

/**
 * Whether the event has been persisted (has a server-assigned id). The cancel
 * and cancellations UI both act on the backend's copy by event id, so they are
 * only meaningful for a saved event. In create mode the event has
 * no id and neither control should render.
 */
const isPersistedEvent = computed(() => Boolean(editorState.event?.id));

/**
 * A multi-occurrence event: a recurring schedule OR multiple positive
 * (one-off) schedules. These also get the cancellations panel, which manages
 * single dates and expands rdates across all occurrences.
 */
const hasMultipleOccurrences = computed(() => {
  if (!isPersistedEvent.value) return false;
  const positive = positiveSchedules.value;
  if (positive.length === 0) return false;
  return (
    positive.length > 1 ||
    positive.some((schedule) => schedule.frequency !== null && schedule.frequency !== undefined)
  );
});

/**
 * Visibility of the cancellations panel. Collapsed by default so the DATE &
 * TIME section stays compact for the common case.
 */
const showCancellationsPanel = ref(false);

/**
 * Translated page title
 */
const translatedPageTitle = computed(() => {
  const titleKey = pageTitle.value;
  return t(titleKey + '_title', titleKey.replace(/_/g, ' '));
});

/**
 * Language tabs that have validation errors (missing required title field).
 * Used to show a visual indicator on inactive tabs that need attention.
 */
const erroredTabs = computed(() => {
  if (!editorState.event) return [];
  return languages.value.filter((lang) => {
    const name = editorState.event.content(lang).name;
    return !name || name.trim() === '';
  });
});

/**
 * URL for a freshly-uploaded image that has not yet been persisted.
 * Allows the workspace to display the image immediately after upload.
 */
const localPreviewUrl = ref(null);

/**
 * Computed image data for the ImageWorkspace component.
 * Returns null when no image is attached (shows uploader instead).
 */
const eventImage = computed(() => {
  if (!mediaId.value || !editorState.event) return null;

  // Prefer the local preview URL for freshly-uploaded images,
  // fall back to the API media endpoint for persisted images.
  const url = localPreviewUrl.value || `/api/v1/media/${mediaId.value}`;

  return {
    url,
    mediaFocalPointX: editorState.event.mediaFocalPointX ?? 0.5,
    mediaFocalPointY: editorState.event.mediaFocalPointY ?? 0.5,
    mediaZoom: editorState.event.mediaZoom ?? 1.0,
  };
});

/**
 * Handle back button click
 */
const handleBackClick = () => {
  handleBack(router);
};

/**
 * Closes the leave dialog and keeps the changes.
 *
 * The dialog returns focus to the element that had it when the guard fired.
 * The heading takes it only when there was no such element or it has left the page.
 */
const stayOnPage = async () => {
  cancelLeave();
  await nextTick();
  if (!document.activeElement || document.activeElement === document.body) {
    pageHeading.value?.focus();
  }
};

/**
 * Handle image upload completion.
 * Sets the mediaId and captures a local preview URL so the workspace
 * can display the image immediately without waiting for a server round-trip.
 */
const handleImageUpload = (results) => {
  if (results && results.length > 0 && results[0].success) {
    mediaId.value = results[0].media.id;
    // Use the blob preview URL for immediate display — the media is still
    // 'pending' on the server until the event is saved, so the API endpoint
    // would return 202.
    localPreviewUrl.value = results[0].previewUrl || `/api/v1/media/${results[0].media.id}`;
  }
};

/**
 * Handle focal point / zoom adjustments from the image workspace.
 */
const handleImageAdjust = ({ mediaFocalPointX, mediaFocalPointY, mediaZoom }) => {
  if (!editorState.event) return;
  editorState.event.mediaFocalPointX = mediaFocalPointX;
  editorState.event.mediaFocalPointY = mediaFocalPointY;
  editorState.event.mediaZoom = mediaZoom;
};

/**
 * Drop the description of the image being detached, in every language.
 *
 * This screen has to do it explicitly: the working event keeps its identity
 * across a removal or a swap, so the alt editor never re-seeds itself from the
 * changed media and nothing else would clear the text.
 */
const clearEventImageAlt = () => {
  if (!editorState.event) return;
  clearImageAlt(editorState.event);
};

/**
 * Handle image replacement — clears the current image so the uploader re-appears.
 */
const handleImageReplace = () => {
  mediaId.value = null;
  localPreviewUrl.value = null;
  clearEventImageAlt();
};

/**
 * Handle image removal — clears the image and resets focal point to defaults.
 */
const handleImageRemove = () => {
  mediaId.value = null;
  localPreviewUrl.value = null;
  clearEventImageAlt();
  if (editorState.event) {
    editorState.event.mediaFocalPointX = 0.5;
    editorState.event.mediaFocalPointY = 0.5;
    editorState.event.mediaZoom = 1.0;
  }
};

/**
 * Handle category selection changes
 */
const handleCategoriesChanged = (categories) => {
  selectedCategories.value = categories;
};

/**
 * Handle series selection changes
 */
const handleSeriesChanged = (seriesId) => {
  selectedSeriesId.value = seriesId;
};

/**
 * Handle opening the location picker modal.
 *
 * Passes both the calendar ID (for fetching Places) and the calendar URL name
 * (for prefetching each Place's Spaces) so the picker can render its flat
 * Place + Spaces list.
 */
const handleOpenLocationPicker = async () => {
  if (editorState.event) {
    await openLocationPicker(editorState.event.calendarId);
  }
};

/**
 * Handle location selection from the picker.
 *
 * Picker emits `{ placeId, spaceId | null }` (null = whole venue, NOT undefined).
 * The composable resolves the Space inline from the chosen Place's
 * `place.spaces` array — no separate Spaces cache.
 */
const handleLocationSelected = async (selection) => {
  if (editorState.event) {
    selectLocation(selection, editorState.event);
  }
};

/**
 * Handle location creation from the create form
 */
const handleLocationCreated = async (locationData) => {
  if (editorState.event) {
    try {
      await createLocation(editorState.event.calendarId, locationData, editorState.event);
    }
    catch (error) {
      // ValidationError populates locationFieldErrors / locationSubmissionError
      // in the composable; surface a generic toast only for non-validation failures.
      if (!(error instanceof ValidationError)) {
        console.error('Error creating location:', error);
        editorState.err = t('location_create_error');
      }
    }
  }
};

/**
 * Handle "Remove location" button click
 */
const handleRemoveLocation = () => {
  if (editorState.event) {
    removeLocation(editorState.event);
  }
};

/**
 * Handle the picker's per-Place "add space" action — hands off to the
 * composable, which closes the picker and opens the add-space sheet for
 * the target Place.
 */
const handleAddSpace = ({ placeId }) => {
  openAddSpace(placeId);
};

/**
 * Handle adding a language
 */
const handleAddLanguage = (language) => {
  if (editorState.event) {
    addLanguage(language);
  }
  closeLanguagePicker();
};

/**
 * Handle removing a language — shows a confirmation dialog before removing.
 */
const handleRemoveLanguage = (language) => {
  if (!editorState.event) return;
  const languageName = languageDisplayName(language, i18next.language);
  const message = t(
    'remove_translation_confirm',
    `Remove the ${languageName} translation? This will permanently delete all ${languageName} content for this event.`,
    { language: languageName },
  );
  if (!window.confirm(message)) return;
  removeLanguage(language);
};

/**
 * Handle save event
 */
// The control that should receive focus after a failed save, or null when no
// control is rendered as invalid. The schedule error marks its non-focusable
// group wrapper invalid, so prefer the first control inside it that is itself
// marked invalid, else its first control; inputs have no descendants.
// (This script block is plain JS: no TS generics here.)
const firstInvalidControl = () => {
  if (Object.keys(fieldErrors).length === 0) return null;
  const firstInvalid = document.querySelector('[aria-invalid="true"]');
  return firstInvalid?.querySelector('[aria-invalid="true"]')
    ?? firstInvalid?.querySelector('input, select, textarea')
    ?? firstInvalid
    ?? null;
};

const handleSaveEvent = async () => {
  // Only persist urlPrompt when an external URL is actually set; the
  // backend requires both fields to be set together or both cleared.
  if (editorState.event) {
    const url = (editorState.event.externalUrl ?? '').trim();
    if (!url) {
      editorState.event.externalUrl = null;
      editorState.event.urlPrompt = null;
    }
    else {
      // Ensure urlPrompt reflects the proxy value (may be null if event was
      // loaded without a prompt, but the UI defaulted to 'more_info').
      editorState.event.urlPrompt = urlPromptProxy.value;
    }
    applyEventZone(editorState.event);
  }

  await saveEvent(t, () => {
    resetSnapshot(snapshotInput.value);
  });
  // With no valid schedule, a partially typed time input is the likely
  // cause: its value reads as empty. Let each schedule editor mark any such
  // input at field level, alongside the group message.
  if (fieldErrors.schedule) {
    recurrenceViews.value.forEach((view) => view?.checkTimeInputs());
  }
  // Move focus to first errored field for keyboard/screen reader users.
  await nextTick();
  const target = firstInvalidControl();
  if (target) {
    revealBelowHeader(target, pageHeader.value);
  }
};

// Reveal and focus each new error below the sticky header. saveEvent clears
// the error before every attempt, so a repeated failure fires this again.
// When a field is marked invalid it owns focus (handleSaveEvent moves it
// there); the error box stays announced through its live region.
watch(() => editorState.err, async (newError) => {
  if (newError) {
    await nextTick();
    if (firstInvalidControl()) {
      return;
    }
    if (errorContainer.value) {
      revealBelowHeader(errorContainer.value, pageHeader.value);
    }
  }
}, { deep: true });

// Everything Save sends, compared with the baseline to find unsaved changes.
// A plain watch on the serialized state sees every field, so a field added to
// the editor's event needs no watcher of its own.
const snapshotInput = computed(() => ({
  event: editorState.event,
  selectedCategories: selectedCategories.value,
  mediaId: mediaId.value,
  focalPoint: {
    x: editorState.event?.mediaFocalPointX ?? 0.5,
    y: editorState.event?.mediaFocalPointY ?? 0.5,
  },
  zoom: editorState.event?.mediaZoom ?? 1.0,
  seriesId: selectedSeriesId.value,
  eventZone: eventZone.value,
}));
const currentSnapshot = computed(() => createEventSnapshot(snapshotInput.value));

const updateDirtyState = () => {
  isDirty.value = checkDirtyState(snapshotInput.value);
};

watch(currentSnapshot, () => {
  if (snapshotReady.value) {
    updateDirtyState();
  }
});

/**
 * Initialize event editor and then take snapshot
 */
onBeforeMount(async () => {
  await initializeEvent(
    props.eventId,
    (updatedLanguages) => {
      languages.value = updatedLanguages;
    },
    fetchLocations,
    t,
  );

  // Let the event watcher set the loaded event's zone before it is read here;
  // initializeSnapshot itself waits for the form to render.
  await nextTick();
  await initializeSnapshot(snapshotInput.value);
});

/**
 * Navigation guard to check for unsaved changes. /event serves both a new event
 * and a duplicate (?from=), so a query change updates the route without leaving it.
 */
onBeforeRouteLeave((to, from) => setupNavigationGuard(to, from));
onBeforeRouteUpdate((to, from) => setupNavigationGuard(to, from));

// Expose properties for testing
defineExpose({
  isDirty,
  snapshotReady,
  showUnsavedChangesDialog,
  state: editorState,
  selectedCategories,
  selectedSeriesId,
  mediaId,
  fieldErrors,
  confirmLeave,
  cancelLeave,
  // Expose checkDirtyState for manual triggering in tests
  checkDirtyState: updateDirtyState,
});
</script>
