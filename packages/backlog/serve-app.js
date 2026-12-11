#!/usr/bin/env node
/**
 * @file Run the backlog robot app: a toybox whose state is kept in
 * STATE_DIR across runs, booted from this directory (boot.js), with the
 * app vat (app.js) serving the app socket at http://127.0.0.1:$PORT/rpc,
 * for the proxy (serve-proxy.js). Run `yarn workspace @vattr/toybox run
 * build` first; see README.md.
 *
 * On the first run, the boot vat is configured from the environment, and
 * keeps the secrets from then on; later runs need none of them:
 *
 *     LLM_BRIDGE_SECRET   the bridge's secret
 *     LLM_BRIDGE_URL      default http://127.0.0.1:8790/ask
 *     GITHUB_REPO         owner/repo
 *     GITHUB_TOKEN_FILE   a file holding a token for it
 *     GITHUB_API          default https://api.github.com
 *
 * Every run:
 *
 *     STATE_DIR           default ~/.local/state/backlog-robot
 *     PORT                the app socket's, default 8794; the http socket's is the next
 *
 * It writes the secret the proxy shows the app to STATE_DIR/app-secret.
 */
import { spawn } from 'node:child_process';
import {
  chmod,
  cp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { connect, createServer as createNetServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { E } from '@endo/far';
import workerdPackage from 'workerd';
import WebSocket from 'ws';
import '@vattr/toybox/src/node-lockdown.js';

// after lockdown: these run under SES
const { makeTree } = await import('@vattr/toybox/src/dir-tree.js');
const { makeToyboxes } = await import('@vattr/toybox/src/toyboxes.js');
const { makeWorkerd } = await import('@vattr/toybox/src/workerd-process.js');

const env = process.env;
/** @param {string} name */
const required = name => {
  const value = env[name];
  if (!value) {
    process.stderr.write(
      `serve-app: the first run needs ${name}; see README.md\n`,
    );
    process.exit(2);
  }
  return value;
};
const stateDir =
  env.STATE_DIR ?? join(homedir(), '.local', 'state', 'backlog-robot');
const port = Number(env.PORT ?? '8794');

const fs = { chmod, cp, mkdir, readFile, rm, symlink, writeFile };
// toybox's package: its examples/ (webapp.js), and (through its config) its build
const pkgDir = fileURLToPath(
  new URL('.', import.meta.resolve('@vattr/toybox/package.json')),
);
// this package: the boot directory, and its config
const here = fileURLToPath(new URL('.', import.meta.url));
const { freePort, startWorkerd } = makeWorkerd({
  workerd: workerdPackage.default,
  spawn,
  rm,
  connect,
  createServer: createNetServer,
  sleep,
  log: env.WORKERD_LOG ? c => void process.stderr.write(c) : undefined,
});
const { startToybox } = makeToyboxes({
  startWorkerd,
  freePort,
  // workerd runs this package's config, which imports toybox's
  pkg: makeTree(fs, here),
  fetch,
  WebSocket,
});
const dir = makeTree(fs, stateDir);
await dir.ensureDir();
// its LAN device reaches loopback, where the bridge is; its fetch device, GitHub
const box = await startToybox(dir, {
  config: 'config.capnp',
  boot: makeTree(fs, here),
  source: makeTree(fs, join(pkgDir, 'examples')),
  port,
});
try {
  // the first request to the app socket starts the boot vat
  await box.app('/');
  const kernel = await box.admin();
  const [bootVat] = await kernel.vats();
  if (!bootVat) throw Error('no boot vat: is boot.js here?');
  const boot = bootVat.root;
  if (!(await E(boot).configured())) {
    const api = env.GITHUB_API ?? 'https://api.github.com';
    await E(boot).configure({
      bridge: {
        url: env.LLM_BRIDGE_URL ?? 'http://127.0.0.1:8790/ask',
        secret: required('LLM_BRIDGE_SECRET'),
      },
      repo: {
        api,
        name: required('GITHUB_REPO'),
        token: (await readFile(required('GITHUB_TOKEN_FILE'), 'utf8')).trim(),
        // localhost (a fake GitHub) is on the LAN device's side; GitHub, the internet's
        device: /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(api)
          ? 'lan'
          : 'fetch',
      },
    });
    process.stdout.write(
      'backlog robot: configured; the kernel keeps the secrets now\n',
    );
  }
  const secretFile = join(stateDir, 'app-secret');
  await writeFile(secretFile, `${await E(boot).appSecret()}\n`, {
    mode: 0o600,
  });
  kernel.close();
  process.stdout.write(
    `backlog robot app: ${box.appOrigin}/rpc (state ${stateDir}; the proxy's secret in ${secretFile})\n`,
  );
  await new Promise(done => {
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
} finally {
  await box.stop();
}
