/**
 * Renders the backups guide's write-only key policy for a bucket and key
 * prefix, so the off-host suite attaches the policy the guide tells operators
 * to attach rather than a copy that could drift from it.
 *
 * Run as a CLI, `npx tsx <this file> <bucket> <prefix>` writes only the
 * rendered policy JSON to stdout, so a script can capture it into the file it
 * attaches; on any error it writes the message to stderr and exits non-zero.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

// Resolved from this file, not the working directory, so a script may run the
// CLI from anywhere. Not `new URL(relative, import.meta.url)`: Vite rewrites
// that form as an asset import, which breaks it under vitest.
const DEFAULT_GUIDE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../docs/guides/instance-administrators/backups.md',
);
const HEADING = '### A write-only key';
const BUCKET_PLACEHOLDER = '<bucket>';
const DEFAULT_PREFIX = 'pavillion-backups/';
// The key part of the ARN: the default prefix right after the bucket segment.
const BUCKET_AND_PREFIX = `${BUCKET_PLACEHOLDER}/${DEFAULT_PREFIX}`;
// S3's bucket naming rule: 3-63 lowercase letters, digits, dots and hyphens,
// starting and ending with a letter or digit.
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
// Wildcards and policy variables, any of which would widen the Resource.
const PREFIX_FORBIDDEN = /[*?${}]/;

interface PolicyStatement {
  Resource: string;
  [key: string]: unknown;
}

export interface Policy {
  Statement: PolicyStatement[];
  [key: string]: unknown;
}

/** The lines from the heading up to the next heading of the same or higher level. */
function sectionLines(guide: string, guidePath: string): string[] {
  const lines = guide.split('\n');
  const start = lines.indexOf(HEADING);
  if (start === -1) {
    throw new Error(`No "${HEADING}" heading in ${guidePath}`);
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => /^#{1,3} /.test(line));
  return end === -1 ? rest : rest.slice(0, end);
}

/** The body of the first ```json block in the section. */
function firstJsonBlock(lines: string[], guidePath: string): string {
  const open = lines.indexOf('```json');
  const close = open === -1 ? -1 : lines.indexOf('```', open + 1);
  if (close === -1) {
    throw new Error(`No json block under "${HEADING}" in ${guidePath}`);
  }
  return lines.slice(open + 1, close).join('\n');
}

/**
 * Rejects a bucket or prefix that would make the rendered Resource grant more
 * than one prefix of one bucket. This bounds the test's rendered grant only;
 * the product's prefix rules live in OffsiteCopyService.
 */
function assertNarrowGrant(bucket: string, prefix: string): void {
  if (!BUCKET_NAME.test(bucket)) {
    throw new Error(`Bucket "${bucket}" is not a valid S3 bucket name`);
  }
  if (prefix === '' || !prefix.endsWith('/') || prefix.startsWith('/') || PREFIX_FORBIDDEN.test(prefix)) {
    throw new Error(`Prefix "${prefix}" must be non-empty, end in /, not start with /, and contain none of * ? $ { }`);
  }
}

/**
 * Fills in one Resource ARN's bucket segment and the key prefix after it,
 * touching nothing else, so a bucket name that itself contains
 * `pavillion-backups` is left whole.
 */
function renderResource(resource: string, bucket: string, prefix: string): string {
  if (!resource.includes(BUCKET_AND_PREFIX)) {
    throw new Error(`Resource "${resource}" does not contain ${BUCKET_AND_PREFIX}`);
  }
  // A function replacer, so `$&` and the like in an input stay literal.
  return resource.replace(BUCKET_AND_PREFIX, () => `${bucket}/${prefix}`);
}

/**
 * The guide's write-only key policy with `<bucket>` replaced by the bucket and
 * `pavillion-backups/` in each Resource replaced by the prefix.
 *
 * @throws Error if the bucket is not a valid S3 bucket name, the prefix could
 *   widen the grant, the heading or its json block is missing, or a Resource
 *   does not contain `<bucket>/pavillion-backups/`
 */
export function renderGuidePolicy(bucket: string, prefix: string, guidePath: string = DEFAULT_GUIDE_PATH): Policy {
  assertNarrowGrant(bucket, prefix);
  const guide = fs.readFileSync(guidePath, 'utf8');
  const block = firstJsonBlock(sectionLines(guide, guidePath), guidePath);
  // Substituting into parsed strings, not the raw block, keeps a bucket name
  // from ever being read as JSON syntax. Resource is left for renderResource.
  const policy: Policy = JSON.parse(block, (key, value) =>
    key !== 'Resource' && typeof value === 'string' ? value.replaceAll(BUCKET_PLACEHOLDER, () => bucket) : value,
  );
  for (const statement of policy.Statement) {
    statement.Resource = renderResource(statement.Resource, bucket, prefix);
  }
  return policy;
}

/**
 * The CLI: renders the policy for `<bucket> <prefix>` and returns the exit
 * code. Output goes through the given writers so tests can capture it.
 */
export function runCli(args: string[], out: (text: string) => void, err: (text: string) => void): number {
  try {
    if (args.length !== 2) {
      throw new Error('Usage: guide-policy.ts <bucket> <prefix>');
    }
    const [bucket, prefix] = args;
    out(JSON.stringify(renderGuidePolicy(bucket, prefix), null, 2) + '\n');
    return 0;
  }
  catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

// Run only when invoked directly, not when a test imports this module.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runCli(
    process.argv.slice(2),
    text => process.stdout.write(text),
    text => process.stderr.write(text),
  );
}
