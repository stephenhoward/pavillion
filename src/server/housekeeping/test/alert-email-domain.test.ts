import { describe, it, expect, afterEach } from 'vitest';
import sinon from 'sinon';
import config from 'config';
import fs from 'fs';
import path from 'path';
import { EmailMessage } from '@/server/common/email/message';
import { initI18Next } from '@/server/common/test/lib/i18next';
import BackupFailedEmail from '@/server/housekeeping/model/backup-failed-email';
import DiskCriticalEmail from '@/server/housekeeping/model/disk-critical-email';
import DiskWarningEmail from '@/server/housekeeping/model/disk-warning-email';

initI18Next();

const MODEL_DIR = path.join(path.resolve(), 'src/server/housekeeping/model');
const LOCALES = ['en', 'es', 'fr'];

/** Every administrator alert email that names its instance, keyed by model file. */
const RENDERED_ALERT_EMAILS: Record<string, () => EmailMessage> = {
  'backup-failed-email.ts': () => new BackupFailedEmail('daily', 'backup-2026.sql', 'boom', '2026-09-29', 'admin@example.test'),
  'disk-critical-email.ts': () => new DiskCriticalEmail(96, 95, '96 GB', '100 GB', 'admin@example.test'),
  'disk-warning-email.ts': () => new DiskWarningEmail(85, 80, 95, '85 GB', '100 GB', 'admin@example.test'),
};

/**
 * An administrator may look after several instances, so every alert email has
 * to say which one it is about, in the subject and at the top of the body.
 */
describe('alert emails name their instance', () => {
  const domain = config.get<string>('domain');
  const sandbox = sinon.createSandbox();

  afterEach(() => {
    sandbox.restore();
  });

  describe.each(Object.entries(RENDERED_ALERT_EMAILS))('%s', (_file, build) => {
    it.each(LOCALES)('puts the bracketed domain ahead of the alert text in the %s subject', (locale) => {
      const { subject } = build().buildMessage(locale);
      const bracketed = `[${domain}]`;

      expect(subject).toContain(bracketed);
      expect(subject.slice(0, subject.indexOf(bracketed))).not.toMatch(/\p{L}/u);
    });

    it.each(LOCALES)('names the domain in the first line of the %s plain-text body', (locale) => {
      expect(build().buildMessage(locale).textMessage.split('\n')[0]).toContain(domain);
    });

    it.each(LOCALES)('names the domain in the first paragraph of the %s HTML body', (locale) => {
      const firstParagraph = build().buildMessage(locale).htmlMessage?.match(/<p\b[^>]*>(.*?)<\/p>/s)?.[1];

      expect(firstParagraph).toContain(domain);
    });

    it('takes the domain from configuration', () => {
      const get = sandbox.stub(config, 'get');
      get.callThrough();
      get.withArgs('domain').returns('events.example.test');

      const { subject, textMessage, htmlMessage } = build().buildMessage('en');

      for (const part of [subject, textMessage, htmlMessage]) {
        expect(part).toContain('events.example.test');
        expect(part).not.toContain(domain);
      }
    });
  });

  it('covers every alert email in the housekeeping model folder', () => {
    const alertEmails = fs.readdirSync(MODEL_DIR).filter(file => file.endsWith('-email.ts'));

    expect(alertEmails.sort()).toEqual(Object.keys(RENDERED_ALERT_EMAILS).sort());
  });
});
