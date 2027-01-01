import config from 'config';
import { Sequelize } from 'sequelize-typescript';
import path from 'path';
import fs from 'fs/promises';
import { mkdirSync } from 'fs';
import { v4 as uuidv4 } from 'uuid';
import logger from '@/server/common/helper/logger';
import { assertDisposableTestDatabase } from '@/server/common/helper/test-database';

// The entire `database` config object is handed to Sequelize as-is, so every
// connection setting — dialect, credentials, pool, dialectOptions — is declared
// in config/*.yaml rather than here. See the `database` block in
// config/default.yaml for the pool sizing and PostgreSQL session limits.
const databaseConfig: any = config.get('database');

// A file-backed SQLite database (the e2e lane gives each server process its own
// file) has one writer at a time, unlike ':memory:' where every query shares a
// single handle and silently joins whichever transaction is open. Opt in only
// for that case so dev, integration and production keep their current behavior.
const isFileBackedSqlite = databaseConfig.dialect === 'sqlite'
  && !!databaseConfig.storage
  && databaseConfig.storage !== ':memory:';

// SQLite creates the file but not its directory, and `storage/` is git-ignored,
// so a fresh checkout would otherwise fail to open the database.
if (isFileBackedSqlite) {
  mkdirSync(path.dirname(path.resolve(databaseConfig.storage)), { recursive: true });
}

// How long a connection waits for another writer's lock before erroring.
const SQLITE_BUSY_TIMEOUT_MS = 10000;

const db = new Sequelize(
  isFileBackedSqlite
    // IMMEDIATE takes the write lock at BEGIN, so two transactions cannot
    // deadlock on a lock upgrade (SQLite fails that case without waiting).
    ? { ...databaseConfig, transactionType: 'IMMEDIATE' }
    : databaseConfig,
);

// Tests erase through this connection (force sync, drop, truncate), and DB_*
// variables can point it anywhere. Throwing on import, before anything connects,
// keeps a test file and its teardown hooks from running at all.
if (process.env.NODE_ENV === 'test') {
  assertDisposableTestDatabase(db);
}

if (isFileBackedSqlite) {
  // Sequelize's SQLite path bypasses the afterConnect hook and opens a new
  // connection per transaction, so per-connection settings wrap getConnection.
  const connectionManager: any = db.connectionManager;
  const originalGetConnection = connectionManager.getConnection.bind(connectionManager);
  const configured = new WeakSet<object>();
  let journalModeSet = false;

  const exec = (connection: any, sql: string) => new Promise<void>((resolve, reject) => {
    connection.exec(sql, (err: Error | null) => err ? reject(err) : resolve());
  });

  connectionManager.getConnection = async (options?: object) => {
    const connection = await originalGetConnection(options);
    if (!configured.has(connection)) {
      configured.add(connection);
      connection.configure('busyTimeout', SQLITE_BUSY_TIMEOUT_MS);
      await exec(connection, 'PRAGMA synchronous=OFF');
      if (!journalModeSet) {
        // WAL is persisted in the database file, so once is enough.
        journalModeSet = true;
        await exec(connection, 'PRAGMA journal_mode=WAL');
      }
    }
    return connection;
  };
}

// ISO date pattern for seed data (without timezone suffix)
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/;

/**
 * Find the earliest date in seed data to calculate shift offset.
 * Appends 'Z' to parse naive strings as UTC, preserving the intended time digits.
 */
export const findEarliestDate = (data: unknown): Date | null => {
  let earliest: Date | null = null;

  const scan = (value: unknown): void => {
    if (typeof value === 'string' && ISO_DATE_PATTERN.test(value)) {
      const date = new Date(value + 'Z');
      if (!earliest || date < earliest) {
        earliest = date;
      }
    }
    else if (Array.isArray(value)) {
      value.forEach(scan);
    }
    else if (value && typeof value === 'object') {
      Object.values(value).forEach(scan);
    }
  };

  scan(data);
  return earliest;
};

/**
 * Shift all dates in seed data by offsetDays.
 * Appends 'Z' to parse naive strings as UTC, preserving the intended time digits
 * through the shift operation.
 */
export const shiftDates = (data: unknown, offsetDays: number): unknown => {
  if (typeof data === 'string' && ISO_DATE_PATTERN.test(data)) {
    const date = new Date(data + 'Z');  // Parse as UTC to preserve time digits
    date.setUTCDate(date.getUTCDate() + offsetDays);
    // Return in same format (without Z suffix)
    return date.toISOString().slice(0, -1);
  }
  else if (Array.isArray(data)) {
    return data.map(item => shiftDates(item, offsetDays));
  }
  else if (data && typeof data === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      result[key] = shiftDates(value, offsetDays);
    }
    return result;
  }
  return data;
};

export const seedDB = async () => {
  if ( process.env.NODE_ENV === "development" || process.env.NODE_ENV === "federation" || process.env.NODE_ENV === "e2e" ) {
    const seedPath = path.join(path.resolve(), "layouts/development/db");
    const files = await fs.readdir(seedPath);

    // First pass: load all data and find earliest date
    const allData: { file: string; data: unknown }[] = [];
    let globalEarliest: Date | null = null;

    for (const file of files.sort()) {
      // Skip non-JSON files
      if (!file.endsWith('.json')) {
        continue;
      }
      const content = await fs.readFile(path.join(seedPath, file), 'utf8');
      const data = JSON.parse(content);
      allData.push({ file, data });

      const earliest = findEarliestDate(data);
      if (earliest && (!globalEarliest || earliest < globalEarliest)) {
        globalEarliest = earliest;
      }
    }

    // Calculate offset: shift earliest date to 7 days before today
    // This ensures events are immediately visible in the default 2-week view
    let offsetDays = 0;
    if (globalEarliest) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const targetDate = new Date(today);
      targetDate.setDate(targetDate.getDate() - 7);

      const earliestTime = new Date(globalEarliest);
      earliestTime.setHours(0, 0, 0, 0);

      offsetDays = Math.round((targetDate.getTime() - earliestTime.getTime()) / (1000 * 60 * 60 * 24));
    }

    // Second pass: seed with shifted dates
    for (const { data } of allData) {
      const shiftedData = offsetDays > 0 ? shiftDates(data, offsetDays) : data;
      await seedTable(shiftedData as object);
    }
  }
};

const seedTable = async (data: object) => {

  for (const [modelName, models] of Object.entries(data)) {
    const model = db.models[modelName];
    if ( model ) {
      await model.bulkCreate(models as object[]);
    }
  }
};

/**
 * Copies seed media files to the local storage directory.
 *
 * Reads the media seed data (m_media.json) and copies corresponding
 * image files from layouts/development/media/ into the storage/media/final/
 * directory structure expected by the MediaService.
 *
 * Each media file is placed at: storage/media/final/{calendarId}/{sha256}.{ext}
 */
export const seedMediaFiles = async () => {
  if (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'e2e' && process.env.NODE_ENV !== 'federation') return;

  const mediaSeedPath = path.join(path.resolve(), 'layouts/development/media');
  const mediaDbPath = path.join(path.resolve(), 'layouts/development/db/m_media.json');

  try {
    await fs.access(mediaDbPath);
  }
  catch {
    return;
  }

  const content = await fs.readFile(mediaDbPath, 'utf8');
  const data = JSON.parse(content);
  const mediaRecords = data.MediaEntity || [];

  for (const record of mediaRecords) {
    const ext = path.extname(record.original_filename);
    const storageFilename = `${record.sha256}${ext}`;
    const finalDir = path.join(path.resolve(), 'storage/media/final', record.calendar_id);
    const finalPath = path.join(finalDir, storageFilename);
    const sourcePath = path.join(mediaSeedPath, record.original_filename);

    try {
      await fs.access(sourcePath);
      await fs.mkdir(finalDir, { recursive: true });
      await fs.copyFile(sourcePath, finalPath);
    }
    catch {
      logger.warn({ filename: record.original_filename }, 'seedMediaFiles: source file not found');
    }
  }
};

/**
 * Seeds follow relationships and category mappings between local calendars.
 *
 * Called after backfillCalendarActors so that CalendarActorEntity IDs are
 * available. Looks up actors by actor_uri rather than hard-coding generated
 * UUIDs. Idempotent — skips rows that already exist.
 *
 * Scenario seeded:
 *   test_calendar follows testuser_calendar with auto_repost_originals=true.
 *   Two of testuser_calendar's four categories are pre-mapped to test_calendar
 *   local categories; the other two are left unmapped to exercise the
 *   repost-categories modal.
 *
 * Note: EventObjectEntity records for testuser_calendar events are seeded via
 *   layouts/development/db/xa_event_object.json alongside the events they
 *   reference, keeping all seed data co-located.
 */
export const seedFollowData = async () => {
  if (process.env.NODE_ENV !== 'development') return;

  const domain: string = config.get('domain');

  // Look up the CalendarActorEntity for testuser_calendar (the followed calendar)
  const followedActor = await db.models['CalendarActorEntity'].findOne({
    where: { actor_uri: `https://${domain}/calendars/testuser_calendar` },
  }) as any;

  if (!followedActor) {
    logger.warn('seedFollowData: CalendarActor for testuser_calendar not found, skipping follow seed');
    return;
  }

  // test_calendar (admin) follows testuser_calendar
  const localCalendarId = 'c71f5c9e-7a3d-4e5f-8e1a-66c3612a05f3';   // test_calendar (admin)

  const existingFollow = await db.models['FollowingCalendarEntity'].findOne({
    where: {
      calendar_actor_id: followedActor.id,
      calendar_id: localCalendarId,
    },
  });

  let followId: string;
  if (!existingFollow) {
    followId = uuidv4();
    await db.models['FollowingCalendarEntity'].create({
      id: followId,
      calendar_actor_id: followedActor.id,
      calendar_id: localCalendarId,
      auto_repost_originals: true,
      auto_repost_reposts: false,
    });
  }
  else {
    followId = (existingFollow as any).id;
  }

  // Seed partial category mappings:
  //   testuser_calendar "Music"   → test_calendar "Entertainment"
  //   testuser_calendar "Film"    → test_calendar "Arts"
  //   "Outdoors" and "Food & Drink" intentionally left unmapped
  const mappings = [
    {
      source_category_id: 'd1000001-0000-4000-8000-000000000001',
      source_category_name: 'Music',
      local_category_id: '7ebf16ff-c570-4e5d-ab56-e289693cdb7e', // Entertainment
    },
    {
      source_category_id: 'd1000001-0000-4000-8000-000000000002',
      source_category_name: 'Film',
      local_category_id: 'bd18b4d9-32a5-4c8b-a6e2-0ffd62e5535a', // Arts
    },
  ];

  for (const m of mappings) {
    const exists = await db.models['CalendarCategoryMappingEntity'].findOne({
      where: {
        following_calendar_id: localCalendarId,
        source_calendar_actor_id: followedActor.id,
        source_category_id: m.source_category_id,
      },
    });
    if (!exists) {
      await db.models['CalendarCategoryMappingEntity'].create({
        id: uuidv4(),
        following_calendar_id: localCalendarId,
        source_calendar_actor_id: followedActor.id,
        source_category_id: m.source_category_id,
        source_category_name: m.source_category_name,
        local_category_id: m.local_category_id,
      });
    }
  }

  // --- Multi-hop auto-repost chain fixture ---
  //
  // Seeds a four-calendar chain that exercises PR #184's multi-hop cascade
  // and feed-query SharedEventEntity fix:
  //
  //   chain_a ──► chain_b ──► chain_c
  //                  │
  //                  └──► chain_x
  //
  // Pre-seeded SharedEventEntity rows for chain_a's demo event live in
  // layouts/development/db/xb_shared_event.json so the feed-query fix is
  // visible on boot. Creating a new event on chain_a in the UI exercises
  // the cascade write path through the unified outbox pipeline.
  //
  // Both auto_repost flags are true on every edge: this sidesteps any
  // nuance about whether an intermediate hop's repost is classified as
  // "original" or "repost" at the downstream follower's policy layer.

  const chainActorUris = {
    chain_a: `https://${domain}/calendars/chain_a`,
    chain_b: `https://${domain}/calendars/chain_b`,
    chain_c: `https://${domain}/calendars/chain_c`,
    chain_x: `https://${domain}/calendars/chain_x`,
  };

  const chainCalendarIds = {
    chain_a: 'feed0001-0000-4000-8000-000000000001',
    chain_b: 'feed0001-0000-4000-8000-000000000002',
    chain_c: 'feed0001-0000-4000-8000-000000000003',
    chain_x: 'feed0001-0000-4000-8000-000000000004',
  };

  const chainActors: Record<string, any> = {};
  for (const [label, uri] of Object.entries(chainActorUris)) {
    const actor = await db.models['CalendarActorEntity'].findOne({
      where: { actor_uri: uri },
    });
    if (!actor) {
      logger.warn(
        { actor: label, uri },
        'seedFollowData: chain actor missing, skipping multi-hop chain seed',
      );
      return;
    }
    chainActors[label] = actor;
  }

  // Three edges: B follows A, C follows B, X follows B.
  // calendar_actor_id is the followed calendar's actor; calendar_id is the follower calendar.
  const chainFollows: Array<{ followed: string; follower: string }> = [
    { followed: 'chain_a', follower: 'chain_b' },
    { followed: 'chain_b', follower: 'chain_c' },
    { followed: 'chain_b', follower: 'chain_x' },
  ];

  for (const edge of chainFollows) {
    const followedActorId = (chainActors[edge.followed] as any).id;
    const followerCalendarId = chainCalendarIds[edge.follower as keyof typeof chainCalendarIds];

    const existing = await db.models['FollowingCalendarEntity'].findOne({
      where: {
        calendar_actor_id: followedActorId,
        calendar_id: followerCalendarId,
      },
    });

    if (!existing) {
      await db.models['FollowingCalendarEntity'].create({
        id: uuidv4(),
        calendar_actor_id: followedActorId,
        calendar_id: followerCalendarId,
        auto_repost_originals: true,
        auto_repost_reposts: true,
      });
    }
  }

  // --- EventObjectEntity for chain_a's demo event ---
  //
  // This row is load-bearing: PR #184's checkAndPerformAutoRepost loop guard
  // returns early when no EventObjectEntity exists for a local event, which
  // would silently skip the cascade. It must live in seedFollowData() rather
  // than a JSON seed file because its ap_id and attributed_to fields embed
  // the runtime domain from config — hardcoding a fixed domain would break
  // the fixture on any instance whose local.yaml uses a different domain.

  const chainAEventId = 'feed0005-0000-4000-8000-000000000001';
  const chainAActorUri = chainActorUris.chain_a;
  const chainAEventApId = `${chainAActorUri}/events/${chainAEventId}`;

  await db.models['EventObjectEntity'].findOrCreate({
    where: { event_id: chainAEventId },
    defaults: {
      id: 'feed0008-0000-4000-8000-000000000001',
      event_id: chainAEventId,
      ap_id: chainAEventApId,
      attributed_to: chainAActorUri,
      source_categories: null,
    },
  });
};

export default db;
