/**
 * The robot app, a vat: it serves the app socket, where chat apps (and
 * curl) talk, and keeps plans by id until they're approved, so nothing is
 * done that the owner didn't see first. It holds a planner and an
 * executor, the app socket's ingress, entropy for plan ids, and the
 * secret a caller shows; nothing else. The boot vat (boot.js) makes it.
 *
 * Every route is a POST of a JSON object holding `secret`, since a vat
 * sees no request headers:
 *
 *     POST /plan    { secret, text }               → { id, summary, steps }   plans; nothing is done
 *     POST /approve { secret, id }                 → { id, outcomes }         carries that plan out
 *     POST /discard { secret, id }                 → { id }                   forgets it
 *     POST /issues  { secret, state?, labels? }    → [{ number, title, state, labels, url }]
 *     POST /labels  { secret }                     → [name]
 *
 * It answers 200 with the result, or `{ "error": … }`: 401 without the
 * secret, 400 for a malformed request, 404 for no such route, 502 when
 * the robot refuses or GitHub does. Plans are kept in the vat's durable
 * store, so they outlive a restart.
 */

/**
 * @import { BuildRootObject, HttpRequest, MapStore, Remote } from '@vattr/toybox/src/types.js';
 * @import { Plan } from './planner.js';
 */

/** The most plans it keeps waiting for approval; the oldest goes first. */
export const MAX_PENDING = 20;

/** The routes, for a 404's answer. */
export const ROUTES = harden([
  'POST /plan',
  'POST /approve',
  'POST /discard',
  'POST /issues',
  'POST /labels',
]);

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

/** A malformed request's error, answered 400. */
class BadRequest extends Error {}

/** @param {unknown} x @returns {x is Record<string, unknown>} */
const isRecord = x => typeof x === 'object' && x !== null && !Array.isArray(x);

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

  /** @param {Record<string, unknown>} req */
  const idOf = req => {
    if (typeof req.id !== 'string') throw new BadRequest('id is a string');
    return req.id;
  };

  /** @type {Record<string, (req: Record<string, unknown>) => Promise<unknown>>} */
  const routes = {
    /** The repo's labels. */
    '/labels': async () => E(executor).labels(),
    /** The repo's issues, newest first. */
    async '/issues'({ state, labels }) {
      if (state !== undefined && state !== 'open' && state !== 'closed')
        throw new BadRequest('state is open or closed');
      if (
        labels !== undefined &&
        !(Array.isArray(labels) && labels.every(l => typeof l === 'string'))
      )
        throw new BadRequest('labels is an array of strings');
      return E(executor).list(
        harden({ ...(state ? { state } : {}), ...(labels ? { labels } : {}) }),
      );
    },
    /**
     * A plan for `text`, kept under a new id until it's approved or
     * discarded. Nothing is done.
     */
    async '/plan'({ text }) {
      if (typeof text !== 'string') throw new BadRequest('text is a string');
      if (!text.trim()) throw Error('propose: say what you want, as text');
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
    /** Carry out the plan kept under `id`, and forget it. */
    async '/approve'(req) {
      const id = idOf(req);
      if (!pending.has(id))
        throw Error(`approve: no plan ${JSON.stringify(id)}`);
      const { plan } = pending.get(id);
      // forgotten first, so it can't run twice
      pending.delete(id);
      const outcomes = await E(executor).run(plan);
      return harden({ id, outcomes });
    },
    /** Forget the plan kept under `id`. */
    async '/discard'(req) {
      const id = idOf(req);
      if (!pending.has(id))
        throw Error(`discard: no plan ${JSON.stringify(id)}`);
      pending.delete(id);
      return harden({ id });
    },
  };

  /** @param {HttpRequest} request */
  const serve = async ({ method, path, body }) => {
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (method !== 'POST' || !route)
      return json(404, { error: 'not found', routes: ROUTES });
    /** @type {unknown} */
    let req;
    try {
      req = JSON.parse(body);
    } catch {
      return json(400, { error: 'the body is JSON' });
    }
    if (!isRecord(req))
      return json(400, { error: 'the body is a JSON object' });
    if (req.secret !== secret) return json(401, { error: 'unauthorized' });
    try {
      return json(200, await route(req));
    } catch (e) {
      const { message } = /** @type {Error} */ (e);
      return json(e instanceof BadRequest ? 400 : 502, { error: message });
    }
  };

  const makeHandler = zone.exoClass('Handler', undefined, () => ({}), {
    /** @param {HttpRequest} request */
    handle(request) {
      return serve(request);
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
