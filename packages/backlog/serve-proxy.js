#!/usr/bin/env node
/**
 * @file Run the backlog robot's proxy (proxy.js) on
 * http://127.0.0.1:$PORT: plain HTTP and JSON, for chat apps and curl,
 * passed on to the robot app on toybox's app socket (serve-app.js). It
 * holds the app's secret, and none of the robot's (the bridge's,
 * GitHub's); see README.md.
 *
 *     APP_SECRET_FILE  where serve-app.js wrote the app's secret; default
 *                      ~/.local/state/backlog-robot/app-secret
 *     APP_URL          the app's endpoint; default http://127.0.0.1:8794/rpc
 *     PROXY_SECRET     if set, callers show it as `authorization: Bearer <secret>`
 *     PORT             default 8792
 */
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { nodeListener } from './llm-bridge/bridge.js';
import { makeProxyHandler } from './proxy.js';
import { makeRobotClient } from './robot-client.js';

const appUrl = process.env.APP_URL ?? 'http://127.0.0.1:8794/rpc';
const secretFile =
  process.env.APP_SECRET_FILE ??
  join(homedir(), '.local', 'state', 'backlog-robot', 'app-secret');
const appSecret = (await readFile(secretFile, 'utf8').catch(() => '')).trim();
if (!appSecret) {
  process.stderr.write(
    `serve-proxy: no app secret in ${secretFile}; run serve-app.js first\n`,
  );
  process.exit(2);
}
const port = Number(process.env.PORT ?? '8792');
const origin = `http://127.0.0.1:${port}`;

const robot = makeRobotClient({ url: appUrl, secret: appSecret, fetch });
const handler = makeProxyHandler({
  connect: () => robot,
  secret: process.env.PROXY_SECRET,
  log: text => void process.stderr.write(text),
});
const server = createServer(
  nodeListener(handler, origin, {
    log: text => void process.stderr.write(text),
  }),
);
await new Promise(resolve =>
  server.listen(port, '127.0.0.1', () => resolve(undefined)),
);
process.stdout.write(`backlog robot proxy: ${origin} → ${appUrl}\n`);

await new Promise(done => {
  process.once('SIGINT', done);
  process.once('SIGTERM', done);
});
await new Promise(resolve => server.close(resolve));
