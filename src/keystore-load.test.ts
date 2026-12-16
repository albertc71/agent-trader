// Intent: agent-trader starts on a Windows PC without the Microsoft Visual C++ runtime, which its key
// store module needs (defect found on a clean Windows 11 install). A command that needs a key there must
// say what to install, and nothing else may stop because the module cannot load.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { keyStoreLoadFailure, loadKeyStore, SERVICE, VC_REDIST_PAGE } from './keystore.ts';

// What @napi-rs/keyring 2.1.2 threw on that Windows 11 PC, message for message: each load it tried, its
// own .node file failing for a library that file imports, in the chain of causes it builds.
function windowsLoadFailure(): Error {
  const module = 'C:\\Users\\tester\\work\\node_modules\\@napi-rs\\keyring\\index.js';
  const tried = [
    `Cannot find module './keyring.win32-x64-msvc.node'\nRequire stack:\n- ${module}`,
    'The specified module could not be found.\r\n\\\\?\\C:\\Users\\tester\\work\\node_modules\\@napi-rs\\keyring-win32-x64-msvc\\keyring.win32-x64-msvc.node',
    `Cannot find module './keyring.wasi.cjs'\nRequire stack:\n- ${module}`,
    `Cannot find module '@napi-rs/keyring-wasm32-wasi'\nRequire stack:\n- ${module}`,
  ];
  const chain = tried.reduce<Error | null>((previous, message) => Object.assign(new Error(message), { cause: previous }), null);
  return Object.assign(new Error('Cannot find native binding. npm has a bug related to optional dependencies '
    + '(https://github.com/npm/cli/issues/4828). Please try `npm i` again after removing both package-lock.json and node_modules directory.'), { cause: chain });
}

test('Key store module on Windows: a library its .node file imports is missing, so the message names the Visual C++ Redistributable', () => {
  const failure = windowsLoadFailure();
  const reported = keyStoreLoadFailure(failure, 'win32');
  assert.ok(reported instanceof Error);
  assert.equal(reported.message, 'agent-trader reaches Credential Manager through a module that needs the Microsoft Visual C++ '
    + `Redistributable, and this computer does not have it (VCRUNTIME140.dll was not found). Install it from ${VC_REDIST_PAGE}, then try again.`);
  assert.equal(reported.cause, failure);
});

test('Key store module: other load failures, and the same one off Windows, keep their own message', () => {
  const failure = windowsLoadFailure();
  assert.equal(keyStoreLoadFailure(failure, 'linux'), failure);
  // The Windows package missing altogether, as npm's optional dependency bug leaves it: no .node file ran.
  const missing = Object.assign(new Error('Cannot find native binding.'), {
    cause: new Error("Cannot find module '@napi-rs/keyring-win32-x64-msvc'\nRequire stack:\n- C:\\work\\node_modules\\@napi-rs\\keyring\\index.js"),
  });
  assert.equal(keyStoreLoadFailure(missing, 'win32'), missing);
});

test('Key store module that cannot load: entries are still made, and each read or write fails with the reason', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@napi-rs/keyring') throw new Error('Cannot find native binding');
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const Entry = await loadKeyStore();
  const entry = new Entry(SERVICE, 'etoro-demo-read-api-key');
  assert.throws(() => entry.getPassword(), /^Error: Cannot find native binding$/);
  assert.throws(() => entry.setPassword('stand-in value'), /^Error: Cannot find native binding$/);
});
