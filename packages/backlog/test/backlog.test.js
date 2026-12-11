/**
 * @file The backlog robot in a real toybox, booted from this package
 * (boot.js): the test, as the operator, hands the boot vat an LLM
 * bridge on localhost and a GitHub repo, with their secrets, over an
 * admin session; the boot vat makes a WebApp at the bridge, an Llm over
 * it, and a planner holding only that Llm; WebApps at the repo's issues
 * and labels, and an executor holding only those; and the app on the app
 * socket. It asks for plans and carries them out, across restarts of the
 * whole toybox on the same state, with a scripted model and a fake
 * GitHub on localhost.
 *
 * Live, with a real model: LLM_LIVE=1 asks `claude -p` here, or
 * LLM_BRIDGE_URL and LLM_BRIDGE_SECRET ask a bridge already running, such
 * as llm-bridge/compose.yaml's. With a real repo too:
 * GITHUB_REPO=owner/repo and GITHUB_TOKEN_FILE (a token that can read and
 * write its issues) file a real issue there.
 */
import { spawn } from 'node:child_process';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { E } from '@endo/far';
import workerdPackage from 'workerd';
import WebSocket from 'ws';
import { makeTree } from '@vattr/toybox/src/dir-tree.js';
import { makeToyboxes } from '@vattr/toybox/src/toyboxes.js';
import { makeWorkerd } from '@vattr/toybox/src/workerd-process.js';
import {
  makeBridgeHandler,
  makeClaudeAsk,
  MAX_BODY,
  nodeListener,
} from '../llm-bridge/bridge.js';
import { systemFor } from '../planner.js';
import { makeProxyHandler } from '../proxy.js';
import { makeRobotClient } from '../robot-client.js';
import { makeGitHub } from './fake-github.js';

/** @import { Ask, Question } from '../llm-bridge/bridge.js' */

const SECRET = 'test-secret';
const TOKEN = 'github_pat_test';

/** Node's I/O, as these tests use it. */
const worldP = (async () => {
  const { freePort, listenLocal, startWorkerd } = makeWorkerd({
    workerd: workerdPackage.default,
    spawn,
    rm,
    connect,
    createServer: createNetServer,
    sleep,
    log: process.env.WORKERD_LOG
      ? c => void process.stderr.write(c)
      : undefined,
  });
  const fs = { chmod, cp, mkdir, readFile, rm, symlink, writeFile };
  // toybox's package: webapp.js, and (through its config) its build
  const pkg = makeTree(
    fs,
    fileURLToPath(
      new URL('.', import.meta.resolve('@vattr/toybox/package.json')),
    ),
  );
  // this package: the robot's vats, and its config
  const own = makeTree(fs, fileURLToPath(new URL('..', import.meta.url)));
  const { startToybox } = makeToyboxes({
    startWorkerd,
    freePort,
    // workerd runs this package's config, which imports toybox's
    pkg: own,
    fetch,
    WebSocket,
  });
  /**
   * `handler`, served on 127.0.0.1 until `close()`.
   *
   * @param {(request: Request) => Promise<Response>} handler
   */
  const serve = async handler => {
    const site = createServer(nodeListener(handler, 'http://127.0.0.1'));
    const port = await listenLocal(site);
    return {
      origin: `http://127.0.0.1:${port}`,
      close: () => new Promise(resolve => site.close(() => resolve(undefined))),
    };
  };
  return {
    startToybox,
    /** A new directory of its own, for a test. @param {string} prefix */
    makeDir: async prefix =>
      makeTree(fs, await mkdtemp(join(tmpdir(), prefix))),
    /** the boot directory: this package */
    own,
    /** the source directory: toybox's examples/, for webapp.js */
    examples: pkg.sub('examples'),
    config: 'config.capnp',
    serve,
  };
})();

/**
 * A bridge on localhost whose model is `ask`; `t.after` closes it.
 *
 * @param {import('node:test').TestContext} t
 * @param {Ask} ask
 */
const localBridge = async (t, ask) => {
  const { serve } = await worldP;
  const site = await serve(makeBridgeHandler({ ask, secret: SECRET }));
  t.after(site.close);
  return { url: `${site.origin}/ask`, secret: SECRET };
};

/**
 * Where an executor's GitHub is: its API's origin, a repo, a token for
 * it, and the device that reaches it (`lan` for localhost, `fetch` for
 * the internet).
 *
 * @typedef {{ api: string, name: string, token: string, device: 'lan' | 'fetch' }} Repo
 */

/**
 * A fake GitHub on localhost; `t.after` closes it.
 *
 * @param {import('node:test').TestContext} t
 */
const localGitHub = async t => {
  const { serve } = await worldP;
  const github = makeGitHub({ token: TOKEN });
  const site = await serve(github.site);
  t.after(site.close);
  /** @type {Repo} */
  const repo = {
    api: site.origin,
    name: 'owner/backlog',
    token: TOKEN,
    device: 'lan',
  };
  return { ...github, repo };
};

/**
 * A toybox booted from this package, its boot vat configured with
 * `bridge` and maybe `repo`, as an operator would; `t.after` takes it
 * down. `restart()` stops the toybox and starts it again on the same
 * state, as a crash or a reboot would, and answers the same parts anew.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ url: string, secret: string }} bridge
 * @param {Repo} [repo]
 */
const setUp = async (t, bridge, repo) => {
  const { startToybox, makeDir, own, examples, config } = await worldP;
  const dir = await makeDir('toybox-backlog-');
  t.after(dir.remove);
  /** @type {Awaited<ReturnType<typeof startToybox>> | undefined} */
  let box;
  /** @type {(() => unknown) | undefined} */
  let closeKernel;
  const down = async () => {
    await closeKernel?.();
    await box?.stop();
    box = undefined;
  };
  t.after(down);
  // the robot's config: lan reaches loopback (the bridge, a fake GitHub), fetch the internet
  const up = async () => {
    const b = await startToybox(dir, { config, boot: own, source: examples });
    box = b;
    // the first request to the app socket starts the boot vat
    await b.app('/');
    const k = await b.admin();
    closeKernel = () => k.close();
    const [bootVat] = await k.vats();
    assert.ok(bootVat, 'the kernel booted from boot.js');
    const boot = bootVat.root;
    return {
      box: b,
      boot,
      planner: await E(boot).planner(),
      /** @type {any} none without a repo */
      executor: await E(boot).executor(),
    };
  };
  const first = await up();
  await E(first.boot).configure({ bridge, ...(repo ? { repo } : {}) });
  return {
    ...first,
    planner: await E(first.boot).planner(),
    executor: await E(first.boot).executor(),
    restart: async () => {
      await down();
      return up();
    },
  };
};

/**
 * A raw HTTP request, as fetch won't send some (such as TRACE): its
 * status, or the error that ended it.
 *
 * @param {string} origin
 * @param {string} method
 * @param {string} [body]
 */
const raw = (origin, method, body) =>
  new Promise(resolve => {
    const req = httpRequest(`${origin}/`, { method }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', err => resolve(err.message));
    req.end(body);
  });

test("no request stops a server: a method fetch can't express, an oversized body, a handler that throws", async t => {
  const { serve } = await worldP;
  const site = await serve(async request => {
    if (request.headers.get('x-throw')) throw Error('the handler broke');
    return new Response(`ok ${request.method}`);
  });
  t.after(site.close);
  const ok = async () => (await fetch(`${site.origin}/`)).status;

  // TRACE: the Request constructor refuses it; once, that killed the process
  for (const method of ['TRACE', 'TRACK']) {
    assert.equal(await raw(site.origin, method), 400, method);
    assert.equal(await ok(), 200, `still up after ${method}`);
  }

  // a body over the limit is refused before it's all read: the client sees
  // 413, or, still sending, the connection closed under it
  const big = 'x'.repeat(MAX_BODY + 1);
  assert.match(
    String(await raw(site.origin, 'POST', big)),
    /^413$|EPIPE|ECONNRESET/,
  );
  assert.equal(await ok(), 200, 'still up after an oversized body');

  assert.equal(
    (await fetch(`${site.origin}/`, { headers: { 'x-throw': '1' } })).status,
    500,
  );
  assert.equal(await ok(), 200, 'still up after the handler threw');
});

test('the boot vat gives a planner an Llm and nothing else; it plans through the bridge, across restarts', async t => {
  /** @type {Question[]} */
  const asked = [];
  /** @type {unknown} */
  let answer = {
    summary: 'File the login bug.',
    steps: [{ op: 'createIssue', title: 'Fix login', labels: ['bug'] }],
  };
  const bridge = await localBridge(t, async q => {
    asked.push(q);
    return { json: answer };
  });
  let { planner, restart } = await setUp(t, bridge);
  const facts = { labels: ['bug'] };

  assert.deepEqual(
    await E(planner).propose('the login is broken', facts),
    answer,
  );
  assert.equal(asked.length, 1);
  assert.equal(asked[0].system, systemFor(['bug']));
  assert.equal(asked[0].prompt, 'the login is broken');
  assert.ok(asked[0].schema, 'it asked for a plan of fixed shape');

  ({ planner } = await restart());
  answer = {
    summary: 'Mark #3 a bug.',
    steps: [{ op: 'label', issue: 3, labels: ['bug'] }],
  };
  assert.deepEqual(await E(planner).propose('3 is a bug', facts), answer);

  // a plan that doesn't fit is refused in the planner's vat
  answer = {
    summary: 'Close #3 elsewhere.',
    steps: [{ op: 'close', issue: 3, repo: 'someone/else' }],
  };
  await assert.rejects(
    E(planner).propose('close 3', facts),
    /PlanChecker.*steps: \[0\]: .* Must match one of/,
  );
});

test("the robot plans with the repo's labels and has the executor carry the plan out, across restarts", async t => {
  const github = await localGitHub(t);
  /** @type {Question[]} */
  const asked = [];
  /** @type {unknown} */
  let answer = {
    summary: 'File the login bug, and mark #1 as taking days.',
    steps: [
      {
        op: 'createIssue',
        title: 'Fix login',
        body: 'It 500s.',
        labels: ['bug'],
      },
      { op: 'label', issue: 1, labels: ['multiple-days'] },
    ],
  };
  const bridge = await localBridge(t, async q => {
    asked.push(q);
    return { json: answer };
  });
  let { planner, executor, restart } = await setUp(t, bridge, github.repo);
  assert.ok(executor);

  /** What the owner's host does with what the owner writes. @param {string} request */
  const ask = async request => {
    const labels = await E(executor).labels();
    const plan = await E(planner).propose(request, { labels });
    return E(executor).run(plan);
  };

  assert.deepEqual(await ask('the login 500s; #1 takes days'), [
    {
      op: 'createIssue',
      number: 3,
      url: 'https://github.com/owner/backlog/issues/3',
      labels: ['bug'],
    },
    { op: 'label', issue: 1, labels: ['bug', 'multiple-days'] },
  ]);
  assert.equal(
    asked[0].system,
    systemFor(['bug', 'finish-today', 'multiple-days']),
  );
  assert.deepEqual(
    github.issues.map(i => [
      i.number,
      i.title,
      i.labels.map((/** @type {any} */ l) => l.name),
    ]),
    [
      [1, 'old one', ['bug', 'multiple-days']],
      [2, 'a pull request', []],
      [3, 'Fix login', ['bug']],
    ],
  );

  ({ planner, executor } = await restart());
  answer = {
    summary: 'Show open bugs.',
    steps: [{ op: 'list', state: 'open', labels: ['bug'] }],
  };
  assert.deepEqual(await ask('what bugs are open?'), [
    {
      op: 'list',
      issues: [
        {
          number: 3,
          title: 'Fix login',
          state: 'open',
          labels: ['bug'],
          url: 'https://github.com/owner/backlog/issues/3',
        },
      ],
    },
  ]);

  // a label the repo lacks is refused before the plan reaches the executor
  answer = {
    summary: 'Mark #3 urgent.',
    steps: [{ op: 'label', issue: 3, labels: ['urgent'] }],
  };
  await assert.rejects(ask('3 is urgent'), /the repo has no label "urgent"/);
  // and the executor, handed such a plan anyway, refuses it too
  await assert.rejects(
    E(executor).run(answer),
    /step 0: the repo has no label "urgent"/,
  );
  assert.equal(
    github.requests.filter(r => r.method !== 'GET').length,
    2,
    'only the first plan wrote anything',
  );
});

test('a chat app plans and approves through the proxy, which reaches the app vat on the app socket; plans outlive a restart', async t => {
  const { serve } = await worldP;
  const github = await localGitHub(t);
  const bridge = await localBridge(t, async () => ({
    json: {
      summary: 'File the login bug.',
      steps: [
        { op: 'createIssue', title: 'Fix login', labels: ['bug'] },
        { op: 'label', issue: 1, labels: ['finish-today'] },
      ],
    },
  }));
  let { box, boot, restart } = await setUp(t, bridge, github.repo);
  const appSecret = await E(boot).appSecret();
  assert.equal(typeof appSecret, 'string');

  /** The app, as one showing `secret` reaches it. @param {string} secret */
  const client = secret =>
    makeRobotClient({ url: `${box.appOrigin}/rpc`, secret, fetch });
  // a process on the host can't skip the proxy: the app wants its secret
  await assert.rejects(client('wrong').labels(), /unauthorized/);
  const rpc = (/** @type {string} */ body) =>
    fetch(`${box.appOrigin}/rpc`, { method: 'POST', body });
  assert.equal((await rpc('{}')).status, 401);
  assert.equal((await rpc('[]')).status, 400);
  assert.equal(
    (await rpc(JSON.stringify({ secret: appSecret, method: 'toString' })))
      .status,
    400,
  );
  // the proxy: plain HTTP, passed on to the app with its secret
  let robot = client(appSecret);
  const proxy = await serve(
    makeProxyHandler({ connect: () => robot, secret: 'proxy-secret' }),
  );
  t.after(proxy.close);
  /** @param {string} path @param {unknown} [body] @param {string} [secret] */
  const call = async (path, body, secret = 'proxy-secret') => {
    const res = await fetch(`${proxy.origin}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${secret}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  assert.deepEqual((await call('/labels', undefined, 'wrong')).status, 401);
  assert.deepEqual(await call('/labels'), {
    status: 200,
    body: ['bug', 'finish-today', 'multiple-days'],
  });
  assert.equal((await call('/plan', { text: 1 })).status, 400);

  const plan = await call('/plan', { text: 'the login is broken' });
  const { id } = plan.body;
  assert.equal(typeof id, 'string');
  assert.deepEqual(plan, {
    status: 200,
    body: {
      id,
      summary: 'File the login bug.',
      steps: [
        { op: 'createIssue', title: 'Fix login', labels: ['bug'] },
        { op: 'label', issue: 1, labels: ['finish-today'] },
      ],
    },
  });
  assert.equal(github.issues.length, 2, 'planning files nothing');

  // the plan is kept in the kernel: it outlives a restart of the toybox,
  // and the boot vat needs no secrets handed in again
  ({ box, boot } = await restart());
  robot = client(appSecret);
  assert.deepEqual(await call('/approve', { id }), {
    status: 200,
    body: {
      id,
      outcomes: [
        {
          op: 'createIssue',
          number: 3,
          url: 'https://github.com/owner/backlog/issues/3',
          labels: ['bug'],
        },
        { op: 'label', issue: 1, labels: ['bug', 'finish-today'] },
      ],
    },
  });
  // a plan runs once
  assert.deepEqual(await call('/approve', { id }), {
    status: 502,
    body: { error: `approve: no plan ${JSON.stringify(id)}` },
  });
  assert.deepEqual(await call('/issues?state=open&labels=bug'), {
    status: 200,
    body: [
      {
        number: 3,
        title: 'Fix login',
        state: 'open',
        labels: ['bug'],
        url: 'https://github.com/owner/backlog/issues/3',
      },
    ],
  });

  // a discarded plan can't be approved
  const second = await call('/plan', { text: 'again' });
  assert.deepEqual(await call('/discard', { id: second.body.id }), {
    status: 200,
    body: { id: second.body.id },
  });
  assert.equal((await call('/approve', { id: second.body.id })).status, 502);
  assert.equal(github.issues.length, 3, 'only the approved plan filed');
  await assert.rejects(
    E(boot).configure({ bridge }),
    /already configured/,
    'the secrets are handed in once',
  );
});

/**
 * The bridge a live test asks: the one at LLM_BRIDGE_URL, such as the
 * container's (llm-bridge/), or else one here over `claude -p`.
 *
 * @param {import('node:test').TestContext} t
 */
const liveBridge = async t => {
  const { LLM_BRIDGE_URL: url, LLM_BRIDGE_SECRET: secret } = process.env;
  if (url) {
    if (!secret) throw Error('LLM_BRIDGE_URL needs LLM_BRIDGE_SECRET');
    return { url, secret };
  }
  const scratch = await mkdtemp(join(tmpdir(), 'llm-bridge-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const ask = makeClaudeAsk({
    model: process.env.LLM_MODEL ?? 'haiku',
    run: (args, stdin) =>
      new Promise((resolve, reject) => {
        const child = spawn('claude', args, { cwd: scratch });
        let out = '';
        child.stdout.on('data', c => (out += c));
        child.on('error', reject);
        child.on('close', () => resolve(out));
        child.stdin.end(stdin);
      }),
  });
  return localBridge(t, ask);
};

const liveModel = !!(process.env.LLM_LIVE || process.env.LLM_BRIDGE_URL);

test(
  'with LLM_LIVE=1 or LLM_BRIDGE_URL, the planner plans through a real model',
  { skip: !liveModel, timeout: 180_000 },
  async t => {
    const { planner } = await setUp(t, await liveBridge(t));
    /** @type {any} */
    const plan = await E(planner).propose(
      'Open a ticket to fix the flaky login test, labeled bug, and mark #12 as taking multiple days.',
      { labels: ['bug', 'finish-today', 'multiple-days'] },
    );
    t.diagnostic(JSON.stringify(plan));
    const ops = plan.steps.map((/** @type {{ op: string }} */ s) => s.op);
    assert.ok(ops.includes('createIssue'), ops.join());
    assert.ok(ops.includes('label'), ops.join());
  },
);

test(
  'with a real model, GITHUB_REPO and GITHUB_TOKEN_FILE, the robot files a labeled issue in that repo',
  {
    skip:
      !liveModel || !process.env.GITHUB_REPO || !process.env.GITHUB_TOKEN_FILE,
    timeout: 180_000,
  },
  async t => {
    const { GITHUB_REPO: name = '', GITHUB_TOKEN_FILE: tokenFile = '' } =
      process.env;
    const token = (await readFile(tokenFile, 'utf8')).trim();
    const { planner, executor } = await setUp(t, await liveBridge(t), {
      api: 'https://api.github.com',
      name,
      token,
      device: 'fetch',
    });
    assert.ok(executor);
    const labels = await E(executor).labels();
    t.diagnostic(`labels: ${labels.join(', ')}`);
    const label = process.env.GITHUB_LABEL ?? labels[0];
    /** @type {any} */
    const plan = await E(planner).propose(
      `Open an issue titled "vattr97 test: the robot planned and filed this", labeled ${label}. Body: filed by the backlog robot's live test (dckc/vattr97#72); safe to close.`,
      { labels },
    );
    t.diagnostic(`plan: ${JSON.stringify(plan)}`);
    /** @type {any[]} */
    const outcomes = await E(executor).run(plan);
    t.diagnostic(`outcomes: ${JSON.stringify(outcomes)}`);
    const made = outcomes.find(o => o.op === 'createIssue');
    assert.ok(made, 'it filed an issue');
    assert.deepEqual(made.labels, [label]);
  },
);
