import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import pino from 'pino';
import { Writable } from 'node:stream';

const lines: string[] = [];

vi.mock('@/server/common/helper/logger', async () => {
  const { logSerializers } = await import('@/server/common/helper/log-serializers');
  const stream = new Writable({ write(chunk, _e, cb) { lines.push(chunk.toString()); cb(); } });
  return { default: pino({ serializers: logSerializers, level: 'debug' }, stream) };
});

import { globalErrorHandler } from '@/server/common/middleware/error-handler';

function buildApp() {
  const app = express();
  const router = express.Router();
  router.use(express.json({ limit: '1kb' }));
  router.post('/invitations/:code', (_req, res) => { res.json({ ok: true }); });
  router.post('/boom', () => { throw new Error('plain failure'); });
  app.use('/api/v1', router);
  app.get(['/api/public/v1/reports/verify/:token', '/auth/apply/confirm/:token'], () => {
    throw new Error('plain failure');
  });
  app.use(globalErrorHandler);
  return app;
}

const parsed = () => lines.map(l => JSON.parse(l));

describe('globalErrorHandler logging', () => {
  beforeEach(() => { lines.length = 0; });

  it('logs malformed JSON at warn without body text or path code', async () => {
    const res = await request(buildApp())
      .post('/api/v1/invitations/SENTINELCODE')
      .set('Content-Type', 'application/json')
      .send('{"password":"SENTINEL-pw"');
    expect(res.status).toBe(400);
    expect(parsed()).toHaveLength(1);
    expect(parsed()[0].level).toBe(40);
    const out = lines.join('');
    expect(out).not.toContain('SENTINEL-pw');
    expect(out).not.toContain('SENTINELCODE');
    expect(out).toContain('entity.parse.failed');
    expect(out).toContain('/api/v1/invitations/[redacted]');
  });

  it('does not leak a short non-JSON body through the message', async () => {
    const res = await request(buildApp())
      .post('/api/v1/invitations/SENTINELCODE')
      .set('Content-Type', 'application/json')
      .send('SENTINEL-pw');
    expect(res.status).toBe(400);
    const out = lines.join('');
    expect(out).not.toContain('SENTINEL-pw');
    expect(out).not.toContain('SENTINELCODE');
    expect(parsed()[0].level).toBe(40);
  });

  it('logs an unrelated thrown error at error with message and stack', async () => {
    const res = await request(buildApp()).post('/api/v1/boom').send({});
    expect(res.status).toBe(500);
    const entry = parsed()[0];
    expect(entry.level).toBe(50);
    expect(entry.err.message).toBe('plain failure');
    expect(entry.err.stack).toContain('plain failure');
    expect(entry.context).toContain('/api/v1/boom');
  });

  for (const prefix of ['/api/public/v1/reports/verify/', '/auth/apply/confirm/']) {
    it(`redacts the token after ${prefix} when the error goes through logError`, async () => {
      const res = await request(buildApp()).get(`${prefix}SENTINELTOKEN`);
      expect(res.status).toBe(500);
      const entry = parsed()[0];
      expect(entry.level).toBe(50);
      expect(entry.err.message).toBe('plain failure');
      expect(entry.context).toBe(`Unhandled error in GET ${prefix}[redacted]`);
      expect(lines.join('')).not.toContain('SENTINELTOKEN');
    });
  }

  it('logs an over-limit body as 413 at warn', async () => {
    const res = await request(buildApp())
      .post('/api/v1/invitations/SENTINELCODE')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ password: 'x'.repeat(5000) }));
    expect(res.status).toBe(413);
    expect(parsed()[0].level).toBe(40);
    expect(lines.join('')).toContain('entity.too.large');
    expect(lines.join('')).not.toContain('SENTINELCODE');
  });
});
