import { describe, it, expect } from 'vitest';
import pino from 'pino';
import { Writable } from 'node:stream';
import { DatabaseError as PgDatabaseError } from 'pg';
import { DatabaseError, UniqueConstraintError, ValidationErrorItem } from 'sequelize';
import {
  serializeError,
  safeErrorMessage,
  isDatabaseError,
  logSerializers,
} from '@/server/common/helper/log-serializers';
import logger from '@/server/common/helper/logger';

const SENTINEL = 'leak@example.com';

function driverError(overrides: Record<string, unknown> = {}, message?: string): Error {
  return Object.assign(
    new Error(message ?? 'duplicate key value violates unique constraint "account_email_key"'),
    {
      code: '23505',
      detail: `Key (email)=(${SENTINEL}) already exists.`,
      constraint: 'account_email_key',
      table: 'account',
      sql: `INSERT INTO account (email) VALUES ('${SENTINEL}')`,
      parameters: [SENTINEL],
      ...overrides,
    },
  );
}

function uniqueError(): UniqueConstraintError {
  const item = new ValidationErrorItem(
    'email must be unique', 'unique violation', 'email', SENTINEL,
    { email: SENTINEL } as any, 'not_unique',
  );
  return new UniqueConstraintError({
    message: 'Validation error',
    errors: [item],
    parent: driverError() as any,
    fields: { email: SENTINEL },
  });
}

function dataError(): DatabaseError {
  return new DatabaseError(driverError(
    { code: '22P02', constraint: undefined, table: undefined },
    `invalid input syntax for type uuid: "${SENTINEL}"`,
  ) as any);
}

function pgError(): Error {
  return Object.assign(
    new PgDatabaseError('duplicate key value violates unique constraint "job_pkey"', 10, 'error'),
    {
      severity: 'ERROR',
      code: '23505',
      detail: `Key (email)=(${SENTINEL}) already exists.`,
      where: `WHERE_MARK ${SENTINEL}`,
      internalQuery: 'INTERNAL_QUERY_MARK',
      constraint: 'job_pkey',
      table: 'job',
      schema: 'pgboss',
    },
  );
}

function pgBossEmitted(): Record<string, any> {
  const e = pgError();
  return { ...e, message: e.message, stack: e.stack };
}

const MARKERS = [SENTINEL, 'WHERE_MARK', 'INTERNAL_QUERY_MARK'];

describe('log serializers', () => {
  it('strips values from a unique violation but keeps diagnostics', () => {
    const out = serializeError(uniqueError()) as Record<string, any>;
    const json = JSON.stringify(out);
    expect(json).not.toContain(SENTINEL);
    for (const key of ['sql', 'parameters', 'original', 'parent']) {
      expect(out).not.toHaveProperty(key);
    }
    expect(out.name).toBe('SequelizeUniqueConstraintError');
    expect(out.code).toBe('23505');
    expect(out.constraint).toBe('account_email_key');
    expect(out.table).toBe('account');
    expect(out.fields).toEqual(['email']);
    expect(out.validation[0].path).toBe('email');
    expect(out.stack).toMatch(/\n\s+at /);
  });

  it('replaces the message of a data error', () => {
    const out = serializeError(dataError()) as Record<string, any>;
    expect(out.message).not.toContain(SENTINEL);
    expect(out.stack).not.toContain(SENTINEL);
    expect(out.message).toContain('22P02');
  });

  it('keeps the message of a schema error', () => {
    const err = new DatabaseError(driverError({ code: '42703' }, 'column "foo" does not exist') as any);
    expect(safeErrorMessage(err)).toBe('column "foo" does not exist');
  });

  it('keeps diagnostic fields of a plain error and drops everything else', () => {
    const err = Object.assign(new Error('boom'), {
      custom: 'x',
      body: 'raw request text',
      code: 'EPIPE',
      status: 400,
      statusCode: {} as any,
      errno: {} as any,
    });
    const out = serializeError(err) as Record<string, any>;
    expect(out.type).toBe('Error');
    expect(out.message).toBe('boom');
    expect(out.stack).toContain('boom');
    expect(out.code).toBe('EPIPE');
    expect(out.status).toBe(400);
    expect(out).not.toHaveProperty('custom');
    expect(out).not.toHaveProperty('body');
    expect(out).not.toHaveProperty('statusCode');
    expect(out).not.toHaveProperty('errno');
  });

  it('drops axios-style config, request and response', () => {
    const err = Object.assign(new Error('Request failed'), {
      config: { data: 'SECRET' }, request: {}, response: { data: 'SECRET' },
    });
    expect(JSON.stringify(serializeError(err))).not.toContain('SECRET');
  });

  it('serializes a plain cause recursively through the allowlist', () => {
    const cause = Object.assign(new Error('inner'), { body: 'SECRET', code: 'E1' });
    const out = serializeError(new Error('outer', { cause })) as Record<string, any>;
    expect(out.cause.message).toBe('inner');
    expect(out.cause.code).toBe('E1');
    expect(JSON.stringify(out)).not.toContain('SECRET');
  });

  it('logs the inner errors of an AggregateError through the allowlist', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED ::1:443'), {
      code: 'ECONNREFUSED',
      config: { body: SENTINEL },
    });
    const out = serializeError(new AggregateError([refused, dataError()])) as Record<string, any>;
    expect(out.aggregateErrors).toHaveLength(2);
    expect(out.aggregateErrors[0].message).toBe('connect ECONNREFUSED ::1:443');
    expect(out.aggregateErrors[0].code).toBe('ECONNREFUSED');
    expect(out.aggregateErrors[0]).not.toHaveProperty('config');
    expect(out.aggregateErrors[1].code).toBe('22P02');
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('drops entries of an errors list that are not errors', () => {
    const err = Object.assign(new Error('wrap'), { errors: [SENTINEL, { value: SENTINEL }] });
    expect(JSON.stringify(serializeError(err))).not.toContain(SENTINEL);
  });

  it('returns non-errors unchanged', () => {
    const obj = { a: 1 };
    expect(serializeError('text')).toBe('text');
    expect(serializeError(obj)).toBe(obj);
  });

  it('detects database errors', () => {
    expect(isDatabaseError(new Error('x'))).toBe(false);
    expect(isDatabaseError(dataError())).toBe(true);
    expect(isDatabaseError(driverError())).toBe(true);
  });

  it('scrubs a database error wrapped as a cause', () => {
    const out = serializeError(new Error('wrap', { cause: dataError() })) as Record<string, any>;
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
    expect(out.message).toBe('wrap');
  });

  it('emits no sentinel end to end', () => {
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _e, cb) { lines.push(chunk.toString()); cb(); } });
    pino({ serializers: logSerializers }, stream).error({ err: uniqueError() }, 'x');
    expect(lines.join('')).not.toContain(SENTINEL);
  });

  it('is wired into the shared logger', () => {
    expect((logger as any)[pino.symbols.serializersSym].err).toBe(serializeError);
  });

  describe('raw pg driver errors', () => {
    it('detects pg errors and pg-boss emitted plain objects', () => {
      expect(isDatabaseError(pgError())).toBe(true);
      expect(isDatabaseError(pgBossEmitted())).toBe(true);
    });

    it('does not classify system or non-SQLSTATE errors as database errors', () => {
      expect(isDatabaseError(Object.assign(new Error('x'), { code: 'EPIPE', errno: -32, syscall: 'write' }))).toBe(false);
      expect(isDatabaseError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBe(false);
      expect(isDatabaseError(Object.assign(new Error('x'), { severity: 'ERROR', code: 'card_declined' }))).toBe(false);
    });

    for (const [label, make] of [['pg error', pgError], ['pg-boss emitted object', pgBossEmitted]] as const) {
      it(`scrubs a ${label} but keeps diagnostics`, () => {
        const out = serializeError(make()) as Record<string, any>;
        const json = JSON.stringify(out);
        for (const marker of MARKERS) {
          expect(json).not.toContain(marker);
        }
        for (const key of ['detail', 'where', 'internalQuery', 'severity']) {
          expect(out).not.toHaveProperty(key);
        }
        expect(out.code).toBe('23505');
        expect(out.constraint).toBe('job_pkey');
        expect(out.table).toBe('job');
        expect(out.schema).toBe('pgboss');
        expect(out.message).toContain('23505');
        expect(out.stack).toMatch(/\n\s+at /);
      });
    }

    it('keeps the message of a schema-class pg error', () => {
      const err = Object.assign(pgError(), { code: '42P01', message: 'relation "pgboss.job" does not exist' });
      expect(safeErrorMessage(err)).toBe('relation "pgboss.job" does not exist');
    });

    it('emits no markers end to end', () => {
      const lines: string[] = [];
      const stream = new Writable({ write(chunk, _e, cb) { lines.push(chunk.toString()); cb(); } });
      const log = pino({ serializers: logSerializers }, stream);
      log.error({ err: pgError() }, 'x');
      log.error({ error: pgBossEmitted() }, 'x');
      const out = lines.join('');
      for (const marker of MARKERS) {
        expect(out).not.toContain(marker);
      }
    });
  });
});
