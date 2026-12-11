/**
 * The backlog robot's boot vat: the kernel starts it from this directory,
 * and it keeps the robot's secrets, the LLM bridge's and GitHub's, in its
 * durable store, so they live in the kernel and nowhere else once the
 * operator has handed them in. It makes, or upgrades when their code
 * changed, the vats that use them, and hands each only what it needs:
 *
 * - a WebApp at the bridge, over the `lan` device, with the secret in its
 *   headers; an Llm over that; a planner holding the Llm;
 * - WebApps at the repo's `/issues` and `/labels`, over the device that
 *   reaches GitHub, with the token in their headers; an executor holding
 *   those;
 * - the app (app.js), holding the planner, the executor, the app socket,
 *   entropy for plan ids, and the secret the proxy shows it.
 *
 * Its own modules come from this directory (the boot directory); toybox's
 * webapp.js, from the source directory.
 *
 * The operator, on the admin socket, calls `configure({ bridge, repo })`
 * once; after that each start of the kernel makes or upgrades the vats
 * from what it kept.
 */

/**
 * @import { BuildRootObject, MapStore, Remote } from '@vattr/toybox/src/types.js';
 */

/**
 * Where the bridge is, and the secret it wants.
 *
 * @typedef {{ url: string, secret: string }} Bridge
 */
/**
 * Where an executor's GitHub is: its API's origin, a repo, a token for
 * it, and the device that reaches it (`lan` for localhost, `fetch` for
 * the internet).
 *
 * @typedef {{ api: string, name: string, token: string, device: 'lan' | 'fetch' }} Repo
 */
/**
 * What the operator hands in, and the app secret made for it.
 *
 * @typedef {{ bridge: Bridge, repo?: Repo, appSecret: string }} Settings
 */

/**
 * @typedef {object} Params
 * @property {Remote} vatAdmin
 * @property {Remote<{ getBundleCap(name: string): Promise<Remote> }>} bundles the boot directory's: this one
 * @property {Remote<{ getBundleCap(path: string): Promise<Remote> }>} source the source directory's: toybox's examples/
 * @property {Remote<{ swiss(): string }>} entropy
 * @property {Remote} ingress the app socket's
 * @property {Remote} fetch the internet
 * @property {Remote} lan this host's loopback, in backlog's config.capnp
 */

/** @typedef {{ root: Remote, adminNode: Remote, bundle: Remote }} Kept */

/** The headers GitHub wants, with `token`. @param {string} token */
export const githubHeaders = token =>
  harden({
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
    // GitHub refuses a request without one
    'user-agent': 'vattr97-backlog',
    'x-github-api-version': '2022-11-28',
  });

/** @param {unknown} x @param {string} what */
const str = (x, what) => {
  if (typeof x !== 'string' || !x)
    throw Error(`configure: ${what} is a string`);
  return x;
};

/**
 * `given`, what the operator hands in, checked.
 *
 * @param {any} given
 * @returns {Omit<Settings, 'appSecret'>}
 */
const checked = given => {
  const { bridge, repo } = given ?? {};
  const b = {
    url: str(bridge?.url, 'bridge.url'),
    secret: str(bridge?.secret, 'bridge.secret'),
  };
  if (repo === undefined) return harden({ bridge: b });
  if (repo.device !== 'lan' && repo.device !== 'fetch')
    throw Error('configure: repo.device is lan or fetch');
  return harden({
    bridge: b,
    repo: {
      api: str(repo.api, 'repo.api'),
      name: str(repo.name, 'repo.name'),
      token: str(repo.token, 'repo.token'),
      device: repo.device,
    },
  });
};

/** @type {BuildRootObject<Params>} */
export const buildRootObject = (
  { E, Far, zone },
  { vatAdmin, bundles, source, entropy, ingress, fetch, lan },
) => {
  /** @type {MapStore<string, Kept>} each vat this one made, by role */
  const vats = zone.mapStore('vats');
  /** @type {MapStore<string, Settings>} under `robot`, once configured */
  const settings = zone.mapStore('settings');
  /** @type {MapStore<string, Remote>} objects made once, by name */
  const made = zone.mapStore('made');

  /**
   * The object `name`, made by `make` the first time.
   *
   * @param {string} name
   * @param {() => Promise<Remote>} make
   */
  const once = async (name, make) => {
    if (!made.has(name)) {
      const obj = await make();
      if (!made.has(name)) made.init(name, obj);
    }
    return made.get(name);
  };

  /**
   * The root of the vat `role`, made from `bundle` with the params
   * `makeParams` answers if there's none yet, or upgraded to `bundle` if
   * its code changed.
   *
   * @param {string} role
   * @param {Promise<Remote>} bundleP
   * @param {() => Promise<object>} makeParams for a new vat
   */
  const ensure = async (role, bundleP, makeParams) => {
    const bundle = await bundleP;
    if (!vats.has(role)) {
      const params = await makeParams();
      const { root, adminNode } = await E(vatAdmin).createVat(bundle, params);
      vats.init(role, harden({ root, adminNode, bundle }));
      return root;
    }
    const kept = vats.get(role);
    // the same code gives the same bundleCap, so the same presence
    if (kept.bundle !== bundle) {
      await E(kept.adminNode).upgrade(bundle);
      vats.set(role, harden({ ...kept, bundle }));
    }
    return kept.root;
  };
  /** @param {string} name */
  const own = name => E(bundles).getBundleCap(name);
  const webAppCode = () => E(source).getBundleCap('webapp.js');

  /** Make the robot's vats from the settings, or upgrade them. */
  const wire = async () => {
    const { bridge, repo, appSecret } = settings.get('robot');
    const lanWebApps = await ensure('lanWebApps', webAppCode(), async () => ({
      egress: lan,
    }));
    const llms = await ensure('llms', own('llm.js'), async () => ({}));
    // the planner gets the Llm, and nothing else
    const planner = await ensure('planner', own('planner.js'), async () => ({
      llm: await once('llm', async () => {
        const endpoint = await E(
          E(lanWebApps).makeWebApp(bridge.url),
        ).withHeaders({ authorization: `Bearer ${bridge.secret}` });
        return E(llms).makeLlm(endpoint);
      }),
    }));
    if (!repo) return;

    // the executor gets two WebApps with the token in their headers, one at
    // the repo's issues, one at its labels, and nothing else
    const githubWebApps = await ensure(
      'githubWebApps',
      webAppCode(),
      async () => ({ egress: repo.device === 'lan' ? lan : fetch }),
    );
    const headers = githubHeaders(repo.token);
    /** @param {string} path */
    const at = path =>
      E(githubWebApps).makeWebApp(
        `${repo.api}/repos/${repo.name}/${path}`,
        headers,
      );
    const executor = await ensure('executor', own('executor.js'), async () => ({
      issues: await at('issues'),
      labels: await at('labels'),
    }));
    await ensure('app', own('app.js'), async () => ({
      planner,
      executor,
      ingress,
      entropy,
      secret: appSecret,
    }));
  };

  /** @param {string} role */
  const rootOf = role => (vats.has(role) ? vats.get(role).root : undefined);

  return Far('backlogBoot', {
    /** On each start of the kernel: make the vats, or upgrade them. */
    async start() {
      if (settings.has('robot')) await wire();
    },
    /** Whether the operator has handed the secrets in. */
    configured: () => settings.has('robot'),
    /**
     * Keep the bridge's URL and secret, and maybe a repo and its token, and
     * make the robot's vats over them. Once: they can't be changed after.
     *
     * @param {{ bridge: Bridge, repo?: Repo }} given
     */
    async configure(given) {
      if (settings.has('robot')) throw Error('configure: already configured');
      const { bridge, repo } = checked(given);
      const appSecret = await E(entropy).swiss();
      if (settings.has('robot')) throw Error('configure: already configured');
      settings.init(
        'robot',
        harden({ bridge, ...(repo ? { repo } : {}), appSecret }),
      );
      await wire();
    },
    /** The secret the proxy shows the app, for the operator to hand it. */
    appSecret: () => settings.get('robot').appSecret,
    /** The planner, for the operator. */
    planner: () => rootOf('planner'),
    /** The executor, for the operator; none without a repo. */
    executor: () => rootOf('executor'),
  });
};
