import { describe, it, expect } from 'vitest';
import pino from 'pino';
import { Writable } from 'node:stream';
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

  it('matches pino for plain errors', () => {
    const err = Object.assign(new Error('boom'), { custom: 'x' });
    expect(serializeError(err)).toEqual(pino.stdSerializers.err(err));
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
});
