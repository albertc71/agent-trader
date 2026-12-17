import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureDisk } from './windows-fixtures.mjs';

// The Windows isolation rule in docs/platform-checks.md permits only the new blank fixture disk.
// These are the disk numbers and properties the clean guest reported at attachment, before formatting.
const before = [0];
const attached = { number: 1, serialMatches: true, size: 536870912, style: 'RAW', partitions: 0, boot: false, system: false };

test('only a unique new blank Windows fixture disk may be initialized', () => {
  for (const missing of [[], null, [undefined]]) assert.throws(() => fixtureDisk(missing, [attached]), assert.AssertionError);
  for (const ambiguous of [[], null, [null], [attached, { ...attached, number: 2 }]]) {
    assert.throws(() => fixtureDisk(before, ambiguous), assert.AssertionError);
  }

  // Each field is as observed, unsafe or absent, in every combination. Only the unchanged reading qualifies.
  const unsafe = { number: 0, serialMatches: false, size: 137438953472, style: 'GPT', partitions: 1, boot: true, system: true };
  const fields = Object.keys(attached);
  for (let index = 0; index < 3 ** fields.length; index++) {
    const candidate = { ...attached };
    for (const [place, field] of fields.entries()) {
      const variant = Math.floor(index / 3 ** place) % 3;
      if (variant === 1) candidate[field] = unsafe[field];
      if (variant === 2) delete candidate[field];
    }
    if (index === 0) assert.equal(fixtureDisk(before, [candidate]), 1);
    else assert.throws(() => fixtureDisk(before, [candidate]), assert.AssertionError, JSON.stringify(candidate));
  }
});
