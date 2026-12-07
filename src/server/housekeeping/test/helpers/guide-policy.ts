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

interface PolicyStatement {
  Resource: string | string[];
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

/** Replaces the guide's default prefix in one Resource ARN, which must name it. */
function withPrefix(resource: string, prefix: string): string {
  if (!resource.includes(DEFAULT_PREFIX)) {
    throw new Error(`Resource "${resource}" does not contain ${DEFAULT_PREFIX}`);
  }
  return resource.replace(DEFAULT_PREFIX, prefix);
}

/**
 * The guide's write-only key policy with `<bucket>` replaced by the bucket and
 * `pavillion-backups/` in each Resource replaced by the prefix.
 *
 * @throws Error if the heading or its json block is missing, or a Resource
 *   does not contain `pavillion-backups/`
 */
export function renderGuidePolicy(bucket: string, prefix: string, guidePath: string = DEFAULT_GUIDE_PATH): Policy {
  const guide = fs.readFileSync(guidePath, 'utf8');
  const block = firstJsonBlock(sectionLines(guide, guidePath), guidePath);
  // Substituting into parsed strings, not the raw block, keeps a bucket name
  // from ever being read as JSON syntax.
  const policy: Policy = JSON.parse(block, (_key, value) =>
    typeof value === 'string' ? value.replaceAll(BUCKET_PLACEHOLDER, bucket) : value,
  );
  for (const statement of policy.Statement) {
    statement.Resource = Array.isArray(statement.Resource)
      ? statement.Resource.map(resource => withPrefix(resource, prefix))
      : withPrefix(statement.Resource, prefix);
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
