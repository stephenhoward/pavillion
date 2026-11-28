import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { DISK_ALERT_GUIDE_URL } from '@/server/housekeeping/model/disk-alert-guide-url';
import { LIKELIHOOD_WORDS, findLikelihoodWord } from '@/server/housekeeping/test/disk-alert-wording';

const GUIDE_PATH = path.resolve('docs/guides/instance-administrators/monitoring-and-logs.md');
const HEADING = '## When the disk alert arrives';

/** The guide's level-two headings, in order. */
function levelTwoHeadings(guide: string): string[] {
  return guide.split('\n').filter(line => line.startsWith('## '));
}

/** The section's text, from its heading up to the next level-two heading. */
function section(guide: string, heading: string): string {
  const lines = guide.split('\n');
  const start = lines.indexOf(heading);
  if (start === -1) {
    return '';
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => line.startsWith('## '));
  return [heading, ...(end === -1 ? rest : rest.slice(0, end))].join('\n');
}

/**
 * The operator guide section the disk alert emails and bin/deploy.sh link to:
 * it exists under the anchor the link names, and it never says or implies
 * which cause of a full disk is likely.
 */
describe('disk alert guide section', () => {
  const guide = fs.readFileSync(GUIDE_PATH, 'utf8');

  it('has the heading whose anchor the alert link names, directly before Still to come', () => {
    const headings = levelTwoHeadings(guide);
    const index = headings.indexOf(HEADING);

    expect(index).not.toBe(-1);
    expect(headings[index + 1]).toBe('## Still to come');
    const slug = HEADING.slice(3).toLowerCase().replace(/\s+/g, '-');
    expect(DISK_ALERT_GUIDE_URL.endsWith(`#${slug}`)).toBe(true);
  });

  it('names every command never to run and every data volume', () => {
    const text = section(guide, HEADING);
    const neverRun = [
      'docker volume prune',
      'docker volume prune -a',
      'docker system prune --volumes',
      'docker compose down -v',
    ];
    const volumes = [
      'pavillion-db',
      'pavillion-media',
      'pavillion-backups',
      'pavillion-caddy-data',
      'pavillion-caddy-config',
    ];

    for (const name of [...neverRun, ...volumes]) {
      expect(text, name).toContain(`\`${name}\``);
    }
  });

  it('names no likelihood word anywhere in the section', () => {
    const text = section(guide, HEADING);

    expect(text.length).toBeGreaterThan(HEADING.length);
    expect(findLikelihoodWord(text, LIKELIHOOD_WORDS.en)).toBeNull();
  });
});
