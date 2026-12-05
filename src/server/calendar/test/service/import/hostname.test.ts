import { describe, it, expect } from 'vitest';

import { passesPslCheck } from '@/server/calendar/service/import/hostname';

describe('passesPslCheck', () => {
  const cases: [string, boolean][] = [
    // Bare public suffixes (ICANN and private section) fail
    ['github.io', false],
    ['github.io.', false],
    ['blogspot.com', false],
    ['pages.dev', false],
    ['s3.amazonaws.com', false],
    ['co.uk', false],
    ['com', false],
    ['localhost', false],
    ['192.168.1.1', false],
    // Hosts below a suffix pass, including tenants of a private suffix
    ['alice.github.io', true],
    ['a.alice.github.io', true],
    ['foo.blogspot.com', true],
    ['example.co.uk', true],
    ['example.com', true],
    ['events.example.com', true],
    ['x.wordpress.com', true],
  ];

  for (const [hostname, expected] of cases) {
    it(`returns ${expected} for ${hostname}`, () => {
      expect(passesPslCheck(hostname)).toBe(expected);
    });
  }
});
