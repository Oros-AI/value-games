/** @file A stand-in nix store for tests: a directory of their own, laid out as /nix/store is, with no nix. */
import { createHash } from 'node:crypto';
import { basename } from 'node:path';

/** nix's base-32 digits: no e, o, u or t. */
const DIGITS = '0123456789abcdfghijklmnpqrsvwxyz';

/**
 * A store path's 32-digit hash, made from `key`. nix hashes the contents;
 * a test only needs a name that's new and has the right shape.
 *
 * @param {string} key
 */
const fakeHash = key =>
  [...createHash('sha256').update(key).digest().subarray(0, 32)]
    .map(b => DIGITS[b % 32])
    .join('');

/**
 * @param {Pick<import('../src/dir-tree.js').Tree, 'path'>} store the directory toyboxes get as their `nix-store`
 */
export const makeNix = store => {
  let added = 0;
  return harden({
    /**
     * Copy `rel` in `tree` (a file or directory) into the store, as
     * `nix store add-path` would; answers its path under /nix/store. Each
     * add makes a new entry, so a store path's contents never change.
     *
     * @param {Pick<import('../src/dir-tree.js').Tree, 'path' | 'copy'>} tree
     * @param {string} [rel]
     */
    addToStore: async (tree, rel = '') => {
      added += 1;
      const name = `${fakeHash(`${added} ${tree.path(rel)}`)}-${basename(tree.path(rel))}`;
      await tree.copy(rel, store, name);
      return `/nix/store/${name}`;
    },
  });
};
