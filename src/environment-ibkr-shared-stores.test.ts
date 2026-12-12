import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimStore } from './environment.ts';
import { openJevStore } from './jev/store.ts';
import { openLoopStore } from './loop/store.ts';

test('Approved offline paper plan: shared loop and Jev stores reject a foreign owner at open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibkr-shared-stores-'));
  try {
    for (const [name, open] of [['loop', openLoopStore], ['jev', openJevStore]] as const) {
      const foreign = join(dir, `${name}-foreign.sqlite`);
      claimStore(foreign, 'ibkr-recorded');
      assert.throws(() => open(foreign), /recorded IBKR engine/);
      const legacy = join(dir, `${name}-legacy.sqlite`);
      open(legacy).close();
      assert.throws(() => claimStore(legacy, 'ibkr-recorded'), /belongs to a Demo engine/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
