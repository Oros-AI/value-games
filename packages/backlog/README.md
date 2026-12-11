# Backlog robot

Turns what you write ("the login 500s, file it as a bug; #12 will take a
few days") into changes to a GitHub repo's issues: an LLM plans, and a
separate vat carries the plan out. Each part holds only what it needs, so
a confused or prompt-injected model can at worst propose a bad plan, and a
bad plan can at worst create or label issues in that one repo.

```
            what you write
                  │
  boot.js ────────┼──────────────────────────────────────────────┐
  (keeps every    ▼                                              │
   secret)   planner.js ── Llm (llm.js) ── WebApp ── lan ──► LLM bridge (llm-bridge/) ──► Claude
                  │  plan: data, of a fixed shape
                  ▼
             executor.js ── WebApp …/issues ─┐
                         └─ WebApp …/labels ─┴── fetch ──► api.github.com ──► your repo
                                                                                 │
                                                       project auto-add ◄────────┘
```

| File          | What it holds                                                        | What it can do                                                                |
| ------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `boot.js`     | the bridge's secret, the token, the kernel's vatAdmin and devices    | make, or upgrade, every vat below, each with only what it needs               |
| `app.js`      | a planner, an executor, the app socket, plans awaiting approval      | serve the robot to whoever shows the app's secret                             |
| `planner.js`  | an `Llm`                                                             | turn words into a plan; nothing else                                          |
| `llm.js`      | a WebApp at the bridge, with its secret                              | ask the model, as text or JSON                                                |
| `executor.js` | a WebApp at the repo's `/issues`, one at its `/labels`, with a token | create issues (with labels), add labels, list issues and labels, in that repo |
| `llm-bridge/` | your Claude subscription                                             | answer; see [its README](llm-bridge/README.md)                                |

A plan's steps are one of:

| Step          | Fields                                      | GitHub call                                    |
| ------------- | ------------------------------------------- | ---------------------------------------------- |
| `createIssue` | `title`, maybe `body` and `labels`          | `POST /repos/{owner}/{repo}/issues`            |
| `label`       | `issue` (a number), `labels` (at least one) | `POST /repos/{owner}/{repo}/issues/{n}/labels` |
| `list`        | maybe `state` (`open`/`closed`), `labels`   | `GET /repos/{owner}/{repo}/issues`             |

Labels must already exist in the repo: the app reads them from the
executor and gives them to the planner, the model is asked to use only
those, and both the planner and the executor refuse any other. The
executor reads up to 1,000 labels (ten pages). A `label` step must name an
issue: the executor refuses a pull request (GitHub labels them through the
same path) or a number with no issue, before any step runs. Closing,
commenting, and removing labels aren't steps; the model is told to say so.

## GitHub setup

What we used for a private repo and a project owned by a user:

1. **A fine-grained token**, at
   https://github.com/settings/personal-access-tokens/new:
   - Repository access: **Only select repositories**, the backlog repo.
   - Repository permissions: **Issues: Read and write** (Metadata turns
     on by itself, read-only). Nothing else.
2. **Save it** where only you can read it, without it showing anywhere,
   with the token on your clipboard:
   ```sh
   mkdir -p ~/.config/vattr97 && pbpaste > ~/.config/vattr97/gh-token && chmod 600 ~/.config/vattr97/gh-token
   ```
3. **The project adds new issues itself:** in the project, **⋯ →
   Workflows → Auto-add to project → Edit**, the backlog repo, filter
   `is:issue`, **Save and turn on workflow**.

Why the project does the adding: fine-grained tokens can't reach a project
owned by a user (there is no Projects permission for it; the API answers
403 "Resource not accessible by personal access token"). Auto-add keeps the
robot's token to Issues on one repo. The same goes for a project's Status
field: set it with the project's own workflows (e.g. "Item added to
project → Todo").

To try the token by hand:

```sh
T=$(cat ~/.config/vattr97/gh-token)
curl -s -H "Authorization: Bearer $T" https://api.github.com/repos/OWNER/REPO/labels | jq '.[].name'
```

## Run it

From `packages/backlog`, with Node 22 or newer:

```sh
yarn test   # builds toybox, then runs every test below

yarn workspace @vattr/toybox run build   # once, and after changes to toybox's src/
T='node --import @vattr/toybox/src/node-lockdown.js --test'

# in one process: the bridge, the Llm, the planner, the executor
$T test/llm.test.js test/executor.test.js

# in workerd, a host wiring it all, with a scripted model and a fake GitHub
$T test/backlog.test.js
```

Against a real model: add `LLM_LIVE=1` to use `claude` on this machine,
or start the bridge ([llm-bridge/README.md](llm-bridge/README.md)) and add
`LLM_BRIDGE_URL=http://127.0.0.1:8790/ask LLM_BRIDGE_SECRET=...`.

Against your real repo too, which **files a real issue** there:

```sh
LLM_LIVE=1 GITHUB_REPO=OWNER/REPO GITHUB_TOKEN_FILE=~/.config/vattr97/gh-token \
  GITHUB_LABEL=multiple-days \
  $T --test-name-pattern 'files a labeled issue' test/backlog.test.js
```

It reads the repo's labels, asks the model for an issue titled
"vattr97 test: the robot planned and filed this" with `GITHUB_LABEL` (or
the repo's first label), and has the executor file it. With auto-add on,
it shows up in the project too. Close it by hand: the robot can't.

## Talk to it: the robot app and its proxy

```
chat app / curl ──HTTP──► proxy ──HTTP + app secret──► app socket ──► toybox: app.js, planner, executor
                     (serve-proxy.js)                 (serve-app.js; boot.js made them)
```

- **The robot app** (`serve-app.js`) starts a toybox whose state is kept
  in `STATE_DIR` (`~/.local/state/backlog-robot` by default), booted from
  this directory: the kernel starts `boot.js`, the boot vat, which makes
  the vats, or upgrades those whose code changed. On the first run,
  `serve-app.js` hands the boot vat the bridge's secret and the GitHub
  token, from its environment; the boot vat keeps them, in the kernel,
  and later runs need neither. The app vat (`app.js`) serves the robot on
  the app socket, `http://127.0.0.1:8794/rpc`, only to callers showing
  the app's secret, which the boot vat made; `serve-app.js` writes it to
  `STATE_DIR/app-secret`. Plans awaiting approval are kept in the app
  vat's durable store, so they outlive a restart.
- **The proxy** (`serve-proxy.js`, `proxy.js`, `robot-client.js`) is
  where chat apps talk: plain HTTP and JSON on `http://127.0.0.1:8792`,
  passed on to the app. It holds the app's secret and address, and none
  of the robot's secrets; it can do what the app offers and nothing else.

So a process on the host can't skip the proxy and approve plans at the
app: it would need the app's secret. Give the proxy its own
`PROXY_SECRET` to decide who may use it.

With the LLM bridge running ([llm-bridge/README.md](llm-bridge/README.md)),
from `packages/backlog`, in two terminals:

```sh
yarn workspace @vattr/toybox run build

# the first run hands the boot vat its secrets; later ones need only `node serve-app.js`
LLM_BRIDGE_SECRET=... GITHUB_REPO=OWNER/REPO GITHUB_TOKEN_FILE=~/.config/vattr97/gh-token \
  node serve-app.js

node serve-proxy.js   # PROXY_SECRET=... to require a bearer secret
```

The secrets can't be changed once handed in: to start over, stop the app
and remove `STATE_DIR`.

Then:

```sh
P=http://127.0.0.1:8792
curl -s $P/labels
curl -s "$P/issues?state=open&labels=bug"

# plan: nothing is done yet
curl -s $P/plan -d '{"text": "the login 500s, file it as a bug"}'
# → { "id": "…", "summary": "…", "steps": [ … ] }

# approve it, by id: now the issue is filed
curl -s $P/approve -d '{"id": "…"}'
# → { "id": "…", "outcomes": [ { "op": "createIssue", "number": 72, "url": "…", "labels": ["bug"] } ] }

# or forget it
curl -s $P/discard -d '{"id": "…"}'
```

| Route           | Body / query                     | Answer                   |
| --------------- | -------------------------------- | ------------------------ |
| `POST /plan`    | `{"text": "…"}`                  | `{ id, summary, steps }` |
| `POST /approve` | `{"id": "…"}`                    | `{ id, outcomes }`       |
| `POST /discard` | `{"id": "…"}`                    | `{ id }`                 |
| `GET /issues`   | `?state=open\|closed&labels=a,b` | issues, newest first     |
| `GET /labels`   |                                  | the repo's labels        |

A plan runs once; approving it again answers 502 `approve: no plan`.
Errors from the robot (a refused plan, GitHub's answer) come back as 502
with `{ "error": … }`; a malformed request, 400; a wrong proxy secret, 401.

## What the boot vat does

`boot.js`, once configured, and again on each start of the kernel; in
short:

```js
// the LLM side: the bridge's URL and secret stay in the boot vat
const endpoint = await E(E(lanWebApps).makeWebApp(bridge.url)).withHeaders({ authorization: `Bearer ${bridge.secret}` });
const planner = ensure('planner', own('planner.js'), { llm: await E(llms).makeLlm(endpoint) });

// the GitHub side: so does the token
const headers = { authorization: `Bearer ${token}`, 'user-agent': 'vattr97-backlog', ... };
const executor = ensure('executor', own('executor.js'), {
  issues: await E(githubWebApps).makeWebApp(`https://api.github.com/repos/${repo}/issues`, headers),
  labels: await E(githubWebApps).makeWebApp(`https://api.github.com/repos/${repo}/labels`, headers),
});

// the app: what the owner writes, on the app socket
ensure('app', own('app.js'), { planner, executor, ingress, entropy, secret });
```

`ensure` makes a vat the first time, and upgrades it when its code
changed. `test/backlog.test.js` (`setUp`) plays the operator: it
configures the boot vat over an admin session, and restarts the whole
toybox on the same state.

GitHub refuses requests without a `user-agent`, so the headers need one.
