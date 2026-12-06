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

/** The text of a level-three subsection, from its heading up to the next heading of level three or above. */
function subsection(text: string, heading: string): string {
  const lines = text.split('\n');
  const start = lines.indexOf(heading);
  if (start === -1) {
    return '';
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => line.startsWith('## ') || line.startsWith('### '));
  return [heading, ...(end === -1 ? rest : rest.slice(0, end))].join('\n');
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
 * it exists under the anchor the link names, and a tripwire of likelihood
 * words (see disk-alert-wording.ts) flags copy that ranks the causes of a
 * full disk. The tripwire does not define the rule; review does.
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

  it('names every command never to run in step 4, and every data volume', () => {
    const text = section(guide, HEADING);
    const neverRun = [
      'docker volume prune',
      'docker volume prune -a',
      'docker system prune --volumes',
      'docker compose down -v',
      'docker volume rm',
    ];
    const volumes = [
      'pavillion-db',
      'pavillion-media',
      'pavillion-backups',
      'pavillion-caddy-data',
      'pavillion-caddy-config',
    ];

    const neverRunText = subsection(text, '### 4. Commands never to run');

    expect(neverRunText.length).toBeGreaterThan(0);
    for (const name of neverRun) {
      expect(neverRunText, name).toContain(`\`${name}\``);
    }
    for (const name of volumes) {
      expect(text, name).toContain(`\`${name}\``);
    }
  });

  it('is linked, by anchor, from the upgrading guide', () => {
    const upgrading = fs.readFileSync(path.resolve('docs/upgrading.md'), 'utf8');

    expect(upgrading).toContain('monitoring-and-logs.md#when-the-disk-alert-arrives');
  });

  it('names no likelihood word anywhere in the section', () => {
    const text = section(guide, HEADING);

    expect(text.length).toBeGreaterThan(HEADING.length);
    expect(findLikelihoodWord(text, LIKELIHOOD_WORDS.en)).toBeNull();
  });
});
