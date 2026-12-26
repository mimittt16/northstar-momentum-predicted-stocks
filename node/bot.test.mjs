import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  etParts, phaseAt, splitNotional, targetFrac,
  loadState, saveState, STARTER_FRAC, FULL_FRAC,
} from './bot.mjs';

test('ET conversion and session phases', () => {
  // 2026-12-28 14:45 UTC = 09:45 EST (starter), 20:45 UTC = 15:45 EST (flatten)
  assert.equal(phaseAt(etParts(new Date('2026-12-28T14:45:00Z'))), 'starter');
  assert.equal(phaseAt(etParts(new Date('2026-12-28T15:30:00Z'))), 'scale');
  assert.equal(phaseAt(etParts(new Date('2026-12-30T20:45:00Z'))), 'flatten');
  assert.equal(phaseAt(etParts(new Date('2026-12-26T15:30:00Z'))), 'closed'); // Saturday
  assert.equal(phaseAt(etParts(new Date('2026-12-31T15:30:00Z'))), 'closed'); // after window
});

test('momentum gate scales only confirmed names', () => {
  const base = { phase: 'scale', open: 100, stopped: false, scaled: false };
  assert.equal(targetFrac({ ...base, price: 100.1 }), STARTER_FRAC);
  assert.equal(targetFrac({ ...base, price: 100.25 }), FULL_FRAC);
  assert.equal(targetFrac({ ...base, price: 99, scaled: true }), FULL_FRAC);
  assert.equal(targetFrac({ ...base, price: 101, stopped: true }), 0);
  assert.equal(targetFrac({ phase: 'flatten', price: 101, open: 100, stopped: false, scaled: true }), 0);
  assert.equal(targetFrac({ phase: 'starter', price: 99, open: 100, stopped: false, scaled: false }), STARTER_FRAC);
});

test('buy splitting respects the 25% opening cap', () => {
  const chunks = splitNotional(60000, 100000);
  assert.ok(chunks.every((c) => c <= 24000));
  assert.ok(Math.abs(chunks.reduce((a, b) => a + b, 0) - 60000) < 0.02);
  assert.deepEqual(splitNotional(2000, 100000), [2000]);
});

test('seq state persists across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-state-'));
  const path = join(dir, 'state.json');
  assert.equal(loadState(path).seq, 0);
  saveState(path, { seq: 41, day: null });
  assert.equal(loadState(path).seq, 41);
});
