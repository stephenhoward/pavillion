import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { renderGuidePolicy, runCli } from '@/server/housekeeping/test/helpers/guide-policy';

const POLICY_BLOCK = [
  '```json',
  '{',
  '  "Version": "2012-10-17",',
  '  "Statement": [',
  '    {',
  '      "Effect": "Allow",',
  '      "Action": "s3:PutObject",',
  '      "Resource": "arn:aws:s3:::<bucket>/pavillion-backups/*"',
  '    }',
  '  ]',
  '}',
  '```',
].join('\n');

/** A guide with the write-only key heading followed by the given body. */
function guideWith(body: string): string {
  return ['# Backups', '', '### A write-only key', '', 'Attach this policy:', '', body, ''].join('\n');
}

describe('renderGuidePolicy', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-policy-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Writes a fixture guide and returns its path. */
  function fixture(content: string): string {
    const file = path.join(dir, 'backups.md');
    fs.writeFileSync(file, content);
    return file;
  }

  it('should throw when the guide has no write-only key heading', () => {
    const guide = fixture(['# Backups', '', '### Some other key', '', POLICY_BLOCK].join('\n'));

    expect(() => renderGuidePolicy('bucket', 'pavillion-backups/', guide)).toThrow(/A write-only key/);
  });

  it('should throw when the section has no json block before the next heading', () => {
    const guide = fixture(guideWith(['No policy here.', '', '### Set the variables', '', POLICY_BLOCK].join('\n')));

    expect(() => renderGuidePolicy('bucket', 'pavillion-backups/', guide)).toThrow(/json block/);
  });

  it('should throw when the Resource does not contain pavillion-backups/', () => {
    const guide = fixture(guideWith(POLICY_BLOCK.replace('pavillion-backups/', 'other/')));

    expect(() => renderGuidePolicy('bucket', 'pavillion-backups/', guide)).toThrow(/pavillion-backups\//);
  });

  it('should substitute the bucket name for <bucket>', () => {
    const guide = fixture(guideWith(POLICY_BLOCK));

    const policy = renderGuidePolicy('riverbend-backups', 'pavillion-backups/', guide);

    expect(policy.Statement[0].Resource).toBe('arn:aws:s3:::riverbend-backups/pavillion-backups/*');
    expect(JSON.stringify(policy)).not.toContain('<bucket>');
  });

  it('should substitute the given prefix for pavillion-backups/ in the Resource', () => {
    const guide = fixture(guideWith(POLICY_BLOCK));

    const policy = renderGuidePolicy('shared', 'instances/riverbend/', guide);

    expect(policy).toEqual({
      Version: '2012-10-17',
      Statement: [{
        Effect: 'Allow',
        Action: 's3:PutObject',
        Resource: 'arn:aws:s3:::shared/instances/riverbend/*',
      }],
    });
  });

  it('should render the policy from the real backups guide', () => {
    const policy = renderGuidePolicy('real-bucket', 'pavillion-backups/');

    expect(policy).toEqual({
      Version: '2012-10-17',
      Statement: [{
        Effect: 'Allow',
        Action: 's3:PutObject',
        Resource: 'arn:aws:s3:::real-bucket/pavillion-backups/*',
      }],
    });
  });
});

describe('guide policy CLI', () => {
  it('should write only the rendered policy JSON to stdout and exit zero', () => {
    const out: string[] = [];
    const err: string[] = [];

    const code = runCli(['cli-bucket', 'site-a/'], text => out.push(text), text => err.push(text));

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(JSON.parse(out.join('')).Statement[0].Resource).toBe('arn:aws:s3:::cli-bucket/site-a/*');
  });

  it('should write the message to stderr and exit non-zero when arguments are missing', () => {
    const out: string[] = [];
    const err: string[] = [];

    const code = runCli(['only-bucket'], text => out.push(text), text => err.push(text));

    expect(code).not.toBe(0);
    expect(out).toEqual([]);
    expect(err.join('')).toMatch(/<bucket> <prefix>/);
  });
});
