import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { AddressInfo } from 'net';
import { Server } from 'http';
import { v4 as uuidv4 } from 'uuid';

import db from '@/server/common/entity/db';
import EmailInterface from '@/server/email/interface';
import AccountsInterface from '@/server/accounts/interface';
import HousekeepingInterface from '@/server/housekeeping/interface';
import MetricsRoutes, { METRICS_CONTENT_TYPE } from '@/server/housekeeping/api/metrics';
import { BackupEntity } from '@/server/housekeeping/entity/backup';
import { BackupDrillEntity } from '@/server/housekeeping/entity/drill';
import { DiskUsageSnapshotEntity } from '@/server/housekeeping/entity/disk-snapshot';
import { OffsiteCopyStateEntity } from '@/server/housekeeping/entity/offsite-copy-state';
import OffsiteCopyStateService from '@/server/housekeeping/service/offsite-copy-state';
import DiskSnapshotService, { BACKUP_PATH_STAT_KEY } from '@/server/housekeeping/service/disk-snapshot';

/**
 * End-to-end coverage of the metrics listener: a real HTTP server, a real
 * HousekeepingInterface, and a real database behind it.
 *
 * The listener runs on an ephemeral port here. In a deployment it runs on its
 * own configured port that docker-compose.yml does not publish — see
 * docker-config.test.ts for the assertion that keeps it unpublished.
 */
describe('Operational metrics endpoint', () => {
  let server: Server;
  let baseUrl: string;
  let housekeepingInterface: HousekeepingInterface;

  const backupCreatedAt = new Date('2026-08-30T02:00:00.000Z');
  const snapshotWrittenAt = new Date('2026-08-31T09:00:00.000Z');

  /** Parses an exposition document into its sample lines. */
  function samples(document: string): Record<string, number> {
    const parsed: Record<string, number> = {};
    for (const line of document.split('\n')) {
      if (line === '' || line.startsWith('#')) continue;
      const separator = line.lastIndexOf(' ');
      parsed[line.slice(0, separator)] = Number(line.slice(separator + 1));
    }
    return parsed;
  }

  beforeAll(async () => {
    await db.sync({ force: true });

    housekeepingInterface = new HousekeepingInterface(new EmailInterface(), new AccountsInterface());
    // Zero TTL: each test observes the state it just seeded. The cache itself
    // is covered separately below.
    server = new MetricsRoutes(housekeepingInterface, 0).createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    await BackupEntity.destroy({ where: {}, truncate: true });
    await DiskUsageSnapshotEntity.destroy({ where: {}, truncate: true });
    await BackupDrillEntity.destroy({ where: {}, truncate: true });
    await OffsiteCopyStateEntity.destroy({ where: {}, truncate: true });
  });

  /** Seeds the two data sources this environment can actually populate. */
  async function seedHousekeepingData() {
    await BackupEntity.create({
      id: uuidv4(),
      filename: 'pavillion-2026-08-30.sql.gz',
      size_bytes: 5242880,
      created_at: backupCreatedAt,
      type: 'scheduled',
      category: 'daily',
      verified: true,
      storage_location: '/backups/pavillion-2026-08-30.sql.gz',
    });

    await new DiskSnapshotService().recordSnapshot(
      BACKUP_PATH_STAT_KEY,
      {
        totalBytes: BigInt(1000), usedBytes: BigInt(400), freeBytes: BigInt(600),
        percentageUsed: 40, path: '/backups',
      },
      snapshotWrittenAt,
    );
  }

  it('serves an OpenMetrics document with the OpenMetrics content type', async () => {
    await seedHousekeepingData();

    const response = await fetch(`${baseUrl}/metrics`);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(METRICS_CONTENT_TYPE);
    expect(body.endsWith('# EOF\n')).toBe(true);
  });

  it('reports values that agree with the admin status payload', async () => {
    await seedHousekeepingData();

    const status = await housekeepingInterface.getStatus();
    const parsed = samples(await (await fetch(`${baseUrl}/metrics`)).text());

    expect(parsed['pavillion_backup_last_success_size_bytes']).toBe(status.lastBackup!.size);
    expect(parsed['pavillion_backup_last_success_timestamp_seconds'])
      .toBe(Math.floor(Date.parse(status.lastBackup!.date) / 1000));
  });

  describe('restore drill timestamp', () => {
    const SERIES = 'pavillion_restore_drill_last_success_timestamp_seconds';

    async function scrape() {
      return (await fetch(`${baseUrl}/metrics`)).text();
    }

    async function recordDrillAt(filename: string, passed: boolean, ranAt: Date) {
      await housekeepingInterface.recordDrillResult({ backupFilename: filename, passed });
      await BackupDrillEntity.update({ ran_at: ranAt }, { where: { backup_filename: filename } });
    }

    it('is absent, not zero, before any drill has passed', async () => {
      expect(await scrape()).not.toContain(SERIES);

      await recordDrillAt('only-fail.dump', false, new Date('2026-09-01T02:00:00.000Z'));
      expect(await scrape()).not.toContain(SERIES);
    });

    it('reports the last passing drill, unmoved by a later failure, with no filename', async () => {
      const passedAt = new Date('2026-09-01T02:00:00.000Z');
      await recordDrillAt('good"\nname.dump', true, passedAt);
      await recordDrillAt('later-fail.dump', false, new Date('2026-09-02T02:00:00.000Z'));

      const body = await scrape();

      expect(samples(body)[SERIES]).toBe(Math.floor(passedAt.getTime() / 1000));
      expect(body).not.toContain('name.dump');
      expect(body).not.toContain('later-fail');
    });
  });

  describe('off-host backup copies', () => {
    const ENABLED = 'pavillion_backup_offsite_enabled';
    const WRITTEN = 'pavillion_backup_offsite_state_written_timestamp_seconds';
    const LAST_SUCCESS = 'pavillion_backup_offsite_last_success_timestamp_seconds';

    /** The write time as stored, since the service stamps it itself. */
    async function storedWriteSeconds(): Promise<number> {
      const state = await new OffsiteCopyStateService().getState();
      return Math.floor(state!.writtenAt.getTime() / 1000);
    }

    it('reports the last success, the enabled marker and the state write time', async () => {
      const copiedAt = new Date('2026-11-09T02:05:00.000Z');
      const service = new OffsiteCopyStateService();
      await service.recordConfigured(true);
      await service.recordSuccess(copiedAt);

      const parsed = samples(await (await fetch(`${baseUrl}/metrics`)).text());

      expect(parsed[ENABLED]).toBe(1);
      expect(parsed[LAST_SUCCESS]).toBe(copiedAt.getTime() / 1000);
      expect(parsed[WRITTEN]).toBe(await storedWriteSeconds());
    });

    it('reports enabled without a last success when no copy has succeeded', async () => {
      await new OffsiteCopyStateService().recordConfigured(true);

      const body = await (await fetch(`${baseUrl}/metrics`)).text();
      const parsed = samples(body);

      expect(parsed[ENABLED]).toBe(1);
      expect(parsed[WRITTEN]).toBe(await storedWriteSeconds());
      expect(body).not.toContain(LAST_SUCCESS);
    });

    it('serves the scrape with no off-host series when no state is recorded', async () => {
      await seedHousekeepingData();

      const response = await fetch(`${baseUrl}/metrics`);
      const body = await response.text();

      expect(response.status).toBe(200);
      expect(body).not.toContain('pavillion_backup_offsite_');
      expect(samples(body)['pavillion_backup_last_success_size_bytes']).toBe(5242880);
    });
  });

  it('exposes the worker snapshot values and the snapshot write time', async () => {
    await seedHousekeepingData();

    const parsed = samples(await (await fetch(`${baseUrl}/metrics`)).text());

    expect(parsed['pavillion_disk_total_bytes{volume="backups"}']).toBe(1000);
    expect(parsed['pavillion_disk_free_bytes{volume="backups"}']).toBe(600);
    expect(parsed['pavillion_disk_used_bytes{volume="backups"}']).toBe(400);
    expect(parsed['pavillion_disk_snapshot_timestamp_seconds{volume="backups"}'])
      .toBe(Math.floor(snapshotWrittenAt.getTime() / 1000));
  });

  it('exposes the federation backlog read through the wired source', async () => {
    const wired = new HousekeepingInterface(new EmailInterface(), new AccountsInterface());
    wired.setActivityPubInterface({
      getUnprocessedActivityStats: async () => [
        { direction: 'inbound', count: 4, oldestStoredAt: new Date('2026-11-01T00:00:00.000Z') },
        { direction: 'outbound', count: 0, oldestStoredAt: null },
      ],
    });
    const wiredServer = new MetricsRoutes(wired, 0).createServer();
    await new Promise<void>((resolve) => wiredServer.listen(0, '127.0.0.1', resolve));

    try {
      const url = `http://127.0.0.1:${(wiredServer.address() as AddressInfo).port}/metrics`;
      const parsed = samples(await (await fetch(url)).text());

      expect(parsed['pavillion_federation_unprocessed_activities{direction="inbound"}']).toBe(4);
      expect(parsed['pavillion_federation_unprocessed_activities{direction="outbound"}']).toBe(0);
      expect(parsed['pavillion_federation_oldest_unprocessed_timestamp_seconds{direction="inbound"}'])
        .toBe(Date.parse('2026-11-01T00:00:00.000Z') / 1000);
      expect(parsed['pavillion_federation_oldest_unprocessed_timestamp_seconds{direction="outbound"}']).toBeUndefined();
    }
    finally {
      await new Promise<void>((resolve) => wiredServer.close(() => resolve()));
    }
  });

  it('omits series for data that does not exist yet', async () => {
    const body = await (await fetch(`${baseUrl}/metrics`)).text();

    expect(body).not.toContain('pavillion_backup_last_success_timestamp_seconds');
    expect(body).not.toContain('pavillion_disk_total_bytes');
    // The document stays well formed with nothing in it.
    expect(body).toBe('# EOF\n');
  });

  it('keeps sibling series when one source has no data', async () => {
    await BackupEntity.create({
      id: uuidv4(),
      filename: 'pavillion-2026-08-30.sql.gz',
      size_bytes: 99,
      created_at: backupCreatedAt,
      type: 'scheduled',
      category: 'daily',
      verified: true,
      storage_location: '/backups/pavillion-2026-08-30.sql.gz',
    });

    const parsed = samples(await (await fetch(`${baseUrl}/metrics`)).text());

    // No worker snapshot exists, but the backup series still reports.
    expect(parsed['pavillion_disk_total_bytes{volume="backups"}']).toBeUndefined();
    expect(parsed['pavillion_backup_last_success_size_bytes']).toBe(99);
  });

  it('answers HEAD with the same headers and no body', async () => {
    await seedHousekeepingData();

    const response = await fetch(`${baseUrl}/metrics`, { method: 'HEAD' });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(METRICS_CONTENT_TYPE);
    expect(await response.text()).toBe('');
  });

  it('rejects methods other than GET and HEAD', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const response = await fetch(`${baseUrl}/metrics`, { method });
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET, HEAD');
    }
  });

  it('sends no CORS headers, so a cross-origin page cannot read it', async () => {
    const response = await fetch(`${baseUrl}/metrics`, { headers: { Origin: 'https://evil.example' } });

    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('serves nothing on any other path', async () => {
    const response = await fetch(`${baseUrl}/`);

    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('pavillion_');
  });

  it('returns a generic 500 with no internal detail when collection fails', async () => {
    const failing = {
      getOperationalMetrics: async () => {
        throw new Error('connect ECONNREFUSED 10.0.0.5:5432 as pavillion_admin');
      },
    } as unknown as HousekeepingInterface;

    const failingServer = new MetricsRoutes(failing, 0).createServer();
    await new Promise<void>((resolve) => failingServer.listen(0, '127.0.0.1', resolve));
    const port = (failingServer.address() as AddressInfo).port;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/metrics`);
      const body = await response.text();

      expect(response.status).toBe(500);
      expect(body).toBe('Internal Server Error\n');
      expect(body).not.toContain('ECONNREFUSED');
      expect(body).not.toContain('pavillion_admin');
    }
    finally {
      await new Promise<void>((resolve) => failingServer.close(() => resolve()));
    }
  });

  it('sets nosniff on every response', async () => {
    // helmet fronts the Express app, not this listener, so the header has to
    // be set here or it is simply absent.
    const ok = await fetch(`${baseUrl}/metrics`);
    const notFound = await fetch(`${baseUrl}/nope`);
    const notAllowed = await fetch(`${baseUrl}/metrics`, { method: 'POST' });

    for (const response of [ok, notFound, notAllowed]) {
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('emits the snapshot key but never the filesystem path', async () => {
    await seedHousekeepingData();

    const body = await (await fetch(`${baseUrl}/metrics`)).text();

    // The snapshot row persists `path` and DiskSnapshot carries it into the
    // web process; the exposition must stop it at the boundary.
    expect(body).toContain('volume="backups"');
    expect(body).not.toContain('/backups');
  });

  it('serves a cached render within the TTL rather than re-querying', async () => {
    let collections = 0;
    const counting = {
      getOperationalMetrics: async () => {
        collections++;
        return { backup: null, backupVolume: null, databaseSizeBytes: 1, mediaVolume: null, queues: null };
      },
    } as unknown as HousekeepingInterface;

    const cachedServer = new MetricsRoutes(counting, 10_000).createServer();
    await new Promise<void>((resolve) => cachedServer.listen(0, '127.0.0.1', resolve));
    const port = (cachedServer.address() as AddressInfo).port;

    try {
      await fetch(`http://127.0.0.1:${port}/metrics`);
      await fetch(`http://127.0.0.1:${port}/metrics`);
      await fetch(`http://127.0.0.1:${port}/metrics`);

      expect(collections).toBe(1);
    }
    finally {
      await new Promise<void>((resolve) => cachedServer.close(() => resolve()));
    }
  });

  it('coalesces concurrent scrapes into a single collection', async () => {
    let collections = 0;
    const slow = {
      getOperationalMetrics: async () => {
        collections++;
        // Long enough that every request below arrives before this resolves.
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { backup: null, backupVolume: null, databaseSizeBytes: 1, mediaVolume: null, queues: null };
      },
    } as unknown as HousekeepingInterface;

    const slowServer = new MetricsRoutes(slow, 10_000).createServer();
    await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const port = (slowServer.address() as AddressInfo).port;

    try {
      const responses = await Promise.all(
        Array.from({ length: 20 }, () => fetch(`http://127.0.0.1:${port}/metrics`)),
      );

      // Caching only the settled value would let all twenty run their own
      // collection — and a collection opens a raw, unpooled PostgreSQL
      // connection, so this is what keeps a scrape loop from exhausting
      // max_connections and starving the main application.
      expect(collections).toBe(1);
      expect(responses.every((response) => response.status === 200)).toBe(true);
    }
    finally {
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }
  });

  it('retries collection after a failure instead of caching the error', async () => {
    let attempts = 0;
    const flaky = {
      getOperationalMetrics: async () => {
        attempts++;
        if (attempts === 1) {
          throw new Error('transient');
        }
        return { backup: null, backupVolume: null, databaseSizeBytes: 7, mediaVolume: null, queues: null };
      },
    } as unknown as HousekeepingInterface;

    const flakyServer = new MetricsRoutes(flaky, 10_000).createServer();
    await new Promise<void>((resolve) => flakyServer.listen(0, '127.0.0.1', resolve));
    const port = (flakyServer.address() as AddressInfo).port;

    try {
      const first = await fetch(`http://127.0.0.1:${port}/metrics`);
      const second = await fetch(`http://127.0.0.1:${port}/metrics`);

      expect(first.status).toBe(500);
      // A cached rejection would keep answering 500 for the whole TTL.
      expect(second.status).toBe(200);
      expect(await second.text()).toContain('pavillion_db_size_bytes 7');
    }
    finally {
      await new Promise<void>((resolve) => flakyServer.close(() => resolve()));
    }
  });
});
