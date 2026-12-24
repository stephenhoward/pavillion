import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import sinon from 'sinon';

/**
 * The logger module is mocked wholesale because pino is silent under test;
 * recording the calls is the only way to read what a failure would have written.
 */
const { logCalls } = vi.hoisted(() => ({ logCalls: [] as unknown[][] }));

vi.mock('@/server/common/helper/logger', () => {
  const record = (level: string) => (...args: unknown[]) => { logCalls.push([level, ...args]); };
  const stub: Record<string, unknown> = {
    trace: record('trace'),
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    fatal: record('fatal'),
    level: 'silent',
  };
  stub.child = () => stub;
  return { createLogger: () => stub, default: stub };
});

import { OffsiteCopyStateEntity } from '@/server/housekeeping/entity/offsite-copy-state';
import OffsiteCopyStateService from '@/server/housekeeping/service/offsite-copy-state';

/** A database error carrying everything the log must never repeat. */
function leakyError(): Error {
  const sql = 'INSERT INTO "backup_offsite_copy_state" VALUES (community-backups, s3.example.com, AKIAEXAMPLEACCESSKEY)';
  return Object.assign(new Error(sql), { name: 'SequelizeDatabaseError', sql });
}

describe('OffsiteCopyStateService', () => {
  const sandbox = sinon.createSandbox();
  let service: OffsiteCopyStateService;

  beforeEach(() => {
    logCalls.length = 0;
    service = new OffsiteCopyStateService();
  });

  afterEach(() => {
    sandbox.restore();
  });

  const writes: [string, () => Promise<void>][] = [
    ['recordConfigured', () => service.recordConfigured(true)],
    ['recordSuccess', () => service.recordSuccess(new Date('2026-11-10T02:00:00Z'))],
  ];

  it.each(writes)('%s should resolve and log only the error name when the database fails', async (_name, write) => {
    const upsert = sandbox.stub(OffsiteCopyStateEntity, 'upsert').rejects(leakyError());

    await expect(write()).resolves.toBeUndefined();

    expect(upsert.calledOnce).toBe(true);
    // Exact equality: any extra field, the raw error included, fails here.
    expect(logCalls).toEqual([
      ['warn', { errorName: 'SequelizeDatabaseError' }, 'Off-host copy state not recorded'],
    ]);
  });

  it('getState should let a database error reach the caller', async () => {
    const error = leakyError();
    sandbox.stub(OffsiteCopyStateEntity, 'findByPk').rejects(error);

    await expect(service.getState()).rejects.toBe(error);
  });
});
