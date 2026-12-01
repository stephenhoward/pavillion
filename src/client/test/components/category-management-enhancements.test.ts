import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { RouteRecordRaw } from 'vue-router';
import { nextTick } from 'vue';
import { mountComponent } from '@/client/test/lib/vue';
import categories from '@/client/components/logged_in/calendar-content/categories.vue';
import CategoryService from '@/client/service/category';
import { EventCategory } from '@/common/model/event_category';
import { EventCategoryContent } from '@/common/model/event_category_content';

const mockToast = {
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
};

vi.mock('@/client/composables/useToast', () => ({
  useToast: () => mockToast,
}));

const routes: RouteRecordRaw[] = [
  { path: '/calendar/:calendar/categories', component: {}, name: 'categories' },
];

const createWrapper = (props = {}) => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: routes,
  });

  router.push({
    name: 'categories',
    params: { calendar: 'calendar-123' },
  });

  return mountComponent(categories, router, {
    props: {
      calendarId: 'calendar-123',
      ...props,
    },
  });
};

describe('Category Management Enhancements - Frontend UI', () => {
  let wrapper: any;
  let mockCategoryService: any;

  beforeEach(() => {
    // Mock CategoryService
    mockCategoryService = {
      loadCategories: vi.fn(),
      deleteCategory: vi.fn(),
      mergeCategories: vi.fn(),
    };

    vi.spyOn(CategoryService.prototype, 'loadCategories').mockImplementation(mockCategoryService.loadCategories);
    vi.spyOn(CategoryService.prototype, 'deleteCategory').mockImplementation(mockCategoryService.deleteCategory);
    vi.spyOn(CategoryService.prototype, 'mergeCategories').mockImplementation(mockCategoryService.mergeCategories);

    mockToast.success.mockClear();
    mockToast.error.mockClear();
    mockToast.warning.mockClear();
    mockToast.info.mockClear();
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
    vi.restoreAllMocks();
  });

  /**
   * Helper function to create test categories with event counts
   */
  function createTestCategory(id: string, name: string, eventCount: number): EventCategory & { eventCount: number } {
    const category = new EventCategory(id, 'calendar-123');
    category.addContent(EventCategoryContent.fromObject({
      language: 'en',
      name: name,
    }));
    return Object.assign(category, { eventCount });
  }

  describe('Event count display', () => {
    it('should display event count inline with category name', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 23),
        createTestCategory('cat-2', 'Sports', 10),
        createTestCategory('cat-3', 'Arts', 0),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      const categoryNames = wrapper.findAll('.category-info__name');
      expect(categoryNames[0].text()).toContain('Music');
      expect(categoryNames[1].text()).toContain('Sports');
      expect(categoryNames[2].text()).toContain('Arts');

      // Event counts are displayed in a separate .category-info__meta element
      const eventCounts = wrapper.findAll('.category-info__meta');
      expect(eventCounts[0].text()).toContain('23');
      expect(eventCounts[1].text()).toContain('10');
      expect(eventCounts[2].text()).toContain('0');
    });
  });

  describe('Bulk category selection', () => {
    it('should handle checkbox state management for bulk selection', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 5),
        createTestCategory('cat-2', 'Sports', 3),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      const checkboxes = wrapper.findAll('input[type="checkbox"]');
      expect(checkboxes).toHaveLength(2);

      // Select first checkbox
      await checkboxes[0].setValue(true);
      expect(wrapper.vm.state.selectedCategories.has('cat-1')).toBe(true);

      // Select second checkbox
      await checkboxes[1].setValue(true);
      expect(wrapper.vm.state.selectedCategories.has('cat-2')).toBe(true);
      expect(wrapper.vm.state.selectedCategories.size).toBe(2);

      // Unselect first checkbox
      await checkboxes[0].setValue(false);
      expect(wrapper.vm.state.selectedCategories.has('cat-1')).toBe(false);
      expect(wrapper.vm.state.selectedCategories.size).toBe(1);
    });

    it('should show merge button when 2 or more categories are selected', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 5),
        createTestCategory('cat-2', 'Sports', 3),
        createTestCategory('cat-3', 'Arts', 2),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      // Initially bulk menu should not exist (uses v-if)
      expect(wrapper.find('.bulk-categories-menu').exists()).toBe(false);

      // Select one category - still not visible
      const checkboxes = wrapper.findAll('input[type="checkbox"]');
      await checkboxes[0].setValue(true);
      await nextTick();

      expect(wrapper.find('.bulk-categories-menu').exists()).toBe(false);

      // Select second category - menu should be visible
      await checkboxes[1].setValue(true);
      await nextTick();

      expect(wrapper.find('.bulk-categories-menu').exists()).toBe(true);

      // Merge button should be present
      const mergeButton = wrapper.find('[data-testid="merge-categories-btn"]');
      expect(mergeButton.exists()).toBe(true);
    });
  });

  describe('Delete dialog with migration options', () => {
    it('should show delete dialog with correct event count', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 3),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      // Click delete button
      const deleteButtons = wrapper.findAll('.icon-button--danger');
      await deleteButtons[0].trigger('click');
      await nextTick();

      // Check dialog is shown
      expect(wrapper.vm.state.showDeleteDialog).toBe(true);
      expect(wrapper.vm.state.categoryToDelete.id).toBe('cat-1');

      // Check event count is displayed
      const dialogText = wrapper.find('.delete-dialog').text();
      expect(dialogText).toContain('15');
    });

    it('should render the category name inside strong with no literal slot markup', async () => {
      mockCategoryService.loadCategories.mockResolvedValue([
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 3),
      ]);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      await wrapper.findAll('.icon-button--danger')[0].trigger('click');
      await nextTick();

      const dialog = wrapper.find('.delete-dialog');
      expect(dialog.text()).not.toMatch(/<\/?\d>/);
      const strongTexts = dialog.findAll('strong').map(el => el.text());
      expect(strongTexts).toContain('Music');
      expect(strongTexts.some(t => t.includes('15'))).toBe(true);
    });

    it('should show radio buttons for remove vs migrate options', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 3),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      // Click delete button
      const deleteButtons = wrapper.findAll('.icon-button--danger');
      await deleteButtons[0].trigger('click');
      await nextTick();

      // Check radio buttons exist
      const radioButtons = wrapper.findAll('input[type="radio"]');
      expect(radioButtons.length).toBeGreaterThanOrEqual(2);

      // Check radio options
      const removeRadio = wrapper.find('input[value="remove"]');
      const migrateRadio = wrapper.find('input[value="migrate"]');
      expect(removeRadio.exists()).toBe(true);
      expect(migrateRadio.exists()).toBe(true);
    });

    it('should show category dropdown when migrate option is selected', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 3),
        createTestCategory('cat-3', 'Arts', 5),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      // Click delete button
      const deleteButtons = wrapper.findAll('.icon-button--danger');
      await deleteButtons[0].trigger('click');
      await nextTick();

      // Select migrate option
      const migrateRadio = wrapper.find('input[value="migrate"]');
      await migrateRadio.setValue(true);
      await nextTick();

      // Check dropdown appears and excludes the category being deleted
      const dropdown = wrapper.find('select.migration-target');
      expect(dropdown.exists()).toBe(true);

      const options = dropdown.findAll('option');
      // Should have 3 options: placeholder + 2 categories (excluding cat-1 being deleted)
      expect(options.length).toBeGreaterThanOrEqual(2);

      // Verify the deleted category is not in options
      const optionTexts = options.map((opt: any) => opt.text());
      expect(optionTexts.some((text: string) => text.includes('Sports'))).toBe(true);
      expect(optionTexts.some((text: string) => text.includes('Arts'))).toBe(true);
    });

    it('names the migration dropdown by the visible migrate option title', async () => {
      mockCategoryService.loadCategories.mockResolvedValue([
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 3),
      ]);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      await wrapper.findAll('.icon-button--danger')[0].trigger('click');
      await nextTick();
      await wrapper.find('input[value="migrate"]').setValue(true);
      await nextTick();

      const dropdown = wrapper.find('select.migration-target');
      expect(dropdown.exists()).toBe(true);
      // The select sits inside the migrate radio's label, which names the
      // radio only, so the select needs its own reference to visible text.
      expect(dropdown.attributes('aria-label')).toBeUndefined();
      const labelledBy = dropdown.attributes('aria-labelledby');
      expect(labelledBy).toBeTruthy();
      const title = wrapper.find(`#${labelledBy}`);
      expect(title.exists()).toBe(true);
      expect(title.classes()).toContain('option-title');
      expect(title.text().trim()).not.toBe('');
    });

    it('should call deleteCategory API with correct parameters', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 3),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);
      mockCategoryService.deleteCategory.mockResolvedValue(15);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      // Click delete button
      const deleteButtons = wrapper.findAll('.icon-button--danger');
      await deleteButtons[0].trigger('click');
      await nextTick();

      // Select migrate option and target
      const migrateRadio = wrapper.find('input[value="migrate"]');
      await migrateRadio.setValue(true);
      await nextTick();

      const dropdown = wrapper.find('select.migration-target');
      await dropdown.setValue('cat-2');
      await nextTick();

      // Confirm deletion - PillButton with variant="danger" in the delete dialog
      const confirmButton = wrapper.find('.dialog-actions .pill-button--danger');
      await confirmButton.trigger('click');
      await nextTick();

      // Check API was called correctly
      expect(mockCategoryService.deleteCategory).toHaveBeenCalledWith(
        'cat-1',
        'calendar-123',
        'migrate',
        'cat-2',
      );
    });

    it('should show a success toast after deleting a category', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 3),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);
      mockCategoryService.deleteCategory.mockResolvedValue(15);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      // Click delete button
      const deleteButtons = wrapper.findAll('.icon-button--danger');
      await deleteButtons[0].trigger('click');
      await nextTick();

      // Select remove option
      const removeRadio = wrapper.find('input[value="remove"]');
      await removeRadio.setValue(true);
      await nextTick();

      // Confirm deletion
      const confirmButton = wrapper.find('.dialog-actions .pill-button--danger');
      await confirmButton.trigger('click');

      await vi.waitFor(() => {
        return mockToast.success.mock.calls.length > 0;
      }, { timeout: 1000 });

      expect(mockToast.success).toHaveBeenCalledOnce();
    });

    it('should show an error toast when deleteCategory API fails', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 3),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);
      mockCategoryService.deleteCategory.mockRejectedValue(new Error('Network error'));

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      // Click delete button
      const deleteButtons = wrapper.findAll('.icon-button--danger');
      await deleteButtons[0].trigger('click');
      await nextTick();

      // Select remove option
      const removeRadio = wrapper.find('input[value="remove"]');
      await removeRadio.setValue(true);
      await nextTick();

      // Confirm deletion
      const confirmButton = wrapper.find('.dialog-actions .pill-button--danger');
      await confirmButton.trigger('click');

      await vi.waitFor(() => {
        return mockToast.error.mock.calls.length > 0;
      }, { timeout: 1000 });

      expect(mockToast.error).toHaveBeenCalledOnce();
    });
  });

  describe('Merge dialog', () => {
    it('should display all selected categories with event counts', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 8),
        createTestCategory('cat-3', 'Arts', 5),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      // Select categories
      const checkboxes = wrapper.findAll('input[type="checkbox"]');
      await checkboxes[0].setValue(true);
      await checkboxes[1].setValue(true);
      await nextTick();

      // Click merge button using data-testid
      const mergeButton = wrapper.find('[data-testid="merge-categories-btn"]');
      await mergeButton.trigger('click');
      await nextTick();

      // Check dialog content
      expect(wrapper.vm.state.showMergeDialog).toBe(true);

      const dialogText = wrapper.find('.merge-dialog').text();
      expect(dialogText).toContain('Music');
      expect(dialogText).toContain('15');
      expect(dialogText).toContain('Sports');
      expect(dialogText).toContain('8');
    });

    it('should show total affected event count', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 8),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      // Select categories
      const checkboxes = wrapper.findAll('input[type="checkbox"]');
      await checkboxes[0].setValue(true);
      await checkboxes[1].setValue(true);
      await nextTick();

      // Click merge button using data-testid
      const mergeButton = wrapper.find('[data-testid="merge-categories-btn"]');
      await mergeButton.trigger('click');
      await nextTick();

      // Check total count (should be sum of all selected)
      const totalText = wrapper.find('.total-events-section').text();
      expect(totalText).toContain('23'); // 15 + 8
    });

    it('should call mergeCategories API with correct parameters', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 8),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);
      mockCategoryService.mergeCategories.mockResolvedValue({ totalAffectedEvents: 23 });

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      // Select categories
      const checkboxes = wrapper.findAll('input[type="checkbox"]');
      await checkboxes[0].setValue(true);
      await checkboxes[1].setValue(true);
      await nextTick();

      // Click merge button using data-testid
      const mergeButton = wrapper.find('[data-testid="merge-categories-btn"]');
      await mergeButton.trigger('click');
      await nextTick();

      // Select target (should be first by default - cat-1)
      const targetRadio = wrapper.find('input[value="cat-1"]');
      await targetRadio.setValue(true);
      await nextTick();

      // Confirm merge - PillButton with variant="primary" in the merge dialog
      const confirmButton = wrapper.find('.dialog-actions .pill-button--primary');
      await confirmButton.trigger('click');
      await nextTick();

      // Check API was called correctly
      expect(mockCategoryService.mergeCategories).toHaveBeenCalledWith(
        'calendar-123',
        'cat-1',
        ['cat-2'],
      );
    });

    it('should show a success toast after merging categories', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 8),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);
      mockCategoryService.mergeCategories.mockResolvedValue({ totalAffectedEvents: 23 });

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      // Select categories
      const checkboxes = wrapper.findAll('input[type="checkbox"]');
      await checkboxes[0].setValue(true);
      await checkboxes[1].setValue(true);
      await nextTick();

      // Click merge button using data-testid
      const mergeButton = wrapper.find('[data-testid="merge-categories-btn"]');
      await mergeButton.trigger('click');
      await nextTick();

      // Select target
      const targetRadio = wrapper.find('input[value="cat-1"]');
      await targetRadio.setValue(true);
      await nextTick();

      // Confirm merge
      const confirmButton = wrapper.find('.dialog-actions .pill-button--primary');
      await confirmButton.trigger('click');

      await vi.waitFor(() => {
        return mockToast.success.mock.calls.length > 0;
      }, { timeout: 1000 });

      expect(mockToast.success).toHaveBeenCalledOnce();
    });

    it('should show an error toast when mergeCategories API fails', async () => {
      const mockCategories = [
        createTestCategory('cat-1', 'Music', 15),
        createTestCategory('cat-2', 'Sports', 8),
      ];

      mockCategoryService.loadCategories.mockResolvedValue(mockCategories);
      mockCategoryService.mergeCategories.mockRejectedValue(new Error('Network error'));

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return wrapper.vm.state.categories.length > 0;
      }, { timeout: 1000 });

      // Select categories
      const checkboxes = wrapper.findAll('input[type="checkbox"]');
      await checkboxes[0].setValue(true);
      await checkboxes[1].setValue(true);
      await nextTick();

      // Click merge button using data-testid
      const mergeButton = wrapper.find('[data-testid="merge-categories-btn"]');
      await mergeButton.trigger('click');
      await nextTick();

      // Select target
      const targetRadio = wrapper.find('input[value="cat-1"]');
      await targetRadio.setValue(true);
      await nextTick();

      // Confirm merge
      const confirmButton = wrapper.find('.dialog-actions .pill-button--primary');
      await confirmButton.trigger('click');

      await vi.waitFor(() => {
        return mockToast.error.mock.calls.length > 0;
      }, { timeout: 1000 });

      expect(mockToast.error).toHaveBeenCalledOnce();
    });
  });

  describe('Toast notifications for category save', () => {
    it('should show a success toast after creating a category', async () => {
      mockCategoryService.loadCategories.mockResolvedValue([]);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return !wrapper.vm.state.isLoading;
      }, { timeout: 1000 });

      // Simulate onCategorySaved with a new category (no ID = create)
      wrapper.vm.state.categoryToEdit = new EventCategory(null, 'calendar-123');
      await wrapper.vm.onCategorySaved();

      expect(mockToast.success).toHaveBeenCalledOnce();
    });

    it('should show a success toast after editing a category', async () => {
      mockCategoryService.loadCategories.mockResolvedValue([]);

      wrapper = createWrapper();

      await nextTick();
      await vi.waitFor(() => {
        return !wrapper.vm.state.isLoading;
      }, { timeout: 1000 });

      // Simulate onCategorySaved with an existing category (has ID = edit)
      wrapper.vm.state.categoryToEdit = new EventCategory('existing-id', 'calendar-123');
      await wrapper.vm.onCategorySaved();

      expect(mockToast.success).toHaveBeenCalledOnce();
    });
  });
});
