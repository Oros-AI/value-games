/**
 * The robot app, a vat: it serves the app socket, where the proxy
 * (proxy.js) asks what the robot offers, and keeps plans by id until
 * they're approved, so nothing is done that the owner didn't see first.
 * It holds a planner and an executor, the app socket's ingress, entropy
 * for plan ids, and the secret a caller shows; nothing else. The boot vat
 * (boot.js) makes it.
 *
 * `POST /rpc` with `{ "secret": …, "method": …, "args": [ … ] }`:
 *
 *     propose(text)  → { id, summary, steps }   plans; nothing is done
 *     approve(id)    → { id, outcomes }         carries that plan out
 *     discard(id)    → { id }                   forgets it
 *     issues(query?) → [{ number, title, state, labels, url }]
 *     labels()       → [name]
 *
 * answers 200 `{ "ok": … }`, or `{ "error": … }`: 401 without the secret,
 * 400 for a malformed call, 502 when the robot refuses or GitHub does.
 * Plans are kept in the vat's durable store, so they outlive a restart.
 */

/**
 * @import { BuildRootObject, HttpRequest, MapStore, Remote } from '@vattr/toybox/src/types.js';
 * @import { Plan } from './planner.js';
 */

/** The most plans it keeps waiting for approval; the oldest goes first. */
export const MAX_PENDING = 20;

/**
 * @typedef {object} Params
 * @property {Remote} planner
 * @property {Remote} executor
 * @property {Remote} ingress the app socket's
 * @property {Remote<{ swiss(): string }>} entropy for plan ids
 * @property {string} secret what a caller shows
 */

/** @param {number} status @param {unknown} data */
const json = (status, data) =>
  harden({
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });

/** @satisfies {BuildRootObject<Params>} */
export const buildRootObject = (
  { E, Far, zone },
  { planner, executor, ingress, entropy, secret },
) => {
  /** @type {MapStore<string, { seq: number, plan: Plan }>} plans awaiting approval, by id */
  const pending = zone.mapStore('pending');
  /** @type {MapStore<string, number>} the last plan's sequence number */
  const counters = zone.mapStore('counters');

  /** Forget the oldest plans, past MAX_PENDING. */
  const trim = () => {
    while (pending.getSize() > MAX_PENDING) {
      let oldest = '';
      let least = Infinity;
      for (const [id, { seq }] of pending.entries())
        if (seq < least) [oldest, least] = [id, seq];
      pending.delete(oldest);
    }
  };

  const robot = harden({
    /** The repo's labels. */
    labels: () => E(executor).labels(),
    /**
     * The repo's issues, newest first.
     *
     * @param {{ state?: 'open' | 'closed', labels?: string[] }} [query]
     */
    issues: (query = {}) => E(executor).list(query),
    /**
     * A plan for `text`, kept under a new id until it's approved or
     * discarded. Nothing is done.
     *
     * @param {unknown} text what the owner writes
     */
    async propose(text) {
      if (typeof text !== 'string' || !text.trim())
        throw Error('propose: say what you want, as text');
      const labels = await E(executor).labels();
      /** @type {Plan} */
      const plan = await E(planner).propose(text, { labels });
      const id = await E(entropy).swiss();
      const seq = (counters.has('seq') ? counters.get('seq') : 0) + 1;
      if (counters.has('seq')) counters.set('seq', seq);
      else counters.init('seq', seq);
      pending.init(id, harden({ seq, plan }));
      trim();
      return harden({ id, ...plan });
    },
    /**
     * Carry out the plan kept under `id`, and forget it.
     *
     * @param {unknown} id
     */
    async approve(id) {
      if (typeof id !== 'string' || !pending.has(id))
        throw Error(`approve: no plan ${JSON.stringify(id)}`);
      const { plan } = pending.get(id);
      // forgotten first, so it can't run twice
      pending.delete(id);
      const outcomes = await E(executor).run(plan);
      return harden({ id, outcomes });
    },
    /** Forget the plan kept under `id`. @param {unknown} id */
    discard(id) {
      if (typeof id !== 'string' || !pending.has(id))
        throw Error(`discard: no plan ${JSON.stringify(id)}`);
      pending.delete(id);
      return harden({ id });
    },
  });
  /** @typedef {keyof typeof robot} Method */
  const methods = new Set(Object.keys(robot));

  /** @param {string} body */
  const rpc = async body => {
    /** @type {unknown} */
    let call;
    try {
      call = JSON.parse(body);
    } catch {
      return json(400, { error: 'the body is JSON' });
    }
    if (typeof call !== 'object' || call === null || Array.isArray(call))
      return json(400, { error: 'the body is a JSON object' });
    const { secret: shown, method, args = [] } = /** @type {any} */ (call);
    if (shown !== secret) return json(401, { error: 'unauthorized' });
    if (typeof method !== 'string' || !methods.has(method))
      return json(400, { error: `no method ${JSON.stringify(method)}` });
    if (!Array.isArray(args)) return json(400, { error: 'args is an array' });
    try {
      const fn = /** @type {(...a: unknown[]) => unknown} */ (
        robot[/** @type {Method} */ (method)]
      );
      return json(200, { ok: await fn(...args) });
    } catch (e) {
      return json(502, { error: /** @type {Error} */ (e).message });
    }
  };

  const makeHandler = zone.exoClass('Handler', undefined, () => ({}), {
    /** @param {HttpRequest} request */
    async handle({ method, path, body }) {
      if (method === 'POST' && path === '/rpc') return rpc(body);
      return json(404, { error: 'not found' });
    },
  });
  zone.makeOnce('served', () => {
    const handler = makeHandler();
    E(ingress).serve(handler);
    return handler;
  });

  return Far('backlogApp', {
    /** How many plans await approval. */
    pending: () => pending.getSize(),
  });
};
