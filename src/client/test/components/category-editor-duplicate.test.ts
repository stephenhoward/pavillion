import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia } from 'pinia';
import I18NextVue from 'i18next-vue';
import i18next from 'i18next';
import CategoryEditor from '@/client/components/logged_in/calendar-content/category-editor.vue';
import CategoryService from '@/client/service/category';
import { EventCategory } from '@/common/model/event_category';
import { EventCategoryContent } from '@/common/model/event_category_content';
import { DuplicateCategoryNameError } from '@/common/exceptions/category';

// Minimal translations required by CategoryEditor
const CATEGORY_TRANSLATIONS = {
  'management.add_category_title': 'Add a Category',
  'management.edit_category_title': 'Edit Category',
  'management.category_name_help': 'Enter a descriptive name for this category',
  'management.category_name_placeholder': 'Category name',
  'management.category_name_language_label': 'Category name ({{language}})',
  'management.create_button': 'Create Category',
  'management.cancel_button': 'Cancel',
  'management.save_button': 'Save Changes',
  'management.creating': 'Creating category...',
  'management.updating': 'Updating category...',
  'management.error_empty_name': 'Category name cannot be empty',
  'management.error_create_category': 'Error creating category',
  'management.error_update_category': 'Error updating category',
  'management.error_duplicate_name': 'A category with this name already exists',
  'management.add_language': 'Add Language',
  'management.remove_language': 'Remove {{language}} translation',
};

/**
 * Create a test EventCategory with English content
 */
function createNewCategory(name = ''): EventCategory {
  const category = new EventCategory('', 'calendar-123');
  category.addContent(new EventCategoryContent('en', name));
  return category;
}

/**
 * Create a test EventCategory with two languages (English + Spanish)
 */
function createBilingualCategory(): EventCategory {
  const category = new EventCategory('cat-1', 'calendar-123');
  category.addContent(new EventCategoryContent('en', 'Technology'));
  category.addContent(new EventCategoryContent('es', 'Tecnología'));
  return category;
}

/**
 * Mount the CategoryEditor with stubs to bypass dialog/modal limitations in happy-dom
 */
const mountEditor = (category: EventCategory, languagePickerStub: object = { template: '<div />' }) => {
  return mount(CategoryEditor, {
    global: {
      plugins: [
        [I18NextVue, { i18next }],
        createPinia(),
      ],
      stubs: {
        // Stub ModalLayout to render slot content directly
        ModalLayout: {
          template: '<div><slot /></div>',
          props: ['title', 'modalClass'],
          emits: ['close'],
        },
        // Stub LanguagePicker — not needed in these tests
        LanguagePicker: languagePickerStub,
        // Stub PillButton to render as a button
        PillButton: {
          template: '<button @click="$emit(\'click\')" :disabled="disabled"><slot /></button>',
          props: ['variant', 'disabled'],
          emits: ['click'],
        },
        // Stub lucide icon used in the remove-language button
        X: { template: '<span />' },
      },
    },
    props: { category },
  });
};

describe('CategoryEditor — duplicate name validation', () => {
  beforeAll(async () => {
    await i18next.init({
      lng: 'en',
      resources: {
        en: {
          categories: CATEGORY_TRANSLATIONS,
        },
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows duplicate name error when server returns DuplicateCategoryNameError', async () => {
    const category = createNewCategory('Technology');

    vi.spyOn(CategoryService.prototype, 'saveCategory').mockRejectedValue(
      new DuplicateCategoryNameError(),
    );

    const wrapper = mountEditor(category);
    await flushPromises();

    // Find and click the primary save button (PillButton stub renders a <button>)
    const buttons = wrapper.findAll('button');
    const saveBtn = buttons.find(b => b.text() === 'Create Category');
    expect(saveBtn).toBeTruthy();
    await saveBtn!.trigger('click');
    await flushPromises();

    const alert = wrapper.find('.alert.alert--error');
    expect(alert.exists()).toBe(true);
    expect(alert.text()).toBe('A category with this name already exists');

    wrapper.unmount();
  });

  it('shows generic create error for non-duplicate failures on a new category', async () => {
    const category = createNewCategory('Technology');

    vi.spyOn(CategoryService.prototype, 'saveCategory').mockRejectedValue(
      new Error('Network error'),
    );

    const wrapper = mountEditor(category);
    await flushPromises();

    const buttons = wrapper.findAll('button');
    const saveBtn = buttons.find(b => b.text() === 'Create Category');
    expect(saveBtn).toBeTruthy();
    await saveBtn!.trigger('click');
    await flushPromises();

    const alert = wrapper.find('.alert.alert--error');
    expect(alert.exists()).toBe(true);
    expect(alert.text()).toBe('Error creating category');

    wrapper.unmount();
  });

  it('emits saved and close events when save succeeds', async () => {
    const category = createNewCategory('Unique Name');
    const savedCategory = createNewCategory('Unique Name');

    vi.spyOn(CategoryService.prototype, 'saveCategory').mockResolvedValue(savedCategory);

    const wrapper = mountEditor(category);
    await flushPromises();

    const buttons = wrapper.findAll('button');
    const saveBtn = buttons.find(b => b.text() === 'Create Category');
    expect(saveBtn).toBeTruthy();
    await saveBtn!.trigger('click');
    await flushPromises();

    expect(wrapper.emitted('saved')).toBeTruthy();
    expect(wrapper.emitted('close')).toBeTruthy();

    wrapper.unmount();
  });
});

describe('CategoryEditor — language removal wiring', () => {
  beforeAll(async () => {
    await i18next.init({
      lng: 'en',
      resources: {
        en: {
          categories: CATEGORY_TRANSLATIONS,
        },
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('drops the removed language from the category when its remove button is clicked', async () => {
    const category = createBilingualCategory();

    const wrapper = mountEditor(category);
    await flushPromises();

    // One remove-language button per language field (rendered because the
    // category has more than one language). Order follows getLanguages():
    // [en, es]; click the second to remove the non-default language.
    const removeButtons = wrapper.findAll('.remove-language-button');
    expect(removeButtons).toHaveLength(2);
    await removeButtons[1].trigger('click');
    await flushPromises();

    // The removal applies to the editor's copy, not to the category passed in.
    expect(wrapper.findAll('.language-field')).toHaveLength(1);
    expect(wrapper.find('label.language-label').text()).toContain('English');
    expect(category.getLanguages()).toEqual(['en', 'es']);

    wrapper.unmount();
  });
});

describe('CategoryEditor — language list matches the category', () => {
  beforeAll(async () => {
    await i18next.init({
      lng: 'en',
      resources: { en: { categories: CATEGORY_TRANSLATIONS } },
    });
  });

  function createSpanishFrenchCategory(): EventCategory {
    const category = new EventCategory('cat-2', 'calendar-123');
    category.addContent(new EventCategoryContent('es', 'Tecnología'));
    category.addContent(new EventCategoryContent('fr', 'Technologie'));
    return category;
  }

  it('offers English in the picker when the category has no English content', async () => {
    const pickerStub = {
      template: '<div class="language-picker-stub" />',
      props: ['languages', 'selectedLanguages'],
      emits: ['select', 'close'],
    };
    const wrapper = mountEditor(createSpanishFrenchCategory(), pickerStub);
    await flushPromises();

    await wrapper.find('.add-language-button').trigger('click');
    await flushPromises();

    const picker = wrapper.findComponent('.language-picker-stub');
    expect(picker.exists()).toBe(true);
    expect(picker.props('languages')).toContain('en');

    wrapper.unmount();
  });

  it('leaves no English content when a language is removed from a category without it', async () => {
    const category = createSpanishFrenchCategory();
    const wrapper = mountEditor(category);
    await flushPromises();

    await wrapper.findAll('.remove-language-button')[0].trigger('click');
    await flushPromises();

    expect(wrapper.findAll('.language-field')).toHaveLength(1);
    expect(wrapper.find('label.language-label').text()).toContain('French');
    expect(category.getLanguages()).toEqual(['es', 'fr']);

    wrapper.unmount();
  });
});

describe('CategoryEditor — remove-language button names', () => {
  beforeAll(async () => {
    await i18next.init({
      lng: 'en',
      resources: {
        en: {
          categories: CATEGORY_TRANSLATIONS,
        },
      },
    });
  });

  it('gives each remove button a distinct name that includes its language', async () => {
    const wrapper = mountEditor(createBilingualCategory());
    await flushPromises();

    const names = wrapper.findAll('.remove-language-button').map(b => b.attributes('aria-label'));
    expect(names).toEqual(['Remove English translation', 'Remove Spanish translation']);

    wrapper.unmount();
  });
});

describe('CategoryEditor — name field labels', () => {
  beforeAll(async () => {
    await i18next.init({
      lng: 'en',
      resources: {
        en: {
          categories: CATEGORY_TRANSLATIONS,
        },
      },
    });
  });

  it('names each input by field and language, linked to the helper text', async () => {
    const wrapper = mountEditor(createBilingualCategory());
    await flushPromises();

    const fields = wrapper.findAll('.language-field');
    expect(fields).toHaveLength(2);

    const helper = wrapper.find('.form-helper');
    const helperId = helper.attributes('id');
    expect(helperId).toBeTruthy();

    const languageNames = ['English', 'Spanish'];
    const ids = fields.map((field, i) => {
      const label = field.find('label.language-label');
      const input = field.find('input.language-input');
      const id = input.attributes('id');
      expect(id).toBeTruthy();
      expect(label.attributes('for')).toBe(id);
      expect(label.text()).toContain('Category name');
      expect(label.text()).toContain(languageNames[i]);
      expect(input.attributes('aria-describedby')).toBe(helperId);
      return id;
    });
    expect(new Set(ids).size).toBe(ids.length);
    expect(helper.text()).toBe('Enter a descriptive name for this category');

    wrapper.unmount();
  });
});
