import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeDeploymentBindingRecord, requireBoundDeployment, verifyDeploymentBinding } from './deployment-binding.ts';
import type { BoundDeployment } from './deployment-binding.ts';

test('approved licensed-feed plan: actual model credentials must match the evidenced account binding', () => {
  const key = 'generated-credential-a';
  const record = makeDeploymentBindingRecord('anthropic-api', 'personal', key, 'Generated written account evidence');
  assert.equal(JSON.stringify(record).includes(key), false);
  const binding = verifyDeploymentBinding(record, key);
  assert.equal(requireBoundDeployment(binding, 'anthropic-api', key).accountType, 'personal');
  assert.throws(() => verifyDeploymentBinding(record, 'generated-credential-b'), /does not match/);
  assert.throws(() => requireBoundDeployment(binding, 'typesafe', key), /not bound/);
  assert.throws(() => requireBoundDeployment(binding, 'anthropic-api', 'generated-credential-b'), /not bound/);
  assert.throws(() => requireBoundDeployment({ ...binding } as BoundDeployment, 'anthropic-api', key), /not bound/);
  assert.throws(() => verifyDeploymentBinding({ ...record, accountEvidence: ' ' }, key), /invalid/);
});
