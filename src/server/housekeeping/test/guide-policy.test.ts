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

  it('should leave a bucket name containing pavillion-backups untouched by the prefix', () => {
    const guide = fixture(guideWith(POLICY_BLOCK));

    const policy = renderGuidePolicy('my-pavillion-backups', 'instances/a/', guide);

    expect(policy.Statement[0].Resource).toBe('arn:aws:s3:::my-pavillion-backups/instances/a/*');
  });

  it('should render the first json block when the section has two', () => {
    const second = POLICY_BLOCK.replace('s3:PutObject', 's3:DeleteObject');
    const guide = fixture(guideWith([POLICY_BLOCK, '', 'Or, on another provider:', '', second].join('\n')));

    const policy = renderGuidePolicy('bucket', 'pavillion-backups/', guide);

    expect(policy.Statement).toHaveLength(1);
    expect(policy.Statement[0].Action).toBe('s3:PutObject');
  });

  it.each([
    ['empty', ''],
    ['not ending in /', 'instances/a'],
    ['starting with /', '/instances/a/'],
    ['containing *', 'instances/*/'],
    ['containing ?', 'instances/a?/'],
    ['containing $', 'instances/$&/'],
    ['containing {', 'instances/{a/'],
    ['containing }', 'instances/a}/'],
  ])('should reject a prefix %s, which would widen the write grant', (_case, prefix) => {
    const guide = fixture(guideWith(POLICY_BLOCK));

    expect(() => renderGuidePolicy('bucket', prefix, guide)).toThrow(/prefix/i);
  });

  it.each([
    ['too short', 'ab'],
    ['too long', 'a'.repeat(64)],
    ['with uppercase letters', 'Riverbend'],
    ['containing /', 'bucket/extra'],
    ['containing *', 'bucket*'],
    ['containing $', 'bucket$&'],
    ['starting with a hyphen', '-bucket'],
  ])('should reject a bucket name %s', (_case, bucket) => {
    const guide = fixture(guideWith(POLICY_BLOCK));

    expect(() => renderGuidePolicy(bucket, 'pavillion-backups/', guide)).toThrow(/bucket/i);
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
