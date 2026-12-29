<script setup>
import { reactive, ref, nextTick, onMounted, watch, useId } from 'vue';
import { useTranslation } from 'i18next-vue';
import i18next from 'i18next';
import { X } from 'lucide-vue-next';
import iso6391 from 'iso-639-1-dir';
import { languageDisplayName } from '@/common/i18n/language-names';
import { EventCategory } from '@/common/model/event_category';
import { EventCategoryContent } from '@/common/model/event_category_content';
import { DuplicateCategoryNameError } from '@/common/exceptions/category';
import CategoryService from '@/client/service/category';
import { useLanguageManagement } from '@/client/composables/useLanguageManagement';
import ModalLayout from '@/client/components/common/modal.vue';
import LanguagePicker from '@/client/components/common/language-picker.vue';
import PillButton from '@/client/components/common/pill-button.vue';

const emit = defineEmits(['close', 'saved']);

const props = defineProps({
  category: {
    type: Object, // EventCategory
    required: true,
  },
});

const { t } = useTranslation('categories', {
  keyPrefix: 'management',
});

const uid = useId();

const categoryService = new CategoryService();

const state = reactive({
  isSaving: false,
  error: '',
});

// The editor's own copy of the category: typing, language changes and the id a
// create assigns must not reach the object the parent passed in.
const localCategory = ref(null);

// Language management composable. Entity-level side effects (adding/dropping
// per-language content on the category) are wired through the hooks; the
// composable owns only UI state (active languages, current selection,
// picker modal visibility). Destructured so refs auto-unwrap in the
// template.
const {
  languages,
  availableLanguages,
  showLanguagePicker,
  addLanguage,
  removeLanguage,
  openLanguagePicker,
  closeLanguagePicker,
} = useLanguageManagement({
  onLanguageAdded: (language) => {
    if (!localCategory.value) return;
    if (localCategory.value.getLanguages().includes(language)) return;
    localCategory.value.addContent(new EventCategoryContent(language, ''));
  },
  onLanguageRemoved: (language) => {
    if (!localCategory.value) return;
    localCategory.value.dropContent(language);
  },
});

// Initialize the local category when props change. Re-seed the language
// composable's active list from the entity so async-loaded categories
// populate `availableLanguages` (which the picker excludes from). The list is
// exactly the category's languages, so a language it lacks (e.g. English) stays
// pickable. The
// composable's `currentLanguage` is unused here — this component renders
// all languages inline via v-for rather than via a tab selector.
watch(() => props.category, (newCategory) => {
  if (newCategory) {
    localCategory.value = EventCategory.fromObject(newCategory.toObject());
    const categoryLanguages = newCategory.getLanguages();
    if (categoryLanguages.length > 0) {
      languages.value = categoryLanguages;
    }
  }
}, { immediate: true });

const categoryNameInput = ref(null);

/**
 * Check if the category can be saved (has at least one non-empty name)
 */
function canSaveCategory() {
  if (!localCategory.value) return false;
  const categoryLanguages = localCategory.value.getLanguages();
  return categoryLanguages.some(language => {
    const content = localCategory.value.content(language);
    return content && content.name.trim().length > 0;
  });
}

/**
 * Save the category
 */
async function saveCategory() {
  if (!canSaveCategory()) {
    state.error = t('error_empty_name');
    return;
  }

  state.isSaving = true;
  state.error = '';

  try {
    let savedCategory;
    savedCategory = await categoryService.saveCategory(localCategory.value);

    emit('saved', savedCategory);
    emit('close');
  }
  catch (error) {
    if (error instanceof DuplicateCategoryNameError) {
      state.error = t('error_duplicate_name');
    }
    else {
      console.error('Error saving category:', error);
      state.error = localCategory.value?.id ? t('error_update_category') : t('error_create_category');
    }
  }
  finally {
    state.isSaving = false;
  }
}

/**
 * Handle adding a language from the picker. Delegates to the composable
 * for state and entity side effects (via onLanguageAdded), then closes
 * the picker modal.
 */
function handleAddLanguage(language) {
  addLanguage(language);
  closeLanguagePicker();
}

// Focus input when component mounts. The watch above handles seeding the
// composable's currentLanguage from the entity; here we just focus the
// first input.
onMounted(() => {
  nextTick(() => {
    // categoryNameInput.value is an array because the ref is used in a v-for
    const firstInput = Array.isArray(categoryNameInput.value)
      ? categoryNameInput.value[0]
      : categoryNameInput.value;
    if (firstInput) {
      firstInput.focus();
    }
  });
});
</script>

<template>
  <ModalLayout
    :title="localCategory?.id ? t('edit_category_title') : t('add_category_title')"
    modal-class="category-editor-modal"
    @close="$emit('close')"
  >
    <div class="category-editor">
      <div
        v-if="state.error"
        class="alert alert--error"
        role="alert"
      >
        {{ state.error }}
      </div>

      <p :id="`${uid}-name-help`" class="form-helper">{{ t('category_name_help') }}</p>

      <div class="language-fields">
        <div
          v-for="lang in localCategory?.getLanguages()"
          :key="lang"
          class="language-field"
        >
          <label :for="`${uid}-name-${lang}`" class="language-label">{{ t('category_name_language_label', { language: languageDisplayName(lang, i18next.language) }) }}</label>
          <div class="language-input-wrapper">
            <input
              :id="`${uid}-name-${lang}`"
              type="text"
              class="language-input"
              v-model="localCategory.content(lang).name"
              :dir="iso6391.getDir(lang) == 'rtl' ? 'rtl' : ''"
              :aria-describedby="`${uid}-name-help`"
              :placeholder="t('category_name_placeholder')"
              :disabled="state.isSaving"
              @keyup.enter="saveCategory"
              ref="categoryNameInput"
            />
            <button
              v-if="localCategory && localCategory.getLanguages().length > 1"
              type="button"
              class="remove-language-button"
              :aria-label="t('remove_language', { language: languageDisplayName(lang, i18next.language) })"
              @click="removeLanguage(lang)"
            >
              <X :size="16" :stroke-width="2" />
            </button>
          </div>
        </div>
      </div>

      <button
        type="button"
        class="add-language-button"
        @click="openLanguagePicker"
      >
        + {{ t('add_language') }}
      </button>

      <div class="form-actions">
        <button
          type="button"
          class="btn btn--ghost"
          @click="$emit('close')"
          :disabled="state.isSaving"
        >
          {{ t('cancel_button') }}
        </button>
        <PillButton
          variant="primary"
          @click="saveCategory"
          :disabled="state.isSaving || !canSaveCategory()"
        >
          {{ state.isSaving ? (localCategory?.id ? t('updating') : t('creating')) : (localCategory?.id ? t('save_button') : t('create_button')) }}
        </PillButton>
      </div>
    </div>

    <!-- Language Picker - Inside dialog for proper z-index layering -->
    <LanguagePicker
      v-if="showLanguagePicker"
      :languages="availableLanguages"
      :selectedLanguages="localCategory ? localCategory.getLanguages() : []"
      @select="handleAddLanguage"
      @close="closeLanguagePicker"
    />
  </ModalLayout>
</template>

<style lang="scss" scoped>
@use '../../../assets/style/components/calendar-admin' as *;
@use '../../../assets/style/mixins/buttons' as *;

// Constrain modal width to match reference design
:global(.category-editor-modal > div) {
  max-width: 600px !important;
}

.category-editor {
  display: flex;
  flex-direction: column;
  gap: var(--pav-space-4);
}

.form-helper {
  margin: 0;
  color: var(--pav-text-secondary);
  font-size: var(--pav-font-size-small);
}

.language-fields {
  display: flex;
  flex-direction: column;
  gap: var(--pav-space-3);
}

.language-field {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: var(--pav-space-3);
}

.language-label {
  font-weight: var(--pav-font-weight-medium);
  font-size: var(--pav-font-size-small);
  color: var(--pav-text-secondary);
  min-width: 80px;
  flex-shrink: 0;
}

.language-input-wrapper {
  display: flex;
  align-items: center;
  gap: var(--pav-space-2);
  flex: 1;
}

.language-input {
  @include admin-form-input;
  flex: 1;
}

.remove-language-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: var(--pav-space-2);
  background: none;
  border: none;
  border-radius: var(--pav-border-radius-sm);
  color: var(--pav-text-muted);
  cursor: pointer;
  transition: color 0.2s, background-color 0.2s;

  &:hover {
    color: var(--pav-text-secondary);
    background: var(--pav-interactive-hover);
  }
}

// Adopts the shared ghost-button styling via mixins rather than stacking
// `btn btn--ghost` utility classes in the markup; `align-self` positions it
// within the column.
.add-language-button {
  @include btn-base;
  @include btn-ghost;
  align-self: flex-start;
}

.form-actions {
  display: flex;
  gap: var(--pav-space-3);
  justify-content: flex-end;
  margin-top: var(--pav-space-4);
  padding-top: var(--pav-space-4);
  border-block-start: var(--pav-border-width-1) solid var(--pav-border-primary);
}
</style>
