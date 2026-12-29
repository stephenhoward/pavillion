import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMemoryHistory, createRouter, Router, RouteRecordRaw } from 'vue-router';
import { flushPromises } from '@vue/test-utils';
import i18next from 'i18next';

import enCalendars from '@/client/locales/en/calendars.json';
import esCalendars from '@/client/locales/es/calendars.json';
import frCalendars from '@/client/locales/fr/calendars.json';

import { ImportSource } from '@/common/model/import_source';
import { mountComponent } from '@/client/test/lib/vue';
import ImportSourcesSection from '@/client/components/logged_in/calendar-management/import-sources/ImportSourcesSection.vue';
import ImportSourceList from '@/client/components/logged_in/calendar-management/import-sources/ImportSourceList.vue';
import VerifyOwnershipWizard from '@/client/components/logged_in/calendar-management/import-sources/VerifyOwnershipWizard.vue';
import AddImportSourceForm from '@/client/components/logged_in/calendar-management/import-sources/AddImportSourceForm.vue';
import ImportSourceService from '@/client/service/import_source';
import { ImportSourceCapExceededError, ImportSourceFileBadFormatError, ImportSourceFetchError } from '@/common/exceptions/import';
import { UnknownError, ValidationError } from '@/common/exceptions/base';
import { useToast, resetToastState, type Toast } from '@/client/composables/useToast';

const routes: RouteRecordRaw[] = [
  { path: '/test', component: {}, name: 'test' },
];

const CALENDAR_ID = 'cal-1';

const buildSource = (id: string, url: string | null, overrides: Partial<ImportSource> = {}): ImportSource => {
  const source = new ImportSource(id, CALENDAR_ID, url);
  Object.assign(source, overrides);
  return source;
};

const mountSection = () => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes,
  });

  const wrapper = mountComponent(ImportSourcesSection, router, {
    props: {
      calendarId: CALENDAR_ID,
    },
  });

  return { wrapper, router };
};

describe('ImportSourcesSection', () => {
  let listSourcesMock: ReturnType<typeof vi.fn>;
  let createSourceMock: ReturnType<typeof vi.fn>;
  let createSourceFromFileMock: ReturnType<typeof vi.fn>;
  let deleteSourceMock: ReturnType<typeof vi.fn>;
  let syncSourceMock: ReturnType<typeof vi.fn>;
  let getSourceMock: ReturnType<typeof vi.fn>;
  let issueChallengeMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    listSourcesMock = vi.fn();
    createSourceMock = vi.fn();
    createSourceFromFileMock = vi.fn();
    deleteSourceMock = vi.fn();
    syncSourceMock = vi.fn();
    getSourceMock = vi.fn();
    issueChallengeMock = vi.fn().mockResolvedValue('test-challenge-token');

    vi.spyOn(ImportSourceService.prototype, 'listSources').mockImplementation(listSourcesMock);
    vi.spyOn(ImportSourceService.prototype, 'createSource').mockImplementation(createSourceMock);
    vi.spyOn(ImportSourceService.prototype, 'createSourceFromFile').mockImplementation(createSourceFromFileMock);
    vi.spyOn(ImportSourceService.prototype, 'deleteSource').mockImplementation(deleteSourceMock);
    vi.spyOn(ImportSourceService.prototype, 'syncSource').mockImplementation(syncSourceMock);
    vi.spyOn(ImportSourceService.prototype, 'getSource').mockImplementation(getSourceMock);
    vi.spyOn(ImportSourceService.prototype, 'issueChallenge').mockImplementation(issueChallengeMock);

    // Toast state is module-scoped shared reactive state — reset per test so
    // assertions don't pick up toasts accumulated by earlier tests.
    resetToastState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('initial load', () => {
    it('renders empty state when list is empty', async () => {
      listSourcesMock.mockResolvedValue([]);

      const { wrapper } = mountSection();
      await flushPromises();

      expect(listSourcesMock).toHaveBeenCalledWith(CALENDAR_ID);
      expect(wrapper.find('.empty-state').exists()).toBe(true);
      expect(wrapper.findAll('.import-source-row')).toHaveLength(0);
    });

    it('renders list of 2 sources', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      const s2 = buildSource('id-2', 'https://example.com/b.ics');
      listSourcesMock.mockResolvedValue([s1, s2]);

      const { wrapper } = mountSection();
      await flushPromises();

      const rows = wrapper.findAll('.import-source-row');
      expect(rows).toHaveLength(2);
      expect(rows[0].text()).toContain('https://example.com/a.ics');
      expect(rows[1].text()).toContain('https://example.com/b.ics');
      expect(wrapper.find('.empty-state').exists()).toBe(false);
    });

    it('shows error when loading fails', async () => {
      listSourcesMock.mockRejectedValue(new Error('boom'));

      const { wrapper } = mountSection();
      await flushPromises();

      expect(wrapper.find('.alert--error').exists()).toBe(true);
    });
  });

  describe('add form', () => {
    it('POSTs URL and prepends new source on success', async () => {
      listSourcesMock.mockResolvedValue([]);
      const created = buildSource('new-id', 'https://new.example.com/cal.ics');
      createSourceMock.mockResolvedValue(created);

      const { wrapper } = mountSection();
      await flushPromises();

      // Trigger empty-state add button
      const addBtn = wrapper.find('.empty-state .btn--cta');
      expect(addBtn.exists()).toBe(true);
      await addBtn.trigger('click');
      await flushPromises();

      // Form appears
      const form = wrapper.find('form.add-import-source-form');
      expect(form.exists()).toBe(true);

      // Fill URL and submit
      const input = form.find('input[type="url"]');
      await input.setValue('https://new.example.com/cal.ics');
      await form.trigger('submit.prevent');
      await flushPromises();

      // The form emits a discriminated union { type: 'url', url }; the parent
      // unwraps the URL variant into a bare-URL createSource call, unchanged
      // from the pre-tabs contract.
      expect(createSourceMock).toHaveBeenCalledWith(CALENDAR_ID, 'https://new.example.com/cal.ics');
      expect((wrapper.vm as any).state.sources).toHaveLength(1);
      expect((wrapper.vm as any).state.sources[0].id).toBe('new-id');
      // Form is closed after success
      expect((wrapper.vm as any).state.showAddForm).toBe(false);
    });

    it('shows validation error when URL is whitespace-only', async () => {
      listSourcesMock.mockResolvedValue([]);

      const { wrapper } = mountSection();
      await flushPromises();

      await wrapper.find('.empty-state .btn--cta').trigger('click');
      await flushPromises();

      // Whitespace-only value — disabled submit button still won't fire, but
      // the form-level submit handler runs when we trigger submit on the form
      // element, which is how Enter-key submits work in the browser.
      const form = wrapper.find('form.add-import-source-form');
      await form.find('input[type="url"]').setValue('   ');
      await form.trigger('submit.prevent');
      await flushPromises();

      expect(createSourceMock).not.toHaveBeenCalled();
      expect(form.find('.form-group__error').exists()).toBe(true);
    });

    it('shows error when create fails', async () => {
      listSourcesMock.mockResolvedValue([]);
      createSourceMock.mockRejectedValue(new Error('backend rejected'));

      const { wrapper } = mountSection();
      await flushPromises();

      await wrapper.find('.empty-state .btn--cta').trigger('click');
      await flushPromises();

      const form = wrapper.find('form.add-import-source-form');
      await form.find('input[type="url"]').setValue('https://fail.example.com/x.ics');
      await form.trigger('submit.prevent');
      await flushPromises();

      expect(createSourceMock).toHaveBeenCalled();
      expect(form.find('.alert--error').exists()).toBe(true);
    });
    it.each([
      ['the source cap', new ImportSourceCapExceededError(), 'IMPORT_SOURCE_CAP_EXCEEDED', /maximum number of import sources/],
      ['a fetch failure', new ImportSourceFetchError(), 'IMPORT_FETCH_ERROR', /fetch|reach|retriev/i],
      ['an invalid URL', new ValidationError('bad url'), 'bad url', /valid calendar URL/],
      ['a server error', new UnknownError(), 'Unknown error occurred', /server couldn't add this feed/],
    ])('shows a translated message, not the raw code, when adding a URL fails with %s', async (_label, error, rawMessage, expected) => {
      listSourcesMock.mockResolvedValue([]);
      createSourceMock.mockRejectedValue(error);

      const { wrapper } = mountSection();
      await flushPromises();

      await wrapper.find('.empty-state .btn--cta').trigger('click');
      await flushPromises();

      const form = wrapper.find('form.add-import-source-form');
      await form.find('input[type="url"]').setValue('https://fail.example.com/x.ics');
      await form.trigger('submit.prevent');
      await flushPromises();

      const alert = wrapper.find('.add-import-source-form [role="alert"]');
      expect(alert.exists()).toBe(true);
      expect(alert.text()).not.toContain(rawMessage);
      expect(alert.text()).toMatch(expected);
    });
  });

  describe('file upload flow', () => {
    const buildFileRun = (overrides: Record<string, unknown> = {}) => ({
      id: 'run-file-1',
      importSourceId: 'file-id',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      outcome: 'success',
      eventsCreated: 3,
      eventsUpdated: 1,
      eventsSkippedLocallyEdited: 0,
      eventsDisappeared: 0,
      eventsSkippedSyncManaged: 0,
      eventsPreservedLocalEdits: 0,
      eventsDispatchIncomplete: 0,
      imagesImported: 0,
      errorMessage: null,
      ...overrides,
    });

    /** Uploads a file whose run carries `overrides`; returns the success toast text. */
    const uploadAndReadToast = async (overrides: Record<string, unknown>): Promise<string> => {
      listSourcesMock.mockResolvedValue([]);
      const fileSource = buildSource('file-id', null, {
        sourceType: 'file',
        originalFilename: 'events.ics',
        verificationState: 'verified',
      });
      createSourceFromFileMock.mockResolvedValue({ source: fileSource, run: buildFileRun(overrides) });

      const { wrapper } = mountSection();
      await flushPromises();
      await wrapper.find('.empty-state .btn--cta').trigger('click');
      await flushPromises();

      const file = new File(['x'], 'events.ics', { type: 'text/calendar' });
      wrapper.findComponent(AddImportSourceForm).vm.$emit('submit', { type: 'file', file });
      await flushPromises();

      const { toasts } = useToast();
      return toasts.value.filter((t: Toast) => t.type === 'success')[0]?.message ?? '';
    };

    it.each([
      [1, '1 event may not have finished processing. If it is missing for your followers, contact your instance administrator.'],
      [3, '3 events may not have finished processing. If they are missing for your followers, contact your instance administrator.'],
    ])('appends the dispatch-incomplete clause to the file-import toast at a count of %i', async (count, clause) => {
      const message = await uploadAndReadToast({ eventsDispatchIncomplete: count });
      expect(message).toBe(`Import complete: 3 added, 1 updated. ${clause}`);
    });

    it('omits the dispatch-incomplete clause from the file-import toast when the count is zero', async () => {
      const message = await uploadAndReadToast({ eventsDispatchIncomplete: 0 });
      expect(message).toBe('Import complete: 3 added, 1 updated.');
    });

    it.each([
      [1, '1 image was added or refreshed.'],
      [3, '3 images were added or refreshed.'],
    ])('puts the images clause first in the file-import toast at a count of %i', async (count, clause) => {
      const message = await uploadAndReadToast({ imagesImported: count, eventsDispatchIncomplete: 1 });
      expect(message).toBe(`Import complete: 3 added, 1 updated. ${clause} 1 event may not have finished processing. If it is missing for your followers, contact your instance administrator.`);
    });

    it('omits the images clause from the file-import toast when the count is zero', async () => {
      const message = await uploadAndReadToast({ imagesImported: 0 });
      expect(message).toBe('Import complete: 3 added, 1 updated.');
    });

    it('dispatches a file submit to createSourceFromFile, prepends, and shows a summary toast — no wizard', async () => {
      listSourcesMock.mockResolvedValue([]);
      const fileSource = buildSource('file-id', null, {
        sourceType: 'file',
        originalFilename: 'events.ics',
        verificationState: 'verified',
        canSync: true,
      });
      createSourceFromFileMock.mockResolvedValue({
        source: fileSource,
        run: buildFileRun(),
      });

      const { wrapper } = mountSection();
      await flushPromises();

      // Open the add form via the empty-state CTA.
      await wrapper.find('.empty-state .btn--cta').trigger('click');
      await flushPromises();

      // Emit the file variant of the discriminated union directly from the
      // form child — the parent's dispatch branching is the unit under test.
      const form = wrapper.findComponent(AddImportSourceForm);
      const file = new File(['BEGIN:VCALENDAR\nEND:VCALENDAR'], 'events.ics', {
        type: 'text/calendar',
      });
      form.vm.$emit('submit', { type: 'file', file });
      await flushPromises();

      // File path uses the file-upload service, NOT the URL create.
      expect(createSourceFromFileMock).toHaveBeenCalledWith(CALENDAR_ID, file);
      expect(createSourceMock).not.toHaveBeenCalled();

      // New source prepended, form closed.
      expect((wrapper.vm as any).state.sources).toHaveLength(1);
      expect((wrapper.vm as any).state.sources[0].id).toBe('file-id');
      expect((wrapper.vm as any).state.showAddForm).toBe(false);

      // No verify-ownership wizard for file sources.
      expect((wrapper.vm as any).state.challengeSource).toBeNull();
      expect(wrapper.findComponent(VerifyOwnershipWizard).exists()).toBe(false);

      // Success summary toast reflects the run counters positionally, so a
      // swapped created/updated would fail: import_success renders as
      // "Import complete: 3 added, 1 updated." for eventsCreated=3, updated=1.
      const { toasts } = useToast();
      const successToasts = toasts.value.filter((t: Toast) => t.type === 'success');
      expect(successToasts.length).toBeGreaterThan(0);
      expect(
        successToasts.some(
          (t: Toast) => t.message.includes('3 added') && t.message.includes('1 updated'),
        ),
      ).toBe(true);
    });

    it('appends the dedup clauses to the file-import summary toast', async () => {
      listSourcesMock.mockResolvedValue([]);
      const fileSource = buildSource('file-id', null, {
        sourceType: 'file',
        originalFilename: 'events.ics',
        verificationState: 'verified',
        canSync: true,
      });
      createSourceFromFileMock.mockResolvedValue({
        source: fileSource,
        run: buildFileRun({
          eventsSkippedSyncManaged: 2,
          eventsPreservedLocalEdits: 1,
        }),
      });

      const { wrapper } = mountSection();
      await flushPromises();

      await wrapper.find('.empty-state .btn--cta').trigger('click');
      await flushPromises();

      const form = wrapper.findComponent(AddImportSourceForm);
      const file = new File(['x'], 'events.ics', { type: 'text/calendar' });
      form.vm.$emit('submit', { type: 'file', file });
      await flushPromises();

      const { toasts } = useToast();
      const message = toasts.value.filter((t: Toast) => t.type === 'success')[0]?.message ?? '';
      expect(message).toMatch(/Events already imported from a feed on this calendar were left as they are \(2\)\./);
      expect(message).toMatch(/Events you changed in Pavillion were not overwritten by this import \(1\)\./);
    });

    it('says nothing new or changed when a file import creates and updates nothing', async () => {
      listSourcesMock.mockResolvedValue([]);
      const fileSource = buildSource('file-id', null, {
        sourceType: 'file',
        originalFilename: 'events.ics',
        verificationState: 'verified',
      });
      createSourceFromFileMock.mockResolvedValue({
        source: fileSource,
        run: buildFileRun({ eventsCreated: 0, eventsUpdated: 0 }),
      });

      const { wrapper } = mountSection();
      await flushPromises();

      await wrapper.find('.empty-state .btn--cta').trigger('click');
      await flushPromises();

      const form = wrapper.findComponent(AddImportSourceForm);
      const file = new File(['x'], 'events.ics', { type: 'text/calendar' });
      form.vm.$emit('submit', { type: 'file', file });
      await flushPromises();

      const { toasts } = useToast();
      const message = toasts.value.filter((t: Toast) => t.type === 'success')[0]?.message ?? '';
      expect(message).toBe('Import complete: nothing new or changed in this file.');
    });

    it('clears a stale add error when the form reports a tab change', async () => {
      listSourcesMock.mockResolvedValue([]);
      createSourceFromFileMock.mockRejectedValue(new Error('bad file'));

      const { wrapper } = mountSection();
      await flushPromises();

      await wrapper.find('.empty-state .btn--cta').trigger('click');
      await flushPromises();

      const form = wrapper.findComponent(AddImportSourceForm);
      const file = new File(['x'], 'events.ics', { type: 'text/calendar' });
      form.vm.$emit('submit', { type: 'file', file });
      await flushPromises();
      expect((wrapper.vm as any).state.addError).toBeTruthy();

      form.vm.$emit('tab-change');
      await flushPromises();
      expect((wrapper.vm as any).state.addError).toBeNull();
    });

    it('surfaces an add error without crashing when the file import fails', async () => {
      listSourcesMock.mockResolvedValue([]);
      createSourceFromFileMock.mockRejectedValue(new Error('bad file'));

      const { wrapper } = mountSection();
      await flushPromises();

      await wrapper.find('.empty-state .btn--cta').trigger('click');
      await flushPromises();

      const form = wrapper.findComponent(AddImportSourceForm);
      const file = new File(['x'], 'events.ics', { type: 'text/calendar' });
      form.vm.$emit('submit', { type: 'file', file });
      await flushPromises();

      expect((wrapper.vm as any).state.addError).toBeTruthy();
      expect((wrapper.vm as any).state.sources).toHaveLength(0);
      expect((wrapper.vm as any).state.isAdding).toBe(false);
    });

    it('shows a translated message, not the raw code, when the upload hits the source cap', async () => {
      listSourcesMock.mockResolvedValue([]);
      createSourceFromFileMock.mockRejectedValue(new ImportSourceCapExceededError());

      const { wrapper } = mountSection();
      await flushPromises();

      await wrapper.find('.empty-state .btn--cta').trigger('click');
      await flushPromises();

      const form = wrapper.findComponent(AddImportSourceForm);
      const file = new File(['x'], 'events.ics', { type: 'text/calendar' });
      form.vm.$emit('submit', { type: 'file', file });
      await flushPromises();

      const alert = wrapper.find('.add-import-source-form [role="alert"]');
      expect(alert.exists()).toBe(true);
      expect(alert.text()).not.toContain('IMPORT_SOURCE_CAP_EXCEEDED');
      expect(alert.text()).toMatch(/maximum number of import sources/);
    });

    it.each([
      ['a server error', new UnknownError(), 'Unknown error occurred', /server couldn't finish importing this file/],
      ['an unreadable file', new ImportSourceFileBadFormatError(), 'IMPORT_FILE_BAD_FORMAT', /could not be read as a calendar/],
    ])('names the problem when the upload fails with %s', async (_label, error, rawMessage, expected) => {
      listSourcesMock.mockResolvedValue([]);
      createSourceFromFileMock.mockRejectedValue(error);

      const { wrapper } = mountSection();
      await flushPromises();

      await wrapper.find('.empty-state .btn--cta').trigger('click');
      await flushPromises();

      const form = wrapper.findComponent(AddImportSourceForm);
      const file = new File(['x'], 'events.ics', { type: 'text/calendar' });
      form.vm.$emit('submit', { type: 'file', file });
      await flushPromises();

      const alert = wrapper.find('.add-import-source-form [role="alert"]');
      expect(alert.exists()).toBe(true);
      expect(alert.text()).not.toContain(rawMessage);
      expect(alert.text()).toMatch(expected);
    });

    it('renders the filename and a File badge, hiding Sync Now and Verify', async () => {
      const fileSource = buildSource('file-1', null, {
        sourceType: 'file',
        originalFilename: 'my-events.ics',
        verificationState: 'verified',
        canSync: true,
      });
      listSourcesMock.mockResolvedValue([fileSource]);

      const { wrapper } = mountSection();
      await flushPromises();

      const row = wrapper.find('.import-source-row');
      expect(row.exists()).toBe(true);
      expect(row.text()).toContain('my-events.ics');

      // 'File' badge instead of a verification badge.
      expect(row.find('.import-source-row__badge--file').exists()).toBe(true);
      expect(row.find('.import-source-row__badge--verified').exists()).toBe(false);

      // Sync Now and Verify are hidden for file sources; delete remains.
      const syncBtn = row.find(
        '.btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)',
      );
      expect(syncBtn.exists()).toBe(false);
      expect(row.find('.import-source-row__verify-btn').exists()).toBe(false);
      expect(row.find('.btn-ghost--danger').exists()).toBe(true);
    });

    it('labels a file source timestamp "Imported", not "Last synced"', async () => {
      const fileSource = buildSource('file-ts', null, {
        sourceType: 'file',
        originalFilename: 'my-events.ics',
        verificationState: 'verified',
        canSync: true,
        lastFetchedAt: new Date('2026-07-10T12:00:00Z'),
      });
      listSourcesMock.mockResolvedValue([fileSource]);

      const { wrapper } = mountSection();
      await flushPromises();

      // A one-shot upload was imported, not synced from a feed.
      const lastSync = wrapper.find('.import-source-row__last-sync');
      expect(lastSync.text()).toContain('Imported');
      expect(lastSync.text()).not.toContain('synced');
    });

    it('escapes an attacker-controlled filename (no v-html on original_filename)', async () => {
      const fileSource = buildSource('file-2', null, {
        sourceType: 'file',
        originalFilename: '<img src=x onerror=alert(1)>.ics',
        verificationState: 'verified',
        canSync: true,
      });
      listSourcesMock.mockResolvedValue([fileSource]);

      const { wrapper } = mountSection();
      await flushPromises();

      const row = wrapper.find('.import-source-row');
      // The raw markup must appear as text, not as a live element.
      expect(row.find('img').exists()).toBe(false);
      expect(row.text()).toContain('<img src=x onerror=alert(1)>.ics');
    });
  });

  describe('remove flow', () => {
    it('shows confirm modal and deletes on confirm', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      listSourcesMock.mockResolvedValue([s1]);
      deleteSourceMock.mockResolvedValue(undefined);

      const { wrapper } = mountSection();
      await flushPromises();

      // Click remove on the row
      const removeBtn = wrapper.find('.import-source-row .btn-ghost--danger');
      expect(removeBtn.exists()).toBe(true);
      await removeBtn.trigger('click');
      await flushPromises();

      // Confirmation modal appears
      expect(wrapper.find('.confirmation-modal').exists()).toBe(true);
      expect((wrapper.vm as any).state.sourceToRemove?.id).toBe('id-1');

      // Click the danger pill button inside the modal to confirm
      const confirmBtn = wrapper.find('.confirmation-modal .pill-button--danger');
      expect(confirmBtn.exists()).toBe(true);
      await confirmBtn.trigger('click');
      await flushPromises();

      expect(deleteSourceMock).toHaveBeenCalledWith(CALENDAR_ID, 'id-1');
      expect((wrapper.vm as any).state.sources).toHaveLength(0);
      expect((wrapper.vm as any).state.sourceToRemove).toBeNull();
    });

    it('cancels remove without deleting', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      await wrapper.find('.import-source-row .btn-ghost--danger').trigger('click');
      await flushPromises();

      // Cancel via the ghost button in the confirmation modal
      const cancelBtn = wrapper.find('.confirmation-modal .btn-ghost');
      await cancelBtn.trigger('click');
      await flushPromises();

      expect(deleteSourceMock).not.toHaveBeenCalled();
      expect((wrapper.vm as any).state.sourceToRemove).toBeNull();
      expect((wrapper.vm as any).state.sources).toHaveLength(1);
    });
  });

  describe('verification state gating', () => {
    it('disables Sync Now for unverified sources', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'unverified';
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      // Sync Now is the non-danger, non-verify btn-ghost in the row
      const syncBtn = wrapper.find(
        '.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)',
      );
      expect(syncBtn.exists()).toBe(true);
      expect(syncBtn.attributes('disabled')).toBeDefined();
    });

    it('enables Sync Now for verified sources', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find(
        '.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)',
      );
      expect(syncBtn.exists()).toBe(true);
      expect(syncBtn.attributes('disabled')).toBeUndefined();
    });

    it('emits sync-requested when Sync Now clicked on verified source', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);
      syncSourceMock.mockResolvedValue({
        id: 'run-1',
        importSourceId: 'id-1',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        outcome: 'no_changes',
        eventsCreated: 0,
        eventsUpdated: 0,
        eventsSkippedLocallyEdited: 0,
        eventsDisappeared: 0,
        errorMessage: null,
      });
      getSourceMock.mockResolvedValue(s1);

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find(
        '.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)',
      );
      await syncBtn.trigger('click');
      await flushPromises();

      const emitted = wrapper.emitted('sync-requested');
      expect(emitted).toBeTruthy();
      expect(emitted?.[0]?.[0]).toEqual(expect.objectContaining({ id: 'id-1' }));
    });
  });

  describe('sync wiring', () => {
    it('calls syncSource and refreshes the row on success', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      syncSourceMock.mockResolvedValue({
        id: 'run-1',
        importSourceId: 'id-1',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        outcome: 'success',
        eventsCreated: 2,
        eventsUpdated: 1,
        eventsSkippedLocallyEdited: 0,
        eventsDisappeared: 0,
        errorMessage: null,
      });

      const refreshed = buildSource('id-1', 'https://example.com/a.ics');
      refreshed.verificationState = 'verified';
      refreshed.canSync = true;
      refreshed.lastFetchedAt = new Date('2026-01-01T12:00:00Z');
      getSourceMock.mockResolvedValue(refreshed);

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find('.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)');
      await syncBtn.trigger('click');
      await flushPromises();

      expect(syncSourceMock).toHaveBeenCalledWith(CALENDAR_ID, 'id-1');
      expect(getSourceMock).toHaveBeenCalledWith(CALENDAR_ID, 'id-1');
      // The row was replaced with the refreshed version
      expect((wrapper.vm as any).state.sources[0].lastFetchedAt).toEqual(refreshed.lastFetchedAt);
      // User-visible success toast — message should reflect created/updated
      // counts per the sync_success i18n template.
      const { toasts } = useToast();
      const successToasts = toasts.value.filter(t => t.type === 'success');
      expect(successToasts.length).toBeGreaterThan(0);
      // The rendered message mentions the numeric counts from the summary.
      expect(successToasts.some(t => t.message.includes('2') && t.message.includes('1'))).toBe(true);
    });

    it('shows a distinct success toast when sync run reports no_changes', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      syncSourceMock.mockResolvedValue({
        id: 'run-2',
        importSourceId: 'id-1',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        outcome: 'no_changes',
        eventsCreated: 0,
        eventsUpdated: 0,
        eventsSkippedLocallyEdited: 0,
        eventsDisappeared: 0,
        errorMessage: null,
      });
      getSourceMock.mockResolvedValue(s1);

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find('.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)');
      await syncBtn.trigger('click');
      await flushPromises();

      const { toasts } = useToast();
      const successToasts = toasts.value.filter(t => t.type === 'success');
      expect(successToasts.length).toBeGreaterThan(0);
      // sync_success_no_changes => 'Sync complete: no changes.' — distinct
      // from the counts-based message in the previous test.
      expect(successToasts.some(t => /no changes/i.test(t.message))).toBe(true);
      // And the message does NOT contain a numeric count marker.
      expect(successToasts.every(t => !/\b[1-9]\d*\b/.test(t.message))).toBe(true);
    });

    it('reports skipped sync-managed and preserved locally-edited counts', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      syncSourceMock.mockResolvedValue({
        id: 'run-3',
        importSourceId: 'id-1',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        outcome: 'success',
        eventsCreated: 4,
        eventsUpdated: 0,
        eventsSkippedLocallyEdited: 0,
        eventsDisappeared: 0,
        eventsSkippedSyncManaged: 2,
        eventsPreservedLocalEdits: 1,
        errorMessage: null,
      });
      getSourceMock.mockResolvedValue(s1);

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find('.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)');
      await syncBtn.trigger('click');
      await flushPromises();

      const { toasts } = useToast();
      const message = toasts.value.filter(t => t.type === 'success')[0]?.message ?? '';
      expect(message).toMatch(/Events already imported from a feed on this calendar were left as they are \(2\)\./);
      expect(message).toMatch(/Events you changed in Pavillion were not overwritten by this import \(1\)\./);
    });

    it('omits the dedup clauses when both counters are zero', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      syncSourceMock.mockResolvedValue({
        id: 'run-4',
        importSourceId: 'id-1',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        outcome: 'success',
        eventsCreated: 4,
        eventsUpdated: 0,
        eventsSkippedLocallyEdited: 0,
        eventsDisappeared: 0,
        eventsSkippedSyncManaged: 0,
        eventsPreservedLocalEdits: 0,
        errorMessage: null,
      });
      getSourceMock.mockResolvedValue(s1);

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find('.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)');
      await syncBtn.trigger('click');
      await flushPromises();

      const { toasts } = useToast();
      const message = toasts.value.filter(t => t.type === 'success')[0]?.message ?? '';
      expect(message).not.toMatch(/skipped/);
      expect(message).not.toMatch(/preserved/);
    });

    /** Runs a manual sync whose summary carries `eventsDispatchIncomplete`; returns the success toast text. */
    const syncAndReadToast = async (eventsDispatchIncomplete: number, imagesImported = 0): Promise<string> => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      syncSourceMock.mockResolvedValue({
        id: 'run-5',
        importSourceId: 'id-1',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        outcome: 'success',
        eventsCreated: 4,
        eventsUpdated: 0,
        eventsSkippedLocallyEdited: 0,
        eventsDisappeared: 0,
        eventsSkippedSyncManaged: 0,
        eventsPreservedLocalEdits: 0,
        eventsUnchanged: 0,
        eventsDispatchIncomplete,
        imagesImported,
        errorMessage: null,
      });
      getSourceMock.mockResolvedValue(s1);

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find('.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)');
      await syncBtn.trigger('click');
      await flushPromises();

      const { toasts } = useToast();
      return toasts.value.filter(t => t.type === 'success')[0]?.message ?? '';
    };

    it.each([
      [1, '1 event may not have finished processing. If it is missing for your followers, contact your instance administrator.'],
      [5, '5 events may not have finished processing. If they are missing for your followers, contact your instance administrator.'],
    ])('appends the dispatch-incomplete clause to the sync toast at a count of %i', async (count, clause) => {
      const message = await syncAndReadToast(count);
      expect(message).toBe(`Sync complete: 4 added, 0 updated. ${clause}`);
    });

    it('omits the dispatch-incomplete clause from the sync toast when the count is zero', async () => {
      const message = await syncAndReadToast(0);
      expect(message).toBe('Sync complete: 4 added, 0 updated.');
    });

    it.each([
      [1, '1 image was added or refreshed.'],
      [3, '3 images were added or refreshed.'],
    ])('puts the images clause first in the sync toast at a count of %i', async (count, clause) => {
      const message = await syncAndReadToast(0, count);
      expect(message).toBe(`Sync complete: 4 added, 0 updated. ${clause}`);
    });

    it('omits the images clause from the sync toast when the count is zero', async () => {
      const message = await syncAndReadToast(0, 0);
      expect(message).toBe('Sync complete: 4 added, 0 updated.');
    });

    /** Runs a manual sync that resolves with `outcome`; returns every toast raised. */
    const syncRunAndReadToasts = async (outcome: string, eventsCreated = 0): Promise<Toast[]> => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      syncSourceMock.mockResolvedValue({
        id: 'run-6',
        importSourceId: 'id-1',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        outcome,
        eventsCreated,
        eventsUpdated: 0,
        eventsSkippedLocallyEdited: 0,
        eventsDisappeared: 0,
        eventsSkippedSyncManaged: 0,
        eventsPreservedLocalEdits: 0,
        eventsUnchanged: 0,
        eventsDispatchIncomplete: 0,
        imagesImported: 0,
        errorMessage: 'IMPORT_INTERNAL_ERROR',
      });
      getSourceMock.mockResolvedValue(s1);

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find('.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)');
      await syncBtn.trigger('click');
      await flushPromises();

      const { toasts } = useToast();
      return toasts.value;
    };

    it.each([
      ['parse_error', enCalendars.import.errors.parse_error],
      ['fetch_error', enCalendars.import.errors.fetch_error],
    ])('shows an error toast, not success, when the run reports %s with nothing written', async (outcome, expected) => {
      const toasts = await syncRunAndReadToasts(outcome);

      expect(toasts.map(t => [t.type, t.message])).toEqual([['error', expected]]);
      expect(getSourceMock).toHaveBeenCalledWith(CALENDAR_ID, 'id-1');
    });

    it('warns with the counts when a parse_error run still added events', async () => {
      const toasts = await syncRunAndReadToasts('parse_error', 2);

      expect(toasts.map(t => [t.type, t.message])).toEqual([[
        'warning',
        'Some events in the feed could not be read. The rest were synced: 2 added, 0 updated.',
      ]]);
    });

    it('shows the generic sync error, never the raw code, for an unrecognized outcome', async () => {
      const toasts = await syncRunAndReadToasts('incomplete_feed');

      expect(toasts.map(t => [t.type, t.message])).toEqual([['error', enCalendars.import.errors.unknown_sync]]);
      expect(toasts[0].message).not.toContain('incomplete_feed');
    });

    it('surfaces error without crashing when syncSource fails', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      syncSourceMock.mockRejectedValue(Object.assign(new Error('fail'), {
        name: 'ImportSourceFetchError',
      }));

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find('.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)');
      await syncBtn.trigger('click');
      await flushPromises();

      expect(syncSourceMock).toHaveBeenCalled();
      // syncingId is reset
      expect((wrapper.vm as any).state.syncingId).toBeNull();
      // User-visible error toast surfaces — errorMessageForSync resolves an
      // i18n string from the raw error's .name field (ImportSourceFetchError
      // => errors.fetch_error). Type-level assertion is locale-robust; the
      // message field itself must be non-empty.
      const { toasts } = useToast();
      const errorToasts = toasts.value.filter(t => t.type === 'error');
      expect(errorToasts.length).toBeGreaterThan(0);
      expect(errorToasts.every(t => t.message.length > 0)).toBe(true);
    });
  });

  describe('verify wiring', () => {
    it('opens the verify-ownership wizard when Verify is clicked on a pending source', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'pending';
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      const verifyBtn = wrapper.find('.import-source-row__verify-btn');
      expect(verifyBtn.exists()).toBe(true);
      await verifyBtn.trigger('click');
      await flushPromises();

      expect((wrapper.vm as any).state.challengeSource?.id).toBe('id-1');
      // The wizard is rendered via v-if once challengeSource is set.
      expect(wrapper.findComponent(VerifyOwnershipWizard).exists()).toBe(true);
    });

    it('does not render Verify button when source is already verified', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      expect(wrapper.find('.import-source-row__verify-btn').exists()).toBe(false);
    });

    it('does not pre-fetch the challenge token when Verify is clicked (wizard handles issuance)', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      // A 'pending' source has already committed to a verification method,
      // so the wizard skips the picker and lands directly on the matching
      // step — that's where the single issueChallenge call comes from.
      s1.verificationState = 'pending';
      s1.verificationType = 'dns-txt';
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      // Reset the mock so we can isolate calls made AFTER the click. The
      // wizard's onMounted/watcher will issue once when the wizard mounts;
      // the section itself must not also pre-fetch as it did pre-pv-jutm.8.
      issueChallengeMock.mockClear();

      const verifyBtn = wrapper.find('.import-source-row__verify-btn');
      await verifyBtn.trigger('click');
      await flushPromises();

      // Exactly one issueChallenge call should be observed — the wizard's,
      // with the verification-type discriminator set. The section must not
      // make its own pre-fetch (which would have used the 2-arg signature).
      expect(issueChallengeMock).toHaveBeenCalledTimes(1);
      expect(issueChallengeMock).toHaveBeenCalledWith(CALENDAR_ID, 'id-1', 'dns-txt');
      // No more state.challengeToken — the wizard owns it now.
      expect((wrapper.vm as any).state.challengeToken).toBeUndefined();
    });

    it('onVerified updates the row and closes the wizard', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'pending';
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      // Open the wizard via Verify click.
      await wrapper.find('.import-source-row__verify-btn').trigger('click');
      await flushPromises();

      expect((wrapper.vm as any).state.challengeSource?.id).toBe('id-1');

      // VerifyOwnershipWizard is rendered via v-if once challengeSource is set.
      const wizard = wrapper.findComponent(VerifyOwnershipWizard);
      expect(wizard.exists()).toBe(true);

      // Emit the 'verified' event with an updated source payload. The
      // handler replaces the stale row and calls closeChallengeModal.
      const updatedSource = buildSource('id-1', 'https://example.com/a.ics', {
        verificationState: 'verified',
        canSync: true,
      });
      wizard.vm.$emit('verified', updatedSource);
      await flushPromises();

      // Row replaced in state.
      expect((wrapper.vm as any).state.sources[0].verificationState).toBe('verified');
      // Wizard closed.
      expect((wrapper.vm as any).state.challengeSource).toBeNull();
    });

    it('opens the verify-ownership wizard automatically after creating a new source', async () => {
      listSourcesMock.mockResolvedValue([]);
      const created = buildSource('new-id', 'https://new.example.com/cal.ics');
      created.verificationState = 'pending';
      createSourceMock.mockResolvedValue(created);

      const { wrapper } = mountSection();
      await flushPromises();

      await wrapper.find('.empty-state .btn--cta').trigger('click');
      await flushPromises();

      const form = wrapper.find('form.add-import-source-form');
      await form.find('input[type="url"]').setValue('https://new.example.com/cal.ics');
      await form.trigger('submit.prevent');
      await flushPromises();

      expect((wrapper.vm as any).state.challengeSource?.id).toBe('new-id');
      expect(wrapper.findComponent(VerifyOwnershipWizard).exists()).toBe(true);
    });

    it('returns focus to the trigger element when the wizard closes', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'pending';
      listSourcesMock.mockResolvedValue([s1]);

      // Focus a stand-in trigger button so that document.activeElement
      // points at it when the section opens the wizard. The section's
      // openChallengeModal captures the active element at open time, then
      // restores focus to it on close — the WCAG 2.4.3 contract this test
      // is verifying.
      const trigger = document.createElement('button');
      document.body.appendChild(trigger);
      trigger.focus();
      expect(document.activeElement).toBe(trigger);

      const { wrapper } = mountSection();
      await flushPromises();

      // Re-focus after the mount cycle in case happy-dom moved focus
      // during component mount.
      trigger.focus();
      expect(document.activeElement).toBe(trigger);

      // Open the wizard by emitting @verify on the import-source list
      // child — this is the same handler path the row's Verify button
      // hits. We grab the list via the row that the section already
      // rendered.
      const listWrapper = wrapper.findComponent(ImportSourceList);
      expect(listWrapper.exists()).toBe(true);
      listWrapper.vm.$emit('verify', s1);
      await flushPromises();

      expect((wrapper.vm as any).state.challengeSource?.id).toBe('id-1');

      // Close the wizard via verified emit — this should restore focus to
      // our trigger button on the next tick.
      const updated = buildSource('id-1', 'https://example.com/a.ics', {
        verificationState: 'verified',
        canSync: true,
      });
      wrapper.findComponent(VerifyOwnershipWizard).vm.$emit('verified', updated);
      await flushPromises();
      // Focus restoration is scheduled via nextTick.
      await flushPromises();

      expect(document.activeElement).toBe(trigger);
      trigger.remove();
      wrapper.unmount();
    });
  });

  describe('accessibility', () => {
    it('adds aria-disabled on the Sync Now button when unverified', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'unverified';
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find(
        '.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)',
      );
      expect(syncBtn.attributes('aria-disabled')).toBe('true');
    });

    it('keeps aria-disabled=false on the Sync Now button when verified and idle', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find(
        '.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)',
      );
      expect(syncBtn.attributes('aria-disabled')).toBe('false');
    });

    it('adds a URL-scoped aria-label to the Sync Now button', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find(
        '.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)',
      );
      const label = syncBtn.attributes('aria-label');
      expect(label).toBeTruthy();
      // attribute is HTML-encoded in the serialized form (slashes become
      // &#x2F;); decode via a textarea to compare the decoded value.
      const decoder = document.createElement('textarea');
      decoder.innerHTML = label ?? '';
      const decoded = decoder.value;
      expect(decoded).toContain('Sync import source');
      expect(decoded).toContain('https://example.com/a.ics');
    });

    it('provides an sr-only disabled-reason referenced by aria-describedby', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'unverified';
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      const syncBtn = wrapper.find(
        '.import-source-row .btn-ghost:not(.btn-ghost--danger):not(.import-source-row__verify-btn)',
      );
      const describedBy = syncBtn.attributes('aria-describedby');
      expect(describedBy).toBeTruthy();

      // At least one referenced element must exist in the row and be sr-only.
      const ids = (describedBy ?? '').split(/\s+/).filter(Boolean);
      const rowHtml = wrapper.find('.import-source-row').html();
      const foundSrOnly = ids.some((id) => {
        const escaped = id.replace(/"/g, '\\"');
        return rowHtml.includes(`id="${escaped}"`) && rowHtml.includes('sr-only');
      });
      expect(foundSrOnly).toBe(true);
    });

    it('does not mark the verification badge with role="status"', async () => {
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      const badge = wrapper.find('.import-source-row__badge');
      expect(badge.exists()).toBe(true);
      expect(badge.attributes('role')).toBeUndefined();
      // But still has an accessible name via aria-label
      expect(badge.attributes('aria-label')).toBeTruthy();
    });

    it('badge aria-label uses verification_badge_aria interpolation (state placeholder)', async () => {
      // Item 6 of pv-1qcp.15: switch from string concatenation to the
      // dedicated i18n key with a {state} placeholder. The label must
      // contain the verification state's localized label.
      const s1 = buildSource('id-1', 'https://example.com/a.ics');
      s1.verificationState = 'verified';
      s1.canSync = true;
      listSourcesMock.mockResolvedValue([s1]);

      const { wrapper } = mountSection();
      await flushPromises();

      const badge = wrapper.find('.import-source-row__badge');
      const ariaLabel = badge.attributes('aria-label') ?? '';
      // The key resolves to "Verification status: {{state}}"; we assert the
      // interpolated state appears (the verified label) without locking the
      // exact translation string.
      expect(ariaLabel.toLowerCase()).toContain('verified');
    });
  });
});

describe('sync_dispatch_incomplete translations', () => {
  const BUNDLES: Record<string, Record<string, Record<string, string>>> = {
    en: enCalendars as any,
    es: esCalendars as any,
    fr: frCalendars as any,
  };

  /** Renders the clause through a real i18next instance so plural resolution is the runtime's. */
  const render = async (locale: string, count: number): Promise<string> => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: locale,
      ns: ['calendars'],
      defaultNS: 'calendars',
      resources: { [locale]: { calendars: BUNDLES[locale] } },
    });
    return instance.t('import.sync_dispatch_incomplete', { count });
  };

  it('declares the same plural suffixes in en, es and fr', () => {
    const suffixes = (locale: string) =>
      Object.keys(BUNDLES[locale].import)
        .filter(key => key.startsWith('sync_dispatch_incomplete'))
        .sort();
    expect(suffixes('en')).toEqual(['sync_dispatch_incomplete_one', 'sync_dispatch_incomplete_other']);
    expect(suffixes('es')).toEqual(suffixes('en'));
    expect(suffixes('fr')).toEqual(suffixes('en'));
  });

  it.each([
    ['es', 1, /^Es posible que 1 evento no haya terminado/],
    ['es', 4, /^Es posible que 4 eventos no hayan terminado/],
    ['fr', 1, /^Il est possible qu'un événement n'ait pas fini d'être traité\./],
    ['fr', 4, /^Il est possible que 4 événements n'aient pas fini d'être traités\./],
  ])('renders the %s clause with correct agreement at a count of %i', async (locale, count, expected) => {
    expect(await render(locale, count)).toMatch(expected);
  });
});
