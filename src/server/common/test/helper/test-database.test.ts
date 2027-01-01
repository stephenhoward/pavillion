import { describe, it, expect } from 'vitest';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { Sequelize, type Options } from 'sequelize';

import { assertDisposableTestDatabase } from '@/server/common/helper/test-database';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

/** Instances here never connect: construction alone opens nothing. */
const instance = (options: Options) => new Sequelize({ logging: false, ...options });
const postgres = (options: Options) => instance({ dialect: 'postgres', ...options });
const sqlite = (options: Options) => instance({ dialect: 'sqlite', ...options });

describe('assertDisposableTestDatabase', () => {
  it.each([
    ['a development database name', postgres({ database: 'pavillion', host: 'localhost' })],
    ['an unset database name', postgres({ host: 'localhost' })],
    ['an empty database name', postgres({ database: '', host: 'localhost' })],
    ['a test database on another host', postgres({ database: 'x_test', host: 'db' })],
    ['a SQLite file', sqlite({ storage: '/tmp/x_test' })],
    ['SQLite with null storage', sqlite({ storage: null as unknown as string })],
  ])('refuses %s', (_label, sequelize) => {
    expect(() => assertDisposableTestDatabase(sequelize)).toThrow('is not a test database');
  });

  it.each([
    ['in-memory SQLite', sqlite({ storage: ':memory:' })],
    ['in-memory SQLite with a non-test name', sqlite({ storage: ':memory:', database: 'pavillion' })],
    ['a test database on localhost', postgres({ database: 'x_test', host: 'localhost' })],
    ['a test database on 127.0.0.1', postgres({ database: 'x_test', host: '127.0.0.1' })],
    ['a test database on ::1', postgres({ database: 'x_test', host: '::1' })],
    ['a test database with no host set', postgres({ database: 'x_test' })],
  ])('accepts %s', (_label, sequelize) => {
    expect(() => assertDisposableTestDatabase(sequelize)).not.toThrow();
  });
});

/**
 * Imports db.ts in a fresh Node process, so the refusal is exercised on the real
 * path from environment variables through config to the instance. Inherited
 * DB_* variables are dropped so that only the given ones apply.
 */
function importDb(env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('DB_')),
  );

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/common/entity/db.ts'], {
      cwd: REPO_ROOT,
      env: { ...inherited, ...env },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

describe('importing db.ts', () => {
  // Nothing listens on port 1: these processes must never reach a database.
  const developmentDatabase = {
    DB_DIALECT: 'postgres',
    DB_NAME: 'pavillion',
    DB_HOST: '127.0.0.1',
    DB_PORT: '1',
  };

  it('fails under NODE_ENV=test when DB_* names a development database', async () => {
    const { code, stderr } = await importDb({ NODE_ENV: 'test', ...developmentDatabase });

    expect(code).not.toBe(0);
    expect(stderr).toContain('is not a test database');
  }, 30000);

  it('succeeds under NODE_ENV=test with the default configuration', async () => {
    const { code, stderr } = await importDb({ NODE_ENV: 'test' });

    expect(code, stderr).toBe(0);
  }, 30000);

  it('leaves other environments free to use that database', async () => {
    const { code, stderr } = await importDb({ NODE_ENV: 'development', ...developmentDatabase });

    expect(code, stderr).toBe(0);
  }, 30000);
});
