/** @file config.capnp's bindings that tests override, checked as written, since no test runs on them. */
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('config.capnp reads the nix store at /nix/store, and only reads it', async () => {
  const config = await readFile(
    new URL('../config.capnp', import.meta.url),
    'utf8',
  );
  assert.match(
    config,
    /\(name = "nix-store", disk = \(path = "\/nix\/store", allowDotfiles = true\)\)/,
  );
});
