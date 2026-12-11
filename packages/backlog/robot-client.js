/**
 * The robot, as the app vat (app.js) serves it on the app socket: each
 * method a `POST /rpc` showing the app's secret. What the proxy
 * (proxy.js) holds.
 */

/**
 * What the robot offers.
 *
 * @typedef {object} Robot
 * @property {() => Promise<string[]>} labels
 * @property {(query?: { state?: 'open' | 'closed', labels?: string[] }) => Promise<unknown[]>} issues
 * @property {(text: string) => Promise<{ id: string, summary: string, steps: unknown[] }>} propose
 * @property {(id: string) => Promise<{ id: string, outcomes: unknown[] }>} approve
 * @property {(id: string) => Promise<{ id: string }>} discard
 */

/**
 * @param {object} io
 * @param {string} io.url the app socket's `/rpc`
 * @param {string} io.secret the app's
 * @param {typeof fetch} io.fetch
 * @returns {Robot}
 */
export const makeRobotClient = ({ url, secret, fetch }) => {
  /** @param {string} method @param {unknown[]} args */
  const call = async (method, args) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret, method, args }),
    });
    const text = await res.text();
    /** @type {any} */
    let answer;
    try {
      answer = JSON.parse(text);
    } catch {
      throw Error(`the app answered ${res.status}: ${text.slice(0, 200)}`);
    }
    if (res.status !== 200)
      throw Error(answer?.error ?? `the app answered ${res.status}`);
    return answer.ok;
  };
  return harden({
    labels: () => call('labels', []),
    issues: (query = {}) => call('issues', [query]),
    propose: text => call('propose', [text]),
    approve: id => call('approve', [id]),
    discard: id => call('discard', [id]),
  });
};
