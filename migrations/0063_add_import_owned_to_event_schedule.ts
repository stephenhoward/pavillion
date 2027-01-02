import { Sequelize, DataTypes, QueryTypes } from 'sequelize';
import { DateTime } from 'luxon';
import {
  addColumnIfNotExists,
  removeColumnIfExists,
} from '../src/server/common/migrations/helpers.js';

/**
 * Add `import_owned` to event_schedule, mark the cancellation rows earlier feed
 * imports wrote, and rewrite those rows as UTC instants (DEC-023 rule 3).
 *
 * The import used to store a feed's EXDATEs as wall-clock digits in the feed's
 * zone, while an owner's cancellations are always written as UTC. So a one-off
 * exclusion in any other zone, on an event with an import origin, is taken to be
 * a feed row. The backfill is conservative because a wrong mark lets a later
 * sync delete an owner's cancellation, while a missed row costs only a stale
 * feed cancellation. It leaves unmarked and unrewritten:
 *
 *   - A row in a UTC feed. Nothing tells it from an owner's row, so it is
 *     treated as one: kept, never duplicated, and not removed if the feed later
 *     drops that EXDATE. This miss is accepted.
 *   - A row that cannot be converted, because its zone is unknown or its UTC
 *     instant is outside years 1 to 9999. It is logged by row id only.
 *   - A row at the same instant as another exclusion on its event. The other
 *     row already hides that date.
 *
 * One wrong mark is also accepted. EventService.updateRemoteEvent stores the
 * payload's zone on the exclusion rows of an event owned here, so a remote
 * editor's cancellation on an imported event can have a non-UTC zone. Such a row
 * cannot be told from a feed row and is marked as one.
 *
 * A database error is not caught: the runner wraps `up` in one transaction, so
 * the error must reach it for the whole migration to roll back.
 *
 * No row is deleted and no instant changes. `down` drops the column and leaves
 * the rewritten rows in UTC, the form DEC-023 rule 3 requires anyway.
 */

/** Events read per backfill batch. */
const BATCH_SIZE = 500;

/** Lower-cased zone names that mean UTC. A null or empty zone also reads as UTC. */
const UTC_ALIASES = ['utc', 'etc/utc', 'gmt', 'etc/gmt'];

type ExclusionRow = {
  id: string;
  timezone: string | null;
  start_date: string | Date | null;
  end_date: string | Date | null;
  frequency: string | null;
};

function isUtc(timezone: string | null): boolean {
  return !timezone || UTC_ALIASES.includes(timezone.toLowerCase());
}

/** The import writes one-off rows with a start only, in the feed's zone. */
function isFeedRow(row: ExclusionRow): boolean {
  return !isUtc(row.timezone) && row.start_date !== null && row.end_date === null && !row.frequency;
}

/**
 * The instant a row stands for, or null when its zone or date is unreadable or
 * its UTC year is outside 1 to 9999 (PostgreSQL rejects year 0 as written here).
 * Reads the stored UTC digits as wall time in the row's zone, exactly as
 * EventScheduleEntity.toModel does, so a date in a DST gap keeps its instant.
 */
function instantOf(row: ExclusionRow): Date | null {
  if (row.start_date === null) {
    return null;
  }
  // SQLite returns a date as text, PostgreSQL as a Date. `new Date(text)` would
  // read year 1 in SQLite's format as 2001.
  const stored = typeof row.start_date === 'string'
    ? DateTime.fromSQL(row.start_date, { zone: 'utc' })
    : DateTime.fromJSDate(row.start_date, { zone: 'utc' });
  if (!stored.isValid) {
    return null;
  }
  const local = DateTime.fromObject(stored.toObject(), { zone: isUtc(row.timezone) ? 'utc' : row.timezone! });
  const year = local.toUTC().year;
  return local.isValid && year >= 1 && year <= 9999 ? local.toJSDate() : null;
}

/**
 * An instant as UTC text. Sequelize writes a Date in the process's zone, which
 * can push an instant early in year 1 into year 0 and drops an offset's seconds.
 */
function toUtcText(instant: Date): string {
  return DateTime.fromJSDate(instant, { zone: 'utc' }).toFormat('yyyy-MM-dd HH:mm:ss.SSS ZZ');
}

/** Marks and rewrites one event's feed rows, in id order. */
async function backfillEvent(sequelize: Sequelize, eventId: string): Promise<void> {
  const rows: ExclusionRow[] = await sequelize.query(
    `SELECT id, timezone, start_date, end_date, frequency
       FROM event_schedule
      WHERE event_id = :eventId AND is_exclusion = :isExclusion
      ORDER BY id`,
    { replacements: { eventId, isExclusion: true }, type: QueryTypes.SELECT },
  );

  // Every other row's instant is taken first, so a feed row never wins over one.
  const taken = new Set(
    rows.filter(row => !isFeedRow(row)).map(row => instantOf(row)?.getTime()),
  );

  for (const row of rows.filter(isFeedRow)) {
    const instant = instantOf(row);
    if (instant === null) {
      console.warn(`[migration 0063] Could not convert event_schedule row ${row.id} to UTC, leaving it as it is`);
      continue;
    }
    if (taken.has(instant.getTime())) {
      continue;
    }
    await sequelize.query(
      'UPDATE event_schedule SET import_owned = :importOwned, timezone = :timezone, start_date = :startDate WHERE id = :id',
      { replacements: { importOwned: true, timezone: 'UTC', startDate: toUtcText(instant), id: row.id } },
    );
    taken.add(instant.getTime());
  }
}

export default {
  async up({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await addColumnIfNotExists(queryInterface, 'event_schedule', 'import_owned', {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    });

    // Keyset paging on event_id, which is unique in event_import_origin.
    let after: string | null = null;
    for (;;) {
      const events: { event_id: string }[] = await sequelize.query(
        `SELECT o.event_id
           FROM event_import_origin o
          WHERE EXISTS (
                  SELECT 1 FROM event_schedule s
                   WHERE s.event_id = o.event_id
                     AND s.is_exclusion = :isExclusion
                     AND LOWER(s.timezone) NOT IN (:utcAliases)
                )
            ${after === null ? '' : 'AND o.event_id > :after'}
          ORDER BY o.event_id
          LIMIT :limit`,
        {
          replacements: { isExclusion: true, utcAliases: UTC_ALIASES, after, limit: BATCH_SIZE },
          type: QueryTypes.SELECT,
        },
      );

      for (const { event_id: eventId } of events) {
        await backfillEvent(sequelize, eventId);
      }

      if (events.length < BATCH_SIZE) {
        break;
      }
      after = events[events.length - 1].event_id;
    }
  },

  async down({ context: sequelize }: { context: Sequelize }) {
    const queryInterface = sequelize.getQueryInterface();

    await removeColumnIfExists(queryInterface, 'event_schedule', 'import_owned');
  },
};
