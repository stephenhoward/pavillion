/**
 * docs/configuration.md lists one row per rate limiter. A limiter added to
 * config/default.yaml without a row leaves operators unable to find its knob.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import yaml from 'js-yaml';

type Node = Record<string, unknown>;

/** Dotted paths of every `{ windowMs, max }` leaf under `rateLimit`. */
function limiterPaths(node: Node, prefix = ''): string[] {
  return Object.entries(node).flatMap(([key, value]) => {
    if (!value || typeof value !== 'object') return [];
    const path = prefix ? `${prefix}.${key}` : key;
    const child = value as Node;
    return 'windowMs' in child && 'max' in child ? [path] : limiterPaths(child, path);
  });
}

describe('rate limiter reference', () => {
  it('has a docs/configuration.md row for every limiter in default.yaml', () => {
    const config = yaml.load(readFileSync(resolve('config/default.yaml'), 'utf8')) as Node;
    const docs = readFileSync(resolve('docs/configuration.md'), 'utf8');
    const paths = limiterPaths(config.rateLimit as Node);

    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((path) => !docs.includes(`| \`${path}\` |`))).toEqual([]);
  });
});
