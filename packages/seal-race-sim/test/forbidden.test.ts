/**
 * The simulation must give the same bits everywhere: no floating-point maths,
 * no clocks, no engine randomness in src/. This scans the source text.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const FORBIDDEN = [
  'Math.random',
  'Math.sin',
  'Math.cos',
  'Math.tan',
  'Math.sqrt',
  'Math.pow',
  'Math.exp',
  'Math.log',
  'Math.hypot',
  'Math.atan',
  'Math.round',
  'Date.now',
  'new Date',
  'performance.now',
  'parseFloat',
  'toFixed',
  '**',
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

test('src/ has no forbidden float, clock or randomness calls', () => {
  const found: string[] = [];
  for (const f of files(SRC)) {
    // Strip comments so explaining a rule ("no Math.random") is allowed.
    const code = readFileSync(f, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    for (const token of FORBIDDEN) if (code.includes(token)) found.push(`${f}: ${token}`);
  }
  assert.deepEqual(found, []);
});
