import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

test.each(['debug', 'ms'])('bundles at most one copy of %s', (name) => {
  const map = new URL('../dist/index.js.map', import.meta.url);
  const { sources }: { sources: string[] } = JSON.parse(
    readFileSync(map, 'utf8'),
  );

  // The lockfile also includes development tools that need different majors.
  // Count only package locations that actually contributed to the action.
  const marker = `/node_modules/${name}/`;
  const locations = sources
    .filter((source) => source.includes(marker))
    .map((source) => source.split(marker)[0]);
  expect(new Set(locations).size).toBeLessThanOrEqual(1);
});
