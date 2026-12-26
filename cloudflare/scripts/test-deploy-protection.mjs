import { strict as assert } from 'node:assert';
import { assertPreservedBindings, validateRequiredBindings } from './deploy-preview-protected.mjs';

const bindings = [
  { name: 'ADMIN_ALLOWED_ORIGINS', type: 'plain_text' },
  { name: 'CLIENT_READ_TOKEN', type: 'secret_text' },
  { name: 'CF_MONITOR_API_TOKEN', type: 'secret_text' },
  { name: 'MANUAL_USER_VAR', type: 'plain_text' },
  { name: 'MANUAL_USER_SECRET', type: 'secret_text' },
  { name: 'DB', type: 'd1' },
  { name: 'IMAGES_BUCKET', type: 'r2_bucket' },
];

assert.deepEqual(validateRequiredBindings(bindings), []);
assert.match(validateRequiredBindings(bindings.map((binding) => binding.name === 'CLIENT_READ_TOKEN' ? { ...binding, type: 'plain_text' } : binding))[0], /secret_text/);
assert.throws(() => assertPreservedBindings(bindings, bindings.filter((binding) => binding.name !== 'MANUAL_USER_VAR')), /MANUAL_USER_VAR/);
assert.throws(() => assertPreservedBindings(bindings, bindings.map((binding) => binding.name === 'MANUAL_USER_SECRET' ? { ...binding, type: 'plain_text' } : binding)), /MANUAL_USER_SECRET/);
assert.doesNotThrow(() => assertPreservedBindings(bindings, [
  ...bindings,
  { name: 'NEW_USER_VAR', type: 'plain_text' },
  { name: 'NEW_USER_SECRET', type: 'secret_text' },
]));

console.log('deployment binding protection tests passed');
