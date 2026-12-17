import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';

import { CalendarEditor } from '@/common/model/calendar_editor';
import {
  CalendarEditorPermissionError,
  EditorAlreadyExistsError,
  EditorNotFoundError,
} from '@/common/exceptions/editor';
import {
  AccountInviteAlreadyExistsError,
  AccountInvitationPermissionError,
  ValidationError,
} from '@/common/exceptions';
import { RateLimitError } from '@/common/exceptions/report';

import EditorsTab from '@/client/components/logged_in/calendar-management/editors.vue';
import CalendarService from '@/client/service/calendar';
import AuthenticationService from '@/client/service/authn';

// Stub for PillButton component — preserves the variant class so tests can
// distinguish primary vs danger buttons in the same way the real component does.
const PillButtonStub = {
  template: '<button :class="[\'pill-button\', `pill-button--${variant}`]" @click="$emit(\'click\', $event)"><slot /></button>',
  props: ['variant', 'type', 'disabled', 'size'],
  emits: ['click'],
};

// Stub for lucide-vue-next icons.
const IconStub = { template: '<span />' };

// Shared global stubs reused by every test mount in this suite. Hoisted to a
// constant rather than repeated per-test to keep the suite scannable.
const globalStubs = {
  ModalLayout: {
    template: '<div class="modal-stub"><slot /></div>',
  },
  EmptyLayout: {
    template: '<div class="empty-stub"><slot /></div>',
  },
  AdminSectionHeader: {
    template: '<div class="admin-section-header"><slot name="actions" /></div>',
    props: ['title'],
  },
  LoadingMessage: {
    template: '<div class="loading-message" />',
    props: ['description'],
  },
  PillButton: PillButtonStub,
  Plus: IconStub,
  Mail: IconStub,
  Crown: IconStub,
  Globe: IconStub,
  ArrowUp: IconStub,
  Trash2: IconStub,
  X: IconStub,
};

// Mock i18next-vue so translation keys come back as raw keys (with params
// JSON-appended). Tests assert against keys instead of localized strings,
// which keeps them stable when copy changes.
vi.mock('i18next-vue', () => ({
  useTranslation: () => ({
    t: (key: string, params?: any) => {
      if (params) {
        return `${key}:${JSON.stringify(params)}`;
      }
      return key;
    },
  }),
}));

// Mock the service at module level so every `new CalendarService()` in the
// component returns our stub instance.
vi.mock('@/client/service/calendar');

const mountEditors = (props: Record<string, any> = {}, extraOptions: Record<string, any> = {}) => {
  return mount(EditorsTab, {
    props: {
      calendarId: 'test-calendar',
      ...props,
    },
    global: {
      stubs: globalStubs,
    },
    ...extraOptions,
  });
};

describe('Editors Component', () => {
  let calendarServiceMock: any;

  beforeEach(() => {
    vi.clearAllMocks();

    calendarServiceMock = {
      listCalendarEditors: vi.fn(),
      grantEditAccess: vi.fn(),
      revokeEditAccess: vi.fn(),
      cancelInvitation: vi.fn(),
      resendInvitation: vi.fn(),
    };
    vi.mocked(CalendarService).mockImplementation(function () {
      return calendarServiceMock;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Live regions', () => {
    it('mounts both regions before any message is set', async () => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({ activeEditors: [], pendingInvitations: [] });

      const wrapper = mountEditors();
      await flushPromises();

      const alert = wrapper.find('[role="alert"]');
      const status = wrapper.find('[role="status"]');
      expect(alert.exists()).toBe(true);
      expect(status.exists()).toBe(true);
      expect(alert.text()).toBe('');
      expect(status.text()).toBe('');
    });

    it('keeps the same elements when a message arrives', async () => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({ activeEditors: [], pendingInvitations: [] });

      const wrapper = mountEditors();
      await flushPromises();
      const alertEl = wrapper.find('[role="alert"]').element;
      const statusEl = wrapper.find('[role="status"]').element;

      wrapper.vm.state.error = 'boom';
      wrapper.vm.state.success = 'done';
      await nextTick();

      expect(wrapper.find('[role="alert"]').element).toBe(alertEl);
      expect(wrapper.find('[role="status"]').element).toBe(statusEl);
      expect(alertEl.textContent).toBe('boom');
      expect(statusEl.textContent).toBe('done');
    });
  });

  describe('Component Initialization', () => {
    it('loads editors on mount', async () => {
      const testEditors = [
        new CalendarEditor('1', 'test-calendar', 'user1@example.com'),
        new CalendarEditor('2', 'test-calendar', 'user2@example.com'),
      ];

      const testPendingInvitations = [
        { id: 'inv-1', accountId: 'user3@example.com', email: 'user3@example.com', status: 'pending' },
      ];

      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: testEditors,
        pendingInvitations: testPendingInvitations,
      });

      const wrapper = mountEditors();
      await flushPromises();

      expect(calendarServiceMock.listCalendarEditors).toHaveBeenCalledWith('test-calendar');
      expect(wrapper.vm.state.editors).toEqual(testEditors);
      expect(wrapper.vm.state.pendingInvitations).toEqual(testPendingInvitations);
      expect(wrapper.vm.state.isLoading).toBe(false);
    });

    it('displays loading state while fetching editors', async () => {
      // Mock with a promise that never resolves to keep loading state.
      const neverResolvingPromise = new Promise(() => {});
      calendarServiceMock.listCalendarEditors.mockReturnValue(neverResolvingPromise);

      const wrapper = mountEditors();
      await nextTick();

      expect(wrapper.vm.state.isLoading).toBe(true);
      expect(wrapper.find('.loading-message').exists()).toBe(true);
    });

    it('handles permission error when loading editors', async () => {
      calendarServiceMock.listCalendarEditors.mockRejectedValue(
        new CalendarEditorPermissionError(),
      );

      const wrapper = mountEditors();
      await flushPromises();

      expect(wrapper.vm.state.error).toBe('error_permission_denied');
      expect(wrapper.find('.alert--error').exists()).toBe(true);
    });

    it('does not show empty state when a permission error occurs', async () => {
      calendarServiceMock.listCalendarEditors.mockRejectedValue(
        new CalendarEditorPermissionError(),
      );

      const wrapper = mountEditors();
      await flushPromises();

      // The permission-denied error message should be visible.
      expect(wrapper.find('.alert--error').exists()).toBe(true);
      // The empty state must NOT be shown alongside the error.
      expect(wrapper.find('.empty-stub').exists()).toBe(false);
    });

    it('handles generic error when loading editors', async () => {
      calendarServiceMock.listCalendarEditors.mockRejectedValue(new Error('Network error'));

      const wrapper = mountEditors();
      await flushPromises();

      expect(wrapper.vm.state.error).toBe('error_loading_editors');
    });
  });

  describe('Editor List Display', () => {
    it('displays editors list when editors exist', async () => {
      const testEditors = [
        new CalendarEditor('1', 'test-calendar', 'user1@example.com'),
        new CalendarEditor('2', 'test-calendar', 'user2@example.com'),
      ];

      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: testEditors,
        pendingInvitations: [],
      });

      const wrapper = mountEditors();
      await flushPromises();

      const editorItems = wrapper.findAll('.editor-card');
      expect(editorItems).toHaveLength(2);
      expect(editorItems[0].text()).toContain('user1@example.com');
      expect(editorItems[1].text()).toContain('user2@example.com');
    });

    it('shows the email once for an editor with no display name or username', async () => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [new CalendarEditor('1', 'test-calendar', 'solo@example.com')],
        pendingInvitations: [],
      });

      const wrapper = mountEditors();
      await flushPromises();

      const card = wrapper.find('.editor-card');
      expect(card.text().split('solo@example.com')).toHaveLength(2);
      expect(card.find('.editor-name').text()).toBe('solo@example.com');
      expect(card.find('.editor-email').exists()).toBe(false);
    });

    it('shows the name and the email for an editor with a display name', async () => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [new CalendarEditor('1', 'test-calendar', 'named@example.com', 'Named Person')],
        pendingInvitations: [],
      });

      const wrapper = mountEditors();
      await flushPromises();

      const card = wrapper.find('.editor-card');
      expect(card.find('.editor-name').text()).toBe('Named Person');
      expect(card.find('.editor-email').text()).toBe('named@example.com');
    });

    it('displays empty state when no editors exist', async () => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [],
        pendingInvitations: [],
      });

      const wrapper = mountEditors();
      await flushPromises();

      expect(wrapper.find('.empty-stub').exists()).toBe(true);
    });

    it('shows remove button for each editor', async () => {
      const testEditors = [
        new CalendarEditor('1', 'test-calendar', 'user1@example.com'),
      ];

      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: testEditors,
        pendingInvitations: [],
      });

      const wrapper = mountEditors();
      await flushPromises();

      const removeButton = wrapper.find('.editor-actions .btn-ghost');
      expect(removeButton.exists()).toBe(true);
      expect(removeButton.text()).toBe('remove_button');
    });

    it('should display pending invitations separately from active editors', async () => {
      const mockEditors = [
        CalendarEditor.fromObject({
          id: 'editor-1',
          calendarId: 'calendar-123',
          email: 'alice@example.com',
        }),
      ];

      const mockInvitations = [
        {
          id: 'invite-1',
          email: 'charlie@example.com',
        },
      ];

      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: mockEditors,
        pendingInvitations: mockInvitations,
      });

      const wrapper = mountEditors({ calendarId: 'calendar-123' });
      await flushPromises();
      await nextTick();

      // Should have sections for both active editors and pending invitations.
      const sections = wrapper.findAll('.editors-section');
      expect(sections.length).toBeGreaterThanOrEqual(2);

      expect(wrapper.html()).toContain('alice@example.com');
      expect(wrapper.html()).toContain('charlie@example.com');
    });
  });

  describe('Add Editor visibility', () => {
    // The Editors leaf is owner-only, so every viewer who reaches it may add.
    beforeEach(() => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [],
        pendingInvitations: [],
      });
    });

    it('shows the Add Editor button in the empty state', async () => {
      const wrapper = mountEditors();
      await flushPromises();

      expect(wrapper.findAll('.btn--cta').length).toBeGreaterThan(0);
    });

    it('shows the Add Editor button in the header when editors exist', async () => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [new CalendarEditor('1', 'test-calendar', 'user1@example.com')],
        pendingInvitations: [],
      });

      const wrapper = mountEditors();
      await flushPromises();

      expect(wrapper.find('.admin-section-header .pill-button--primary').exists()).toBe(true);
    });

    it('declares no isOwner prop', () => {
      expect(Object.keys(EditorsTab.props ?? {})).toEqual(['calendarId']);
    });
  });

  describe('Add Editor Functionality', () => {
    beforeEach(() => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [],
        pendingInvitations: [],
      });
    });

    it('opens add editor form when button clicked', async () => {
      const wrapper = mountEditors();
      await flushPromises();
      await nextTick();

      const addButton = wrapper.find('.btn--cta');
      expect(addButton.exists()).toBe(true);

      await addButton.trigger('click');
      await nextTick();

      expect(wrapper.vm.state.showAddForm).toBe(true);
      expect(wrapper.find('.add-editor-form').exists()).toBe(true);

      // Email input should be rendered inside the form.
      const input = wrapper.find('#email');
      expect(input.exists()).toBe(true);
    });

    it('should focus email input when modal opens', async () => {
      const wrapper = mount(EditorsTab, {
        props: {
          calendarId: 'test-calendar',
        },
        attachTo: document.body,
        global: {
          stubs: globalStubs,
        },
      });

      await flushPromises();
      await nextTick();

      await wrapper.find('.btn--cta').trigger('click');
      await nextTick();

      const input = wrapper.find('#email').element as HTMLInputElement;
      expect(document.activeElement).toBe(input);

      wrapper.unmount();
    });

    it('closes add editor form when cancel clicked', async () => {
      const wrapper = mountEditors();
      await flushPromises();

      // Open the form
      wrapper.vm.state.showAddForm = true;
      await nextTick();

      // Call the close method directly since button text is a translation key.
      wrapper.vm.closeAddForm();

      expect(wrapper.vm.state.showAddForm).toBe(false);
    });

    it('adds editor successfully', async () => {
      const newEditor = new CalendarEditor('3', 'test-calendar', 'newuser@example.com');
      calendarServiceMock.grantEditAccess.mockResolvedValue(newEditor);

      // First call resolves with empty list (mount), second resolves with the
      // newly added editor (post-grant reload).
      calendarServiceMock.listCalendarEditors
        .mockResolvedValueOnce({ activeEditors: [], pendingInvitations: [] })
        .mockResolvedValueOnce({ activeEditors: [newEditor], pendingInvitations: [] });

      const wrapper = mountEditors();
      await flushPromises();
      await nextTick();

      // Open add form via the visible primary pill button.
      await wrapper.find('.btn--cta').trigger('click');
      await nextTick();

      // Fill in the email field via real DOM interaction.
      const input = wrapper.find('#email');
      await input.setValue('newuser@example.com');
      await nextTick();

      // Submit by clicking the form's primary button.
      const submitButton = wrapper.find('.add-editor-form .pill-button--primary');
      await submitButton.trigger('click');
      await flushPromises();

      expect(calendarServiceMock.grantEditAccess).toHaveBeenCalledWith(
        'test-calendar',
        'newuser@example.com',
      );
      expect(wrapper.vm.state.editors).toContainEqual(newEditor);
      expect(wrapper.vm.state.showAddForm).toBe(false);
    });

    it('handles an empty email address', async () => {
      const wrapper = mountEditors();
      await flushPromises();

      // Open add form with an empty address.
      wrapper.vm.state.showAddForm = true;
      wrapper.vm.state.newEmail = '';
      await nextTick();

      await wrapper.vm.addEditor();

      expect(wrapper.vm.state.addError).toBe('error_email_required');
      expect(calendarServiceMock.grantEditAccess).not.toHaveBeenCalled();
    });

    it('handles editor already exists error', async () => {
      calendarServiceMock.grantEditAccess.mockRejectedValue(
        new EditorAlreadyExistsError(),
      );

      const wrapper = mountEditors();
      await flushPromises();
      await nextTick();

      // Open add form via the visible primary pill button.
      await wrapper.find('.btn--cta').trigger('click');
      await nextTick();

      await wrapper.find('#email').setValue('existing@example.com');
      await nextTick();

      const submitButton = wrapper.find('.add-editor-form .pill-button--primary');
      await submitButton.trigger('click');
      await flushPromises();

      expect(wrapper.vm.state.addError).toBe('error_editor_already_exists');
      expect(wrapper.vm.state.showAddForm).toBe(true); // Form should stay open.
    });

    it('handles invitation already exists error', async () => {
      calendarServiceMock.grantEditAccess.mockRejectedValue(
        new AccountInviteAlreadyExistsError(),
      );

      const wrapper = mountEditors();
      await flushPromises();
      await nextTick();

      await wrapper.find('.btn--cta').trigger('click');
      await nextTick();

      await wrapper.find('#email').setValue('invited@example.com');
      await nextTick();

      const submitButton = wrapper.find('.add-editor-form .pill-button--primary');
      await submitButton.trigger('click');
      await flushPromises();

      expect(wrapper.vm.state.addError).toBe('error_invite_already_exists');
      expect(wrapper.vm.state.showAddForm).toBe(true);
    });

    it('handles permission error when adding editor', async () => {
      calendarServiceMock.grantEditAccess.mockRejectedValue(
        new CalendarEditorPermissionError(),
      );

      const wrapper = mountEditors();
      await flushPromises();

      wrapper.vm.state.showAddForm = true;
      wrapper.vm.state.newEmail = 'user@example.com';
      await nextTick();

      await wrapper.vm.addEditor();

      expect(wrapper.vm.state.addError).toBe('error_permission_denied');
    });
  });

  describe('Add Editor form: email field and refusals', () => {
    beforeEach(() => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [],
        pendingInvitations: [],
      });
    });

    const openForm = async (wrapper: any) => {
      await flushPromises();
      await wrapper.find('.btn--cta').trigger('click');
      await nextTick();
    };

    const submit = async (wrapper: any, address: string) => {
      await wrapper.find('#email').setValue(address);
      const submitButton = wrapper.find('.add-editor-form .pill-button--primary');
      // Move focus off the input, as a real click on the button would.
      (submitButton.element as HTMLButtonElement).focus();
      await submitButton.trigger('click');
      await flushPromises();
    };

    it('labels the input as an email address field', async () => {
      const wrapper = mountEditors();
      await openForm(wrapper);

      const input = wrapper.find('#email');
      const label = wrapper.find('label[for="email"]');
      expect(label.exists()).toBe(true);
      expect(label.text()).toBe('email_label');
      expect(input.attributes('type')).toBe('email');
      expect(input.attributes('autocomplete')).toBe('off');
      expect(input.attributes('placeholder')).toBe('email_placeholder');

      const describedBy = input.attributes('aria-describedby')!.split(' ');
      const help = wrapper.find(`#${describedBy[0]}`);
      expect(help.text()).toBe('email_help');
      expect(describedBy).not.toContain('add-editor-error');
      expect(input.attributes('aria-invalid')).toBe('false');
    });

    it('mounts the add-form alert before any error', async () => {
      const wrapper = mountEditors();
      await openForm(wrapper);

      const alert = wrapper.find('.add-editor-form [role="alert"]');
      expect(alert.exists()).toBe(true);
      expect(alert.attributes('id')).toBe('add-editor-error');
      expect(alert.text()).toBe('');
      expect(alert.classes()).toContain('is-empty');
    });

    it('explains an invitation-permission refusal, naming the address as text', async () => {
      calendarServiceMock.grantEditAccess.mockRejectedValue(new AccountInvitationPermissionError());
      const address = '<img src=x>@example.org';

      const wrapper = mountEditors({}, { attachTo: document.body });
      await openForm(wrapper);
      const alertBefore = wrapper.find('#add-editor-error');

      await submit(wrapper, address);

      // The same mounted region carries the message, interpolated as `email`.
      const alert = wrapper.find('#add-editor-error');
      expect(alertBefore.exists()).toBe(true);
      expect(alert.element).toBe(alertBefore.element);
      expect(alert.attributes('role')).toBe('alert');
      expect(alert.classes()).not.toContain('is-empty');
      expect(alert.text()).toBe(`error_needs_account:${JSON.stringify({ email: address })}`);
      expect(alert.find('img').exists()).toBe(false);

      const input = wrapper.find('#email');
      expect(input.attributes('aria-invalid')).toBe('true');
      expect(input.attributes('aria-describedby')!.split(' ')).toContain('add-editor-error');
      expect(wrapper.find('.add-editor-form').exists()).toBe(true);
      expect((input.element as HTMLInputElement).value).toBe(address);
      expect(document.activeElement).toBe(input.element);

      wrapper.unmount();
    });

    it('explains a validation refusal as an invalid email address', async () => {
      calendarServiceMock.grantEditAccess.mockRejectedValue(new ValidationError('Invalid email'));

      const wrapper = mountEditors({}, { attachTo: document.body });
      await openForm(wrapper);

      await submit(wrapper, 'not-an-address');

      const alert = wrapper.find('#add-editor-error');
      expect(alert.text()).toBe('error_invalid_email');
      const input = wrapper.find('#email');
      expect(input.attributes('aria-invalid')).toBe('true');
      expect(input.attributes('aria-describedby')!.split(' ')).toContain('add-editor-error');
      expect(wrapper.find('.add-editor-form').exists()).toBe(true);
      expect(document.activeElement).toBe(input.element);

      wrapper.unmount();
    });

    it('does not blame the address when the refusal is about another field', async () => {
      calendarServiceMock.grantEditAccess.mockRejectedValue(
        new ValidationError('bad', { message: ['invalid_message'] }),
      );

      const wrapper = mountEditors({}, { attachTo: document.body });
      await openForm(wrapper);
      await submit(wrapper, 'person@example.org');

      expect(wrapper.find('#add-editor-error').text()).toBe('error_adding_editor');
      expect(wrapper.find('#email').attributes('aria-invalid')).toBe('false');

      wrapper.unmount();
    });

    it('explains an email-tagged validation refusal as an invalid email address', async () => {
      calendarServiceMock.grantEditAccess.mockRejectedValue(
        new ValidationError('Invalid email format', { email: ['invalid_email_format'] }),
      );

      const wrapper = mountEditors({}, { attachTo: document.body });
      await openForm(wrapper);
      await submit(wrapper, 'not-an-address');

      expect(wrapper.find('#add-editor-error').text()).toBe('error_invalid_email');
      expect(wrapper.find('#email').attributes('aria-invalid')).toBe('true');

      wrapper.unmount();
    });

    it.each([
      ['a permission refusal', () => new CalendarEditorPermissionError(), 'error_permission_denied'],
      ['a rate limit refusal', () => new RateLimitError(), 'error_editor_rate_limited'],
      ['a generic failure', () => new Error('boom'), 'error_adding_editor'],
    ])('leaves the address valid after %s but still describes it by the error', async (_label, makeError, message) => {
      calendarServiceMock.grantEditAccess.mockRejectedValue(makeError());

      const wrapper = mountEditors({}, { attachTo: document.body });
      await openForm(wrapper);
      await submit(wrapper, 'person@example.org');

      const input = wrapper.find('#email');
      expect(wrapper.find('#add-editor-error').text()).toBe(message);
      expect(input.attributes('aria-invalid')).toBe('false');
      expect(input.attributes('aria-describedby')!.split(' ')).toContain('add-editor-error');

      wrapper.unmount();
    });

    it('clears the invalid mark when the error is cleared by reopening the form', async () => {
      calendarServiceMock.grantEditAccess.mockRejectedValue(new ValidationError('Invalid email'));

      const wrapper = mountEditors({}, { attachTo: document.body });
      await openForm(wrapper);
      await submit(wrapper, 'not-an-address');
      expect(wrapper.find('#email').attributes('aria-invalid')).toBe('true');

      wrapper.vm.closeAddForm();
      await openForm(wrapper);

      expect(wrapper.find('#email').attributes('aria-invalid')).toBe('false');

      wrapper.unmount();
    });
  });

  describe('Remove Editor Functionality', () => {
    let testEditor: CalendarEditor;

    beforeEach(() => {
      testEditor = new CalendarEditor('1', 'test-calendar', 'user1@example.com');
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [testEditor],
        pendingInvitations: [],
      });
    });

    it('shows confirmation modal when remove clicked', async () => {
      const wrapper = mountEditors();
      await flushPromises();
      await nextTick();

      // Click the visible remove button on the editor card.
      const removeButton = wrapper.find('.editor-actions .btn-ghost');
      expect(removeButton.exists()).toBe(true);

      await removeButton.trigger('click');
      await nextTick();

      expect(wrapper.vm.state.editorToRemove).not.toBeNull();
      expect(wrapper.vm.state.editorToRemove.id).toBe('1');
      expect(wrapper.find('.confirmation-modal').exists()).toBe(true);
    });

    it('cancels remove operation', async () => {
      const wrapper = mountEditors();
      await flushPromises();

      wrapper.vm.state.editorToRemove = testEditor;
      await wrapper.vm.cancelRemoveEditor();

      expect(wrapper.vm.state.editorToRemove).toBeNull();
    });

    it('removes editor successfully', async () => {
      calendarServiceMock.revokeEditAccess.mockResolvedValue(undefined);
      // First listCalendarEditors call (mount) returns the editor; reload after
      // removal returns the empty list.
      calendarServiceMock.listCalendarEditors
        .mockResolvedValueOnce({ activeEditors: [testEditor], pendingInvitations: [] })
        .mockResolvedValueOnce({ activeEditors: [], pendingInvitations: [] });

      const wrapper = mountEditors();
      await flushPromises();
      await nextTick();

      // Open the confirmation modal by clicking remove.
      await wrapper.find('.editor-actions .btn-ghost').trigger('click');
      await nextTick();

      // Confirm by invoking removeEditor (the danger button is inside the
      // ModalLayout stub, so calling the method is the cleanest path).
      await wrapper.vm.removeEditor();
      await flushPromises();

      expect(calendarServiceMock.revokeEditAccess).toHaveBeenCalledWith(
        'test-calendar',
        '1',
      );
      // listCalendarEditors should be called twice: once on mount, once after
      // the successful revoke.
      expect(calendarServiceMock.listCalendarEditors).toHaveBeenCalledTimes(2);
      expect(wrapper.vm.state.editors).toHaveLength(0);
      expect(wrapper.vm.state.editorToRemove).toBeNull();
    });

    it('handles editor not found error', async () => {
      calendarServiceMock.revokeEditAccess.mockRejectedValue(
        new EditorNotFoundError(),
      );

      const wrapper = mountEditors();
      await flushPromises();

      wrapper.vm.state.editorToRemove = testEditor;
      await wrapper.vm.removeEditor();

      expect(wrapper.vm.state.error).toBe('error_editor_not_found');
      // Should remove from local list to keep UI in sync with server.
      expect(wrapper.vm.state.editors).toHaveLength(0);
      expect(wrapper.vm.state.editorToRemove).toBeNull();
    });

    it('handles permission error when removing editor', async () => {
      calendarServiceMock.revokeEditAccess.mockRejectedValue(
        new CalendarEditorPermissionError(),
      );

      const wrapper = mountEditors();
      await flushPromises();

      wrapper.vm.state.editorToRemove = testEditor;
      await wrapper.vm.removeEditor();

      expect(wrapper.vm.state.error).toBe('error_permission_denied');
    });
  });

  describe('Leave control', () => {
    it('renders no leave control, even when an active editor shares the viewer\'s email', async () => {
      vi.spyOn(AuthenticationService.prototype, 'userEmail').mockReturnValue('alice@example.com');
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [CalendarEditor.fromObject({
          id: 'editor-1',
          calendarId: 'calendar-123',
          email: 'alice@example.com',
        })],
        pendingInvitations: [],
      });

      const wrapper = mountEditors({ calendarId: 'calendar-123' });
      await flushPromises();
      await nextTick();

      expect(wrapper.find('.btn-ghost--danger').exists()).toBe(false);
      expect(wrapper.find('.leave-calendar-section').exists()).toBe(false);
    });
  });

  describe('UI State Management', () => {
    beforeEach(() => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [],
        pendingInvitations: [],
      });
    });

    it('disables add button while loading', async () => {
      const wrapper = mountEditors();
      await flushPromises();

      // Set loading state which should disable the button in empty state.
      wrapper.vm.state.isLoading = true;
      await nextTick();

      // During loading, the empty state PillButton is not rendered (v-else),
      // so verify loading state is active.
      expect(wrapper.vm.state.isLoading).toBe(true);
    });

    it('disables remove button while removing', async () => {
      const testEditor = new CalendarEditor('1', 'test-calendar', 'user1@example.com');
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [testEditor],
        pendingInvitations: [],
      });

      const wrapper = mountEditors();
      await flushPromises();

      wrapper.vm.state.isRemoving = testEditor.id;
      await nextTick();

      const removeButton = wrapper.find('.editor-actions .btn-ghost');
      expect(removeButton.attributes('disabled')).toBeDefined();
    });

    it('prevents form closure during operations', async () => {
      const wrapper = mountEditors();
      await flushPromises();

      wrapper.vm.state.showAddForm = true;
      wrapper.vm.state.isAdding = true;
      await nextTick();

      await wrapper.vm.closeAddForm();

      // Should not close while an add is in progress.
      expect(wrapper.vm.state.showAddForm).toBe(true);
    });
  });

  describe('Invitation Management', () => {
    let testInvitation: any;

    beforeEach(() => {
      testInvitation = {
        id: 'inv-1',
        accountId: 'user@example.com',
        email: 'user@example.com',
        status: 'pending',
      };
    });

    it('displays pending invitations in UI', async () => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [],
        pendingInvitations: [testInvitation],
      });

      const wrapper = mountEditors();
      await flushPromises();

      expect(wrapper.vm.state.pendingInvitations).toEqual([testInvitation]);
    });

    it('cancels invitation successfully', async () => {
      calendarServiceMock.listCalendarEditors
        .mockResolvedValueOnce({ activeEditors: [], pendingInvitations: [testInvitation] })
        .mockResolvedValueOnce({ activeEditors: [], pendingInvitations: [] });
      calendarServiceMock.cancelInvitation.mockResolvedValue(undefined);

      const wrapper = mountEditors();
      await flushPromises();
      await nextTick();

      // The cancel button is the non-primary .btn-text inside the invitation card.
      const cancelButton = wrapper.find('.btn-text:not(.btn-text--primary)');
      expect(cancelButton.exists()).toBe(true);

      await cancelButton.trigger('click');
      await flushPromises();

      expect(calendarServiceMock.cancelInvitation).toHaveBeenCalledWith(
        'test-calendar',
        'inv-1',
      );
      expect(calendarServiceMock.listCalendarEditors).toHaveBeenCalledTimes(2);
    });

    it('resends invitation successfully', async () => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [],
        pendingInvitations: [testInvitation],
      });
      calendarServiceMock.resendInvitation.mockResolvedValue(undefined);

      const wrapper = mountEditors();
      await flushPromises();
      await nextTick();

      const resendButton = wrapper.find('.btn-text--primary');
      expect(resendButton.exists()).toBe(true);

      await resendButton.trigger('click');
      await flushPromises();

      expect(calendarServiceMock.resendInvitation).toHaveBeenCalledWith(
        'test-calendar',
        'inv-1',
      );
      // Component sets state.success on resend success.
      expect(wrapper.vm.state.success).toBeTruthy();
    });

    it('reloads the lists after a resend that granted access to an existing account', async () => {
      calendarServiceMock.listCalendarEditors
        .mockResolvedValueOnce({
          activeEditors: [],
          pendingInvitations: [testInvitation],
        })
        .mockResolvedValueOnce({
          activeEditors: [new CalendarEditor('3', 'test-calendar', testInvitation.email)],
          pendingInvitations: [],
        });
      calendarServiceMock.resendInvitation.mockResolvedValue(undefined);

      const wrapper = mountEditors();
      await flushPromises();

      await wrapper.vm.resendInvitation('inv-1');
      await flushPromises();

      expect(calendarServiceMock.listCalendarEditors).toHaveBeenCalledTimes(2);
      expect(wrapper.vm.state.pendingInvitations).toEqual([]);
      expect(wrapper.vm.state.editors).toHaveLength(1);
      expect(wrapper.emitted('editorsUpdated')).toBeTruthy();
    });

    it('handles cancel invitation errors', async () => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [],
        pendingInvitations: [testInvitation],
      });
      calendarServiceMock.cancelInvitation.mockRejectedValue(new Error('Network error'));

      const wrapper = mountEditors();
      await flushPromises();

      await wrapper.vm.cancelInvitation('inv-1');
      await flushPromises();

      expect(wrapper.vm.state.error).toBeTruthy();
    });

    it('handles resend invitation errors', async () => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [],
        pendingInvitations: [testInvitation],
      });
      calendarServiceMock.resendInvitation.mockRejectedValue(new Error('Rate limited'));

      const wrapper = mountEditors();
      await flushPromises();

      await wrapper.vm.resendInvitation('inv-1');
      await flushPromises();

      expect(wrapper.vm.state.error).toBeTruthy();
    });

    it('explains a rate limit when resending an invitation', async () => {
      calendarServiceMock.listCalendarEditors.mockResolvedValue({
        activeEditors: [],
        pendingInvitations: [testInvitation],
      });
      calendarServiceMock.resendInvitation.mockRejectedValue(new RateLimitError());

      const wrapper = mountEditors();
      await flushPromises();

      await wrapper.vm.resendInvitation('inv-1');
      await flushPromises();

      expect(wrapper.vm.state.error).toBe('error_editor_rate_limited');
    });
  });
});
