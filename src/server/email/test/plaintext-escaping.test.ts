import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import i18next from 'i18next';
import { initI18Next } from '@/server/common/test/lib/i18next';
import { compileTemplate } from '@/server/common/email/message';
import DiskWarningEmail from '@/server/housekeeping/model/disk-warning-email';

initI18Next();

const ROOT = path.resolve();
const SERVER = path.join(ROOT, 'src/server');
const LANGUAGES = ['en', 'es', 'fr'];
const ENTITY = /&(#x?[0-9a-f]+|amp|lt|gt|quot);/i;

/** Every email template as { domain, file }, across all domains. */
function templates(suffix: string): { domain: string; file: string }[] {
  return fs.readdirSync(SERVER, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && fs.existsSync(path.join(SERVER, entry.name, 'templates')))
    .flatMap(entry => fs.readdirSync(path.join(SERVER, entry.name, 'templates'))
      .filter(file => file.endsWith(suffix))
      .map(file => ({ domain: entry.name, file })));
}

/** The i18n namespace a template's translations live in: its name, with or without `_email`. */
function namespaceFor(file: string): string {
  const base = file.replace(/\.text\.hbs$/, '').replace(/-/g, '_');
  const has = (ns: string) => fs.existsSync(path.join(SERVER, 'locales/en', `${ns}.json`));
  const found = [base, `${base}_email`].find(has);
  if (!found) {
    throw new Error(`No locale namespace found for template ${file}`);
  }
  return found;
}

describe('plain-text email escaping', () => {
  it('finds the templates it sweeps', () => {
    expect(templates('.text.hbs').length).toBeGreaterThan(10);
  });

  it.each(templates('.hbs'))('$domain/$file never uses a triple-brace expression', ({ domain, file }) => {
    const source = fs.readFileSync(path.join(SERVER, domain, 'templates', file), 'utf8');

    expect(source).not.toContain('{{{');
  });

  describe.each(templates('.text.hbs'))('$domain/$file', ({ domain, file }) => {
    it.each(LANGUAGES)('renders without HTML entities in %s', (language) => {
      i18next.setDefaultNamespace(namespaceFor(file));
      const render = compileTemplate(path.join('src/server', domain), file);

      expect(render({ language })).not.toMatch(ENTITY);
    });
  });

  it.each(LANGUAGES)('keeps a hostile value literal in text and escaped in HTML (%s)', (language) => {
    const hostile = 'Fall & Co <Events>\'s';
    const message = new DiskWarningEmail(85, 80, 90, hostile, '1 GB', 'admin@example.test').buildMessage(language);

    expect(message.textMessage).toContain(hostile);
    expect(message.htmlMessage).toContain('Fall &amp; Co &lt;Events&gt;&#x27;s');
    expect(message.htmlMessage).not.toContain('<Events>');
  });
});
