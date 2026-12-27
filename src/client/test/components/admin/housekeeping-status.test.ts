import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import i18next from 'i18next';
import I18NextVue from 'i18next-vue';
import axios from 'axios';
import { DateTime } from 'luxon';
import HousekeepingStatus from '@/client/components/admin/housekeeping-status.vue';
import enAdmin from '@/client/locales/en/admin.json';
import esAdmin from '@/client/locales/es/admin.json';
import frAdmin from '@/client/locales/fr/admin.json';

vi.mock('axios');

const NOW = new Date('2026-01-13T03:40:00.000Z');

// Synthetic figures. totalBytes - freeBytes (70 GiB) differs from usedBytes
// (50 GiB) because 20 GiB are reserved for root, as on ext4.
const GIB = 1024 ** 3;
const status = {
  lastBackup: null,
  nextBackup: null,
  lastSuccessfulDrill: null,
  offsiteCopy: null,
  diskUsage: {
    percentageUsed: 62.5,
    totalBytes: String(100 * GIB),
    usedBytes: String(50 * GIB),
    freeBytes: String(30 * GIB),
    measuredAt: '2026-01-13T03:00:00.000Z',
  },
  alerts: ['ok'],
  retentionStats: {
    daily: { current: 0, target: 7 },
    weekly: { current: 0, target: 4 },
    monthly: { current: 0, target: 12 },
  },
};

describe('HousekeepingStatus', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.mocked(axios.get).mockResolvedValue({ data: status });

    await i18next.init({
      lng: 'en',
      resources: {
        en: { admin: enAdmin },
        es: { admin: esAdmin },
        fr: { admin: frAdmin },
      },
      interpolation: { escapeValue: false },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function mountExpanded() {
    const wrapper = mount(HousekeepingStatus, {
      global: { plugins: [[I18NextVue, { i18next }]] },
    });
    await flushPromises();
    await wrapper.find('.status-header').trigger('click');
    return wrapper;
  }

  it('shows the snapshot used bytes and a percentage of used + free, as df reports', async () => {
    const wrapper = await mountExpanded();

    const used = Number(status.diskUsage.usedBytes);
    const free = Number(status.diskUsage.freeBytes);
    expect(status.diskUsage.percentageUsed).toBe(used / (used + free) * 100);

    expect(wrapper.find('.disk-stats-text').text()).toBe('50.0 GB / 100.0 GB');
    expect(wrapper.find('.disk-percentage').text()).toContain('62.5%');
  });

  it.each([
    ['en', 'Measured 40 minutes ago'],
    ['es', 'Medido hace 40 minutos'],
    ['fr', 'Mesuré il y a 40 minutes'],
  ])('says when the reading was taken in %s', async (lng, expected) => {
    await i18next.changeLanguage(lng);

    const wrapper = await mountExpanded();

    expect(wrapper.find('.disk-measured').text()).toBe(expected);
  });

  describe('last restore drill card', () => {
    const drill = {
      date: '2026-01-12T04:15:00.000Z',
      backupFilename: 'pavillion-daily-2026-01-12.sql.gz',
      checksSkipped: false,
    };

    function mockDrill(lastSuccessfulDrill: typeof drill | null) {
      vi.mocked(axios.get).mockResolvedValue({ data: { ...status, lastSuccessfulDrill } });
    }

    function drillCard(wrapper: Awaited<ReturnType<typeof mountExpanded>>) {
      const card = wrapper.findAll('.info-card')
        .find(c => c.find('.info-card-label').text() === 'Last restore drill');
      expect(card).toBeDefined();
      return card!;
    }

    it('shows the drill date and the backup filename it restored', async () => {
      mockDrill(drill);

      const card = drillCard(await mountExpanded());

      expect(card.find('.info-card-value').text()).toBe(
        DateTime.fromISO(drill.date).toLocaleString(DateTime.DATETIME_MED),
      );
      const meta = card.findAll('.info-card-meta').map(m => m.text());
      expect(meta).toEqual([drill.backupFilename]);
      expect(card.find('.info-card-empty').exists()).toBe(false);
    });

    it('says no drill has passed when there is none', async () => {
      mockDrill(null);

      const card = drillCard(await mountExpanded());

      expect(card.find('.info-card-empty').text()).toBe('No restore drill has passed yet');
      expect(card.find('.info-card-value').exists()).toBe(false);
    });

    it('notes that some checks were skipped on a weakened pass', async () => {
      mockDrill({ ...drill, checksSkipped: true });

      const card = drillCard(await mountExpanded());

      const meta = card.findAll('.info-card-meta').map(m => m.text());
      expect(meta).toEqual([drill.backupFilename, 'Some checks were skipped']);
    });

    it('sits directly after the last backup card when no off-host copy is configured', async () => {
      mockDrill(drill);

      const wrapper = await mountExpanded();

      const labels = wrapper.findAll('.info-grid .info-card-label').map(l => l.text());
      const lastBackup = labels.indexOf('Last Backup');
      expect(lastBackup).toBeGreaterThanOrEqual(0);
      expect(labels[lastBackup + 1]).toBe('Last restore drill');
    });

    it('renders the filename as text, not markup', async () => {
      mockDrill({ ...drill, backupFilename: '<b>evil</b>.sql.gz' });

      const card = drillCard(await mountExpanded());

      expect(card.find('b').exists()).toBe(false);
      expect(card.find('.info-card-meta').text()).toBe('<b>evil</b>.sql.gz');
    });
  });

  describe('off-host copy card', () => {
    const copyDate = '2026-01-13T02:05:00.000Z';

    function mockCopy(offsiteCopy: { date: string | null } | null) {
      vi.mocked(axios.get).mockResolvedValue({ data: { ...status, offsiteCopy } });
    }

    function cardLabels(wrapper: Awaited<ReturnType<typeof mountExpanded>>) {
      return wrapper.findAll('.info-grid .info-card-label').map(l => l.text());
    }

    function copyCard(wrapper: Awaited<ReturnType<typeof mountExpanded>>) {
      const card = wrapper.findAll('.info-card')
        .find(c => c.find('.info-card-label').text() === 'Off-host copy');
      expect(card).toBeDefined();
      return card!;
    }

    it('is absent when no off-host copy is configured', async () => {
      mockCopy(null);

      const wrapper = await mountExpanded();

      expect(cardLabels(wrapper)).toEqual([
        'Last Backup', 'Last restore drill', 'Next Backup', 'Retention Policy',
      ]);
    });

    it('shows when the last copy succeeded', async () => {
      mockCopy({ date: copyDate });

      const card = copyCard(await mountExpanded());

      expect(card.find('.info-card-value').text()).toBe(
        DateTime.fromISO(copyDate).toLocaleString(DateTime.DATETIME_MED),
      );
      expect(card.find('.info-card-empty').exists()).toBe(false);
    });

    it('says no copy has succeeded yet when it is configured but has no date', async () => {
      mockCopy({ date: null });

      const card = copyCard(await mountExpanded());

      expect(card.find('.info-card-empty').text()).toBe('No off-host copy has succeeded yet');
      expect(card.find('.info-card-value').exists()).toBe(false);
    });

    it('sits directly after the last backup card', async () => {
      mockCopy({ date: copyDate });

      const wrapper = await mountExpanded();

      expect(cardLabels(wrapper)).toEqual([
        'Last Backup', 'Off-host copy', 'Last restore drill', 'Next Backup', 'Retention Policy',
      ]);
    });
  });
});
