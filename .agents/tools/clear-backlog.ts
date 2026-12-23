/**
 * Agent-facing CLI for /clear-backlog. JSON to stdout. Run from the repo root.
 *
 * Usage:
 *   npx tsx .agents/tools/clear-backlog.ts spec-overlap <candidate-id>...
 *
 * Read-only. Exits 0 whenever the search ran, with hits or without, and 2 on a
 * usage error, a `bd` failure or an unknown candidate id.
 */

import { findSpecOverlaps, readAllBeads } from './lib/clear-backlog.js';

const USAGE = `usage: clear-backlog.ts <command>

  spec-overlap <candidate-id>...    spec-tree beads that mention a candidate's symbols and file paths
`;

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

const [command, ...args] = process.argv.slice(2);

try {
  switch (command) {
    case 'spec-overlap':
      if (args.length === 0) fail(USAGE);
      console.log(JSON.stringify(findSpecOverlaps(readAllBeads(), args), null, 2));
      break;
    default:
      fail(USAGE);
  }
}
catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
