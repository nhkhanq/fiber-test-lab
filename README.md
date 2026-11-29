# Fiber Test Lab

Forcing a real Fiber Network failure on demand is one of the hardest things to do reliably:
you cannot make a peer go offline mid-payment, drain a channel to an exact balance, expire an
invoice, hold a payment open across a node restart, or force-close a channel and wait out its
delay, on a shared public testnet, and have it happen the same way twice. Fiber Test Lab
solves this by reproducing every one of those failure modes deterministically, using real
Fiber Network Node (FNN) processes and a real CKB devnet running entirely on your own machine.

To prove this is not a mock, the package is published on npm and consumed the same way any
real dependency would be: installed into a separate project, imported, and used to drive
assertions against real Docker containers. No RPC response is faked and no failure is
hand-written; every scenario is a live payment or routing attempt against a real Fiber node,
classified from the node's own raw error.

Try it or read the source:

- npm package: [npmjs.com/package/fiber-test-lab](https://www.npmjs.com/package/fiber-test-lab) (`npm install fiber-test-lab`)
- GitHub repository: [github.com/nhkhanq/fiber-test-lab](https://github.com/nhkhanq/fiber-test-lab)

Built for the "Gone in 60ms" Fiber Network hackathon, Category 2 (Node, Routing, and
Diagnostics Infrastructure).

## What Fiber Test Lab does

1. Declare a scenario: a YAML file listing the nodes, the channels between them, a sequence of
   seed actions (a payment, a held invoice, a killed node, a force-close), and the expected
   outcome.
2. Run it: `fiber-lab up <scenario>` generates a Docker Compose topology for that scenario,
   starts real FNN nodes and a CKB devnet in an isolated network, and waits for every node to
   report healthy.
3. Force the real failure: the seeder executes the scenario's actions against the live nodes,
   over the same JSON-RPC interface a production integration would use, so the failure is
   whatever the protocol actually returns, not a simulation of it.
4. Classify the result: FNN returns the same generic JSON-RPC error code for every failure, so
   Fiber Test Lab classifies the raw message (and, where the message is ambiguous, an
   out-of-band signal such as peer connectivity) into a stable `ErrorCategory`, then compares
   it against the scenario's `expect` block.
5. Consume it from anywhere: any Node.js project can `npm install fiber-test-lab` and drive
   the same scenarios through `fiber-test-lab/test-kit`, feeding the real classified result
   directly into its own business logic under test.

This document is the full reference for that package: installation, the CLI, the scenario
file format, and the complete test-kit API with every parameter and the failure cases each one
is meant to cover. The architecture and design rationale follow below the table of contents.

## Table of contents

- Architecture
- The test-kit flow
- Design notes
- Requirements
- Installation
- Using it from your project
- Pinned versions
- Quick start with the CLI
- CLI command reference
- Run viewer
- Scenario file reference
- Built-in scenarios
- Writing a custom scenario
- test-kit API reference
  - setupScenario
  - ScenarioContext
  - expectPaymentSucceeds
  - expectPaymentFails
  - expectChannelState
  - expectBalance, expectFee, expectInvoiceStatus, expectOnchainCapacity
  - subscribePayments and ctx.watchPayments
- Error category reference
- Run-log reference
- Determinism and version pinning
- Continuous integration
- License

## Architecture

Everything is generated per run and isolated by a run-id, so nothing is shared between
scenarios and nothing has to be cleaned up by hand.

```
[Scenario YAML] --> [fiber-lab CLI / test-kit] --> [Generated docker-compose.yml]
                             |                                |
                             | 1. validate with zod           v
                             | 2. generate a run-id     [Isolated network: flab_<run-id>]
                             | 3. wait for READY               |
                             |                     +------------+------------+
                             |                     |            |            |
                             |               [FNN alice]  [FNN bob]  [FNN charlie]
                             |                     |            |            |
                             |                     +------------+------------+
                             |                                  |
                             v                          [CKB devnet container]
                    [Run-log JSON file]
                 (.fiber-lab/runs/<runId>.json)
```

No container binds a port to the host by default; RPC access from the CLI or the test-kit
goes through an ephemeral port map that is opened for the duration of the run and closed on
`reset`. Every RPC call made against every node, successful or not, is appended to the
run-log, which is the only record left once the containers are gone.

## The test-kit flow

This is the flow that matters most for adoption: a project that has nothing to do with this
repository installs `fiber-test-lab`, and uses it to test its own code against a real Fiber
failure.

```
[Consumer project]      [test-kit]              [Docker: FNN + CKB devnet]     [Consumer's own logic]
       |                     |                              |                          |
       |-- setupScenario --->|                               |                          |
       |                     |-- up: build topology,         |                          |
       |                     |   open channels, run seed --->|                          |
       |                     |<---- real RPC responses -------|                          |
       |                     |-- classify raw FNN error                                  |
       |                     |   into an ErrorCategory                                   |
       |<-- ctx.expectation.reason.actual (e.g. "peer_offline") -----------------------> |
       |                                                                        decideRetry(reason), etc.
       |-- assert against the real result ------------------------------------------------|
       |-- ctx.reset() ----->|                               |                          |
       |                     |-- docker compose down -------->|                          |
```

A working example of this is a small companion project built to validate the package after
publishing: a Fiber payment retry policy (`decideRetry(attempt, reason)`, deciding whether a
failed payment should be retried, and how) tested against `fiber-test-lab` installed from the
public registry. Running its test suite caught a real off-by-one bug in the policy's default
branch before the policy code shipped anywhere else, because the failure it was tested against
was a real one, not an assumption about what Fiber's error might look like.

## Design notes

**Why a self-built CKB devnet instead of a shared testnet.** Determinism requires control over
every account, every balance, and every block. A shared devnet or public testnet cannot
guarantee that a channel has exactly the outbound balance a scenario needs, or that a peer
can be forced offline at the exact moment a payment is in flight. Each `up` builds its own CKB
genesis, funds accounts directly from it, and runs on an isolated Docker network named after
its run-id, so two runs of the same scenario never interfere with each other and always start
from the same state.

**Why the Fiber contracts are deployed by a transaction, not baked into genesis.** A browser Fiber
node (fiber-js, compiled to wasm) builds genesis from the chain spec it is handed as a string, and
cannot read files. A chain spec that loads contract binaries from disk therefore gives it a genesis
that is not the lab's, and it never starts. So the genesis holds only CKB's bundled cells and the
funded accounts, and `up` deploys `auth`, `funding-lock`, `commitment-lock` and `simple_udt` in one
transaction from the dev-chain faucet, as a testnet does. Every node is told where they are through
`fiber.scripts`. The deployed cells sit under a lock nobody can sign for.

**Why there is one RUSD per run.** Every RUSD in a run is issued by the faucet, so a token minted to
one node is the same token as one minted to another, and a RUSD payment can cross more than one
channel. When each node issued its own, two channels opened by different nodes carried two
different tokens and a multi-hop RUSD payment found no route.

**Why the lab mines the blocks itself.** No miner runs in the devnet by default. Blocks exist only
when the lab asks for them through `generate_block`, which is the approach FNN's own end-to-end
suite takes. While it waits for something on-chain, such as a funding transaction reaching its
four confirmations, the lab mines every 200 ms, so opening a channel takes about 3 seconds instead
of 35. Between steps the chain stands still, so nothing changes under a test by accident, and a
test can jump over a force-close delay with `advance_epochs`. A scenario for an application that
opens channels on its own, and expects blocks to keep coming, sets `chain.mining: auto`.

**Why a payment's fee is the only reliable signal of a routed hop.** FNN's `get_payment` does
not return the route a payment took. The only observable difference between a direct payment
and one routed through an intermediary is the fee: `0x0` for a direct channel, and a non-zero
value for a payment that passed through an intermediary and paid its routing fee. The
`two-hop-route` scenario's `routeHops` expectation is verified against this fee, not against
any field FNN exposes directly.

**Why `peer_offline` cannot be classified from the error message alone.** FNN always returns
JSON-RPC error code -32000 regardless of cause, and an offline peer produces the exact same
"max outbound liquidity 0" message as a channel that is simply out of capacity
(`insufficient_outbound`). The two are only distinguishable by checking whether the target is
still present in the sender's `list_peers` output at the moment the payment fails, which is
why that check runs before the raw message is even inspected. See the Error category
reference below for the full classification table.

## Requirements

- Docker with Compose v2 available as `docker compose`.
- Node.js 20.6 or later.
- Enough local resources to run one CKB devnet plus the scenario's FNN nodes per active
  scenario. Scenarios do not share containers with each other. Three nodes is the comfortable
  size; up to five are allowed by default, a project can raise that to fourteen (the accounts genesis
  funds), and a scenario above three prints a warning. Eight nodes take about three minutes to come
  up and need roughly 1 GB of memory.

`fiber-lab doctor` checks all of this and says what is missing.

No separate build step is required. The package ships TypeScript source and runs directly
through `tsx`, which is installed as a regular dependency.

## Installation

Install the package into any Node.js project:

```bash
npm install --save-dev fiber-test-lab
```

Each release pins one FNN release, and the npm tags mean the same as they do for
`@nervosnetwork/fiber-js`:

| Command | Runs |
|---|---|
| `npm install --save-dev fiber-test-lab` | The current stable FNN release (tag `latest`) |
| `npm install --save-dev fiber-test-lab@next` | The newest FNN release candidate (tag `next`) |

`npx fiber-lab doctor` prints the FNN version a project will run. To run a different FNN release with
the same package, set `fnnVersion` (see [Configuration](#configuration)).

This adds two things to the project:

- A `fiber-lab` binary in `node_modules/.bin`, runnable through `npx fiber-lab <command>`.
- A library export at `fiber-test-lab/test-kit` for use from application or test code.

Docker is required on the machine actually running the scenarios (the developer's machine or
a CI runner), not on the machine that only imports `fiber-test-lab/test-kit` as a type or
build dependency.

## Using it from your project

There are three ways in, and all of them drive the same real nodes.

### From a JavaScript or TypeScript test

`fiber-test-lab/test-kit` needs no configuration under Vitest or `node:test`, from TypeScript or
plain JavaScript. CommonJS code reaches it through `await import()`. Types ship as `.d.ts` files and
work under `Bundler` and `NodeNext` resolution.

```typescript
import { test } from "node:test";
import { expectBalance, setupScenario } from "fiber-test-lab/test-kit";

test("a tip reaches the creator", async () => {
  const ctx = await setupScenario({
    name: "tip",
    nodes: ["fan", "creator"],
    channels: [{ from: "fan", to: "creator", capacity: 500 }],
  });
  try {
    await ctx.pay("fan", "creator", 25);
    await expectBalance(ctx, { node: "creator", local: 25 });
  } finally {
    await ctx.reset();
  }
});
```

Jest cannot load the package directly, because its module system cannot run the TypeScript entry. A
Jest suite can drive the lab through the CLI, as below.

### From any other language

Everything a test needs is a CLI command that prints JSON. `fiber-lab up <scenario> --json` returns an
`environment` object with each node's RPC endpoint, pubkey, funded key and WebSocket address, the CKB
endpoint, the deployed contracts and the run's RUSD. `fiber-lab env` prints the same again, as JSON or `KEY=value` lines. Your test then
talks to the nodes over JSON-RPC, and forces states through `fiber-lab node`, `peer`, `chain` and
`channel`, each of which lands in the run-log.

`examples/python/test_payments.py` is a complete example using only the Python standard library.

### As an environment for your application

A scenario with no `seed` needs no expectations: it brings up nodes and channels and leaves them for
your application. `fiber-lab up` returns once gossip has reached every node, so the first payment your
code sends can already route. If your application opens channels itself, set `chain.mining: auto` so
that blocks keep coming.

```yaml
name: my-app-env
nodes: [wallet, merchant]
channels:
  - { from: wallet, to: merchant, capacity: 500 }
chain:
  mining: auto
```

### From a browser Fiber node

A browser node (`@nervosnetwork/fiber-js`) can join a run as a peer of the lab's nodes, funded from a
devnet account no node uses. The lab gives it a page to run in, the config and chain spec to start
with, and each node's address as seen from the host over WebSocket. Fiber-js must be the same release
as the FNN the lab runs.

```typescript
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { chromium } from "playwright";
import { setupScenario } from "fiber-test-lab/test-kit";

const ctx = await setupScenario({ name: "browser-peer", nodes: ["alice"] });
const host = await ctx.startBrowserHost({
  fiberJsDir: dirname(createRequire(import.meta.url).resolve("@nervosnetwork/fiber-js")),
});
const node = ctx.browserNode({ ckbRpcUrl: host.ckbRpcUrl }); // config, chainSpec, keys, lock
await ctx.mintRusd(node.lock, 1_000_000); // optional: RUSD for a UDT channel

const page = await (await chromium.launch()).newPage();
await page.goto(host.url);
// In the page: import("/fiber-js/index.js"), then
//   new Fiber().start(node.config, node.fiberSecretKey, node.ckbSecretKey, node.chainSpec, "info", "/prefix")
// and connect_peer({ address: ctx.wsAddress("alice") }).
// Nothing mines on its own in manual mode, so wait for the browser's channel with ctx.mineUntil.
```

- `startBrowserHost` serves a cross-origin-isolated page on `127.0.0.1` (fiber-js needs
  `SharedArrayBuffer`), fiber-js under `/fiber-js/`, and the run's CKB RPC at `/ckb`, so the node
  reaches CKB from its own origin without CORS.
- `browserNode({ account })` takes funded accounts from the end of the pool, so it never shares a key
  with a node; account 0 is the last one.
- `wsAddress(node)` is `/ip4/127.0.0.1/tcp/<mapped P2P port>/ws/p2p/<peer id>`. FNN serves
  WebSocket on its P2P port. The port changes when a node restarts, and `fiber-lab env` prints it as
  `wsAddress` (`FIBER_LAB_NODE_<NAME>_WS`).
- `test/browser-node.test.ts` is a complete example: a node in headless Chromium opens a CKB and a
  RUSD channel to a lab node and pays an invoice over each.

### Configuration

Each layer overrides the one before it:

1. The defaults shipped with the package.
2. `fiber-lab.config.json` in the working directory, so a project in any language can have one.
3. Environment variables: `FIBER_LAB_FNN_VERSION`, `FIBER_LAB_IMAGE_REGISTRY`,
   `FIBER_LAB_POLL_INTERVAL_MS`, `FIBER_LAB_POLL_TIMEOUT_MS`, `FIBER_LAB_BLOCK_INTERVAL_MS`,
   `FIBER_LAB_MAX_NODES`.
4. `setupScenario(scenario, { config: { ... } })`.

```json
{ "fnnVersion": "0.10.1", "pollTimeoutMs": 90000, "maxNodesPerScenario": 6 }
```

The keys are `pollIntervalMs`, `pollTimeoutMs`, `blockIntervalMs`, `dockerNetworkPrefix`, `fnnVersion`,
`imageRegistry`, `logLevel`, `keepRunOnFailure` and `maxNodesPerScenario`. An unknown key is an error.

## Pinned versions

Every scenario result in this document, and every result the test-kit verifies, is only valid
for the following pinned versions. If a project depends on a different FNN or `@ckb-ccc`
version, results should be re-verified before being trusted.

| Component | Version |
|---|---|
| Fiber Network Node (FNN) | 0.10.1 (commit d9b6bbd) |
| `@ckb-ccc/core` and `@ckb-ccc/fiber` | 0.0.0-canary-20260330023358 |
| CKB devnet image | nervos/ckb v0.207.0 |
| Node.js | 20.6 or later |

All 17 built-in scenarios pass on each FNN release the package is published for:

| FNN | Package | Install |
|---|---|---|
| 0.10.1 | 1.3.0 | `fiber-test-lab` |
| 0.9.1 | 1.2.0 | `fiber-test-lab@1.2.0` |
| 0.10.0-rc2 | 1.3.0-rc.2 | `fiber-test-lab@1.3.0-rc.2` |

The channel reserve differs between these releases: 99 CKB on FNN 0.9 and 100 CKB on 0.10, so a
500 CKB channel opens with 401 CKB of outbound balance on one and 400 on the other. A test that has
to hold on both should assert a change (`localDelta`) or a range, as the built-in scenarios do.

## Quick start with the CLI

```bash
npx fiber-lab list
npx fiber-lab up direct-channel
npx fiber-lab logs <run-id> --rpc
npx fiber-lab reset <run-id>
npx fiber-lab test --all --junit results.xml
```

`up` prints a run-id on success. Every command accepts `--json` for machine-readable output,
which is the recommended mode for CI.

Exit codes are standardized across every command:

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Configuration or scenario validation error (nothing was built) |
| 2 | Runtime error (Docker or RPC failure) |
| 3 | The scenario ran, but its result did not match the `expect` block |

## CLI command reference

### up

```bash
fiber-lab up <scenario> [--json] [--keep]
```

Validates the scenario, generates a unique run-id, builds an isolated Docker network and the
required containers, waits for every node to report ready, opens the declared channels, runs
the seed steps, verifies every expectation, and prints the run-id. Images are built once per
version and shared by every run.

- `<scenario>` is a built-in scenario name (see Built-in scenarios) or a path to a `.yaml`
  file, resolved relative to the current working directory.
- `--json` prints `{ "runId": string, "network": string, "nodes": NodeRecord[], "environment": Environment }`
  instead of just the run-id. `environment` is what `fiber-lab env --json` prints.
- `--keep` leaves the containers running if the run fails, instead of tearing them down, so
  the state can be inspected with `docker logs` or `fiber-lab logs`.

Exit code 3 means the run completed but its outcome did not match `expect`; the run is left
running in that case so it can be inspected, even without `--keep`.

### seed

```bash
fiber-lab seed <scenario> [--run <run-id>] [--json]
```

Re-runs only the `seed` steps of a scenario against an already running run, without reopening
channels. Useful for sending another payment, or repeating a failure, against a topology that
is already up. Expectations are not evaluated: they describe the first run, and a balance that was
right then cannot be right after the same payment is sent again.

- Without `--run`, it targets the most recent non-reset run of that scenario.
- `--json` prints the array of steps that were just executed.

### reset

```bash
fiber-lab reset [run-id] [--all] [--images] [--json]
```

Tears down Docker resources for one run, or for every run when `--all` is passed or no
run-id is given. Removes containers, the isolated network and the run's working directory; the
run-log JSON file is kept so it remains available for later inspection.

- `--images` also deletes the images the lab has built, including the per-run images that
  older versions left behind.
- `--json` prints `{ "cleaned": string[], "images": string[] }`.

### test

```bash
fiber-lab test [scenarios...] [--all] [--tag <tag...>] [--junit <path>] [--html] [--keep] [--json]
```

Runs scenarios one after another, tears each one down, and reports the results. Every selected
scenario is validated before the first one starts.

- `[scenarios...]` are scenario names or paths. `--all` adds every built-in scenario, `--tag`
  the built-in scenarios carrying any of the given tags. At least one selection is required.
- `--junit <path>` also writes a JUnit XML report.
- `--html` writes the HTML report of each run to `.fiber-lab/runs/<run-id>.html`.
- `--keep` keeps the containers of a scenario that does not pass.
- `--json` prints the results as JSON.

Exit code 0 means everything passed, 3 that at least one scenario ran but did not match its
expectations, and 2 that at least one could not run at all, which takes priority because it means
the results cannot be trusted.

### env

```bash
fiber-lab env [run-id] [--json] [--dotenv]
```

Prints what a client needs to use a run: each node's RPC endpoint, pubkey, lock and funded devnet key,
and the CKB endpoint and genesis hashes. Without a run-id it uses the most recent run still up.
`--dotenv` prints `KEY=value` lines such as `FIBER_LAB_NODE_ALICE_RPC`.

### node, peer, chain, channel

```bash
fiber-lab node <kill|start|pause|resume> <node> [--run <run-id>] [--json]
fiber-lab peer <disconnect|connect> <from> <to> [--run <run-id>] [--json]
fiber-lab chain <tip|mine|epochs> [count] [--run <run-id>] [--json]
fiber-lab channel <open|close> <from> <to> [capacity] [--force] [--run <run-id>] [--json]
```

Force a state on a run from outside it, at the moment a test needs it. They do what the seed actions
of the same names do, and record the same steps in the run-log. Without `--run` they act on the most
recent run still up.

### doctor

```bash
fiber-lab doctor [--json]
```

Checks Node.js, the Docker daemon and Compose, and exits 2 if any of them is missing. It also prints
the FNN version the project will run.

### images

```bash
fiber-lab images [--json]
```

Builds or pulls the images for the configured versions without starting anything, so a slow download
happens ahead of time. `--json` prints their names.

### logs

```bash
fiber-lab logs <run-id> [--rpc] [--json] [--html [path]]
```

Prints the run-log for a given run-id.

- With no flags, prints a summary: status, network name, timestamps, nodes, and each
  high-level step (`open_channel`, `send_payment`, and so on).
- `--rpc` prints every raw RPC call made during the run: node, method, parameters, and
  response or error.
- `--json` prints the entire run-log file as JSON.
- `--html [path]` writes an HTML report instead of printing (default:
  `.fiber-lab/runs/<run-id>.html`). See [Run viewer](#run-viewer) below.

This works after the run has been reset, because the run-log file is not deleted by `reset`.

### ui

```bash
fiber-lab ui [--port <n>] [--open] [--json]
```

Serves the run viewer on `127.0.0.1` — never on `0.0.0.0`, because a run-log carries node
pubkeys, container names and every raw RPC of the run. With no `--port` it takes a free
ephemeral port and prints the URL. Exits `2` if the port you asked for is taken.

The page lists every run in `.fiber-lab/runs/` and links to each report. A report opened this way
polls its own run-log once a second and reloads when anything visible changes, so you can start
`fiber-lab up` in one terminal and watch the run build: `docker_up` carries compose's own progress
lines, `wait_ready` counts containers as they go healthy, `open_channel` names the stage it is in.

Because the page only reloads when the run-log changes, a finished run's tab will not pick up
changes to the viewer's own code — hard-refresh while working on it.

### list

```bash
fiber-lab list [--json]
```

Lists every available scenario (built-in scenarios plus any in the current directory's
`topology/scenarios`, if present) with its description, and every run recorded in
`.fiber-lab/runs` with its status. A scenario file that fails validation is still listed, with
`valid: false` and the validation error, instead of crashing the command.

## Run viewer

![The run viewer showing hold-invoice-settle on FNN 0.10.0-rc2: stat tiles, a channel topology graph with a scrubber, a step timeline and an RPC table](docs/images/run-viewer.png)

The same report renders two ways: `logs --html` writes it to a file, `ui` serves it live. The header
names the FNN and CKB versions the run used, since a result only holds for those. Both show

- a **topology graph** — one SVG edge per channel, split where the liquidity actually sits. Each
  segment wears the colour of the node holding it (colour follows the node, not the side of the
  edge, so a node keeps its colour across every channel), both amounts are labelled, and a packet
  animates along the reconstructed payment path. A scrubber below the graph walks the run
  snapshot by snapshot — arrow keys work too — so you can watch the balances move;
- a **step timeline** — every seed step as a bar, which is usually how you find out that a run
  spent most of its time waiting for a channel to reach `ChannelReady`;
- an **RPC table** — every call with a latency bar and duration, filterable by node, by method, by
  text, or down to errors only, and expandable to the raw params and response;
- **stat tiles** for status, expectation, duration, call count and slowest call.

A step that fails on purpose is not marked as a problem. When a scenario expects a refusal or a failed
payment and gets it, as `hold-invoice-settle` does with an early and a wrong settle, the step passes
and its line says what the node refused. After a one-sided close the channel shows as closed even
while the other node still reports `ChannelReady`.

The palette is the dataviz reference palette, checked with its validator across all node pairs in
both light and dark mode (worst CVD ΔE 9.2 / 9.4). Status never rides on colour alone — every step
carries a glyph and its text — and the channel balances are repeated as a table under the graph,
which is what the contrast rule requires for the lighter hues.

Two properties it holds on purpose:

- **It is read-only and never talks to a node.** Its only source is the run-log JSON. That is
  not a limitation but the point: containers bind no host ports by default, the temporary port
  maps close on `reset`, and after a reset the run-log is the only surviving record of the run.
  The CLI stays the single control surface, so everything a cluster is ever asked to do lands in
  a run-log.
- **`--html` is always one self-contained file**, never a folder — all data and styles inlined.
  It opens over `file://`, so you can archive it as a CI artifact or attach it to an issue
  without needing a server to read it back.

Dark mode is not an automatic flip of the light theme — its colours are chosen for the dark
surface and validated against it:

![The same report in dark mode](docs/images/run-viewer-dark.png)

A run-log written before the viewer existed still renders; it just has no topology graph and no
RPC durations, since `channels` and `durationMs` were added in v1.1.0.

To render a run-log from your own code rather than through the CLI:

```typescript
import { buildReportModel, renderReport, RunLogStore } from "fiber-test-lab/report"

const log = await RunLogStore.load(runId)
await writeFile("report.html", renderReport(buildReportModel(log)))
```

## Scenario file reference

A scenario is a YAML file describing a topology, a sequence of actions, and the expected
outcome. Full field reference:

```yaml
name: string                      # required, must match the file name (without .yaml)
description: string                # optional, shown by `list`
tags: [string, ...]                # optional, selects scenarios for `test --tag`
chain:
  mining: manual | auto            # optional, defaults to manual (see Design notes)

nodes: [string, ...]               # required, at least one node name

channels:                          # optional, defaults to []
  - from: string                   # required, must be one of `nodes`
    to: string                     # required, must be one of `nodes`, different from `from`
    capacity: number                # required, CKB units, minimum 100
    asset: CKB | RUSD               # optional, defaults to CKB

seed:                               # optional, defaults to []
  - action: send_payment | await_payment | new_invoice | settle_invoice | cancel_invoice | close_channel
      | disconnect_peer | connect_peer | wait | kill_node | start_node | pause_node | resume_node
      | mine | advance_epochs | assert
    from: string                    # send_payment: required
    to: string                      # send_payment, new_invoice: required
    amount: number                  # send_payment, new_invoice: required
    asset: CKB | RUSD                # send_payment: optional, defaults to CKB
    useInvoice: boolean               # send_payment: optional; pay the last new_invoice to `to`
                                       # instead of a keysend payment
    expiresInSec: number              # new_invoice: optional invoice expiry
    durationSec: number               # wait: required
    node: string                      # kill_node, start_node, pause_node, resume_node, settle_invoice,
                                       # cancel_invoice: required, must be one of `nodes`
    hold: boolean                     # new_invoice: the payment waits for settle_invoice or cancel_invoice
    finalExpiryDeltaSec: number       # new_invoice: optional
    waitFor: final | inflight         # send_payment: optional, defaults to final
    timeoutSec: number                # send_payment, await_payment: optional, how long to watch
    wrongPreimage: boolean            # settle_invoice: settle with a preimage that cannot match
    force: boolean                    # close_channel: a unilateral close
    blocks: number                    # mine: optional, defaults to 1
    epochs: number                    # advance_epochs: required
    expect: StepExpectation           # optional on any step, required on assert (see below)

expect:                              # optional if at least one step declares its own
  status: succeeded | failed         # required
  reason: ErrorCategory               # optional, only allowed when status is failed
  routeHops: number                   # optional, non-negative integer
```

Validation rules enforced before any Docker resource is created:

- `name` must equal the file's base name.
- Every node referenced in `channels` and `seed` must be declared in `nodes`.
- A channel cannot connect a node to itself.
- `capacity` must be at least 100 CKB (the node's minimum funding amount).
- `expect.reason` can only be set when `expect.status` is `failed`.
- Unknown keys are rejected, so a misspelled field fails instead of being ignored.
- Amounts must be exact: at most 8 decimals for CKB, whole units for a UDT.
- A scenario with a seed must declare at least one expectation, and a top-level `expect` needs a
  `send_payment` to describe. A scenario with no seed is an environment for something else to
  test against; `fiber-lab test` refuses to count one as a pass.

Amounts are interpreted in CKB units for the `CKB` asset, and in raw token units for `RUSD`.

### Seed actions

| Action | Required fields | Effect |
|---|---|---|
| `send_payment` | `from`, `to`, `amount` | Sends a keysend payment, or pays the last `new_invoice` issued to `to` when `useInvoice: true`. Failures are recorded, not thrown, so the scenario can continue and `expect` can assert on them. |
| `new_invoice` | `to`, `amount` | Creates an invoice on node `to`. Combine with `useInvoice: true` on a later `send_payment` to pay it. |
| `wait` | `durationSec` | Sleeps for the given duration, most commonly used to let an invoice expire. |
| `kill_node` | `node` | Forcibly kills the node's container (`docker kill`), simulating an abrupt peer disconnect. |
| `start_node` | `node` | Restarts a previously killed container and waits for it to become healthy again. |
| `await_payment` | `from` | Waits for that node's last payment to finish. |
| `settle_invoice` | `node` | Settles the node's last hold invoice with its preimage. A refusal fails the scenario unless `expect.error` names it. |
| `cancel_invoice` | `node` | Cancels the node's last invoice, which also releases a held payment. Refusals work as for `settle_invoice`. |
| `close_channel` | `from`, `to` | Closes their channel, mining until it is closed. With `force: true`, a unilateral close, waited for on `from` only. Refusals work as for `settle_invoice`. |
| `disconnect_peer` | `from`, `to` | Drops the connection and waits until it is gone. FNN does not redial by itself. |
| `connect_peer` | `from`, `to` | Reconnects and waits until the peer is listed. |
| `pause_node` | `node` | Freezes the container (`docker pause`): it keeps its connections and answers nothing, which leaves a payment to it undecided. |
| `resume_node` | `node` | Unfreezes it. |
| `mine` | none | Mines `blocks` blocks (default 1), packing whatever is in the transaction pool. |
| `advance_epochs` | `epochs` | Jumps the chain forward, for anything gated on an epoch such as a force-close delay. |
| `assert` | `expect` | Changes nothing; runs its state checks at this point in the sequence. |

### Step expectations

Any step can declare what it should have produced. The scenario fails if any check does not hold,
and the run-log records the result of each one on its step.

```yaml
- action: send_payment
  from: alice
  to: bob
  amount: 100
  expect:
    status: succeeded                # send_payment, await_payment
    fee: 0                           # send_payment, await_payment
    # reason: insufficient_outbound  # send_payment, await_payment; requires status: failed
    balances:
      - { node: alice, peer: bob, local: 301, remote: 100, localDelta: -100 }
    channels:
      - { node: alice, peer: bob, state: ChannelReady }   # optional flags: COOPERATIVE
    peers:
      - { node: alice, peer: bob, connected: true }
    invoices:
      - { node: bob, status: Paid }    # the last invoice this node created
    onchain:
      - { node: alice, capacity: { min: 1000 }, capacityDelta: 0 }
```

Every amount is either an exact number or a `{ min, max }` range, in CKB or in base units for a
UDT. `local` and `remote` are FNN's channel balances, which exclude the channel reserve (see
[Pinned versions](#pinned-versions)). Omitting
`peer` sums across all of the node's channels in that asset. The `*Delta` forms compare with the
state just before the step ran, so an `assert` step cannot use them. State checks are polled until
they hold or `pollTimeoutMs` runs out, since balances settle a moment after a payment reports
`Success`. A check that depends on the chain mines while it waits.

`status` has four values, because a payment you stopped watching has not failed:

| Value | Meaning |
|---|---|
| `succeeded` | FNN reports `Success` |
| `failed` | FNN reports `Failed`, or rejected the payment outright |
| `inflight` | A step with `waitFor: inflight` left it on its way on purpose |
| `timeout` | The step stopped watching and FNN had not decided. It may still settle |

While a payment is held, `local` does not change: the amount shows in `offered` on the payer's side
and `received` on the receiver's, both accepted by a balance check. `expect.error` applies to
`settle_invoice`, `cancel_invoice` and `close_channel`, and matches part of the node's message.

A hold invoice from start to finish:

```yaml
- { action: new_invoice, to: organizer, amount: 10, hold: true, finalExpiryDeltaSec: 86400 }
- action: send_payment
  from: member
  to: organizer
  amount: 10
  useInvoice: true
  waitFor: inflight
  expect:
    status: inflight
    invoices: [{ node: organizer, status: Received }]
- { action: settle_invoice, node: organizer, expect: { invoices: [{ node: organizer, status: Paid }] } }
- { action: await_payment, from: member, expect: { status: succeeded } }
```

A top-level `expect` describes finished payments, so a seed that leaves one in flight declares its
expectations on the steps.

## Built-in scenarios

These scenario names can be passed directly to `fiber-lab up`, `setupScenario`, or `seed`
without a file path.

| Name | Nodes | Expected result | What it exercises |
|---|---|---|---|
| `direct-channel` | alice, bob | succeeded | A single direct payment. Deterministic across repeated runs. |
| `two-hop-route` | alice, bob, charlie | succeeded, routeHops: 1 | A payment routed through one intermediary. Verified by a non-zero routing fee. |
| `round-trip` | alice, bob | succeeded | Two payments over the same channel in opposite directions. |
| `multi-asset` | alice, bob | succeeded | A payment in RUSD (sUDT) over a UDT-funded channel; the seeder mints the token before opening the channel. |
| `rusd-two-hop` | alice, bob, charlie | succeeded, routeHops: 1 | A RUSD payment routed through Bob, over two UDT channels opened by different nodes: every node holds the run's one RUSD. |
| `insufficient-capacity` | alice, bob | failed, reason: insufficient_outbound | A payment larger than the sender's outbound balance. |
| `channel-drain` | alice, bob | failed, reason: insufficient_outbound | Five payments in sequence; the first four succeed and deplete outbound liquidity until the fifth fails. |
| `two-hop-bottleneck` | alice, bob, charlie | failed, reason: no_route_found | The intermediary hop's channel capacity is too small to forward the payment. |
| `peer-offline` | alice, bob | failed, reason: peer_offline | The receiving node is killed before the payment is sent. |
| `expired-invoice` | alice, bob | failed, reason: invoice_expired | An invoice is paid after its expiry has passed. |
| `hold-invoice-settle` | member, hub, organizer | per step | A payment locks across two hops, an early and a wrong settle are refused, then the true preimage pays it out. |
| `hold-invoice-cancel` | member, hub, organizer | per step | The receiver cancels a held payment and the payer gets it back. |
| `channel-close` | alice, bob | per step | A cooperative close, with both sides' on-chain amounts checked. |
| `channel-force-close` | alice, bob | per step | A unilateral close, paid out on-chain after the commitment delay. |
| `peer-reconnect` | alice, bob | per step | Payments fail while disconnected and work again after reconnecting. |
| `restart-during-hold` | member, hub, organizer | per step | A held payment survives a restart of the receiver, and settles while the payer is down. |
| `frozen-peer` | alice, bob | per step | A payment to a frozen peer is reported as a timeout, then completes when the peer wakes. |

### The lifecycle scenarios in the run viewer

Each report below comes from a run on FNN 0.10.0-rc2, and the same scenarios pass on FNN 0.9.1.

<details>
<summary><code>hold-invoice-settle</code>: a held payment, two refused settles, then the real one</summary>

The payment locks across two hops. An early settle and a wrong preimage are refused, and the true
preimage pays it out.

![Run viewer for hold-invoice-settle: 15 step checks passed, with two settle_invoice steps refused as expected](docs/images/hold-invoice-settle.png)

</details>

<details>
<summary><code>hold-invoice-cancel</code>: the receiver cancels and the payer gets the money back</summary>

The payment reports `Failed` with `invoice_cancelled`, and the balances return to where they started.

![Run viewer for hold-invoice-cancel: 10 step checks passed, with balances back at 900 CKB on each channel](docs/images/hold-invoice-cancel.png)

</details>

<details>
<summary><code>channel-close</code>: a cooperative close</summary>

Both nodes reach `Closed`, and each side's on-chain amount is checked.

![Run viewer for channel-close: 5 step checks passed, with the channel shown as Closed](docs/images/channel-close.png)

</details>

<details>
<summary><code>channel-force-close</code>: a unilateral close paid out after the delay</summary>

`advance_epochs` jumps the commitment delay, then both sides' on-chain payouts are checked.

![Run viewer for channel-force-close: 4 step checks passed, with the channel shown as Closed](docs/images/channel-force-close.png)

</details>

<details>
<summary><code>peer-reconnect</code>: payments stop while disconnected and resume on the same channel</summary>

The payment made while the peers are disconnected fails as the scenario expects.

![Run viewer for peer-reconnect: 7 step checks passed, with a failed payment between two successful ones](docs/images/peer-reconnect.png)

</details>

<details>
<summary><code>restart-during-hold</code>: held payments survive a restart</summary>

One payment survives a restart of the receiver, and another settles while the payer is down.

![Run viewer for restart-during-hold: 14 step checks passed across two held payments and two node restarts](docs/images/restart-during-hold.png)

</details>

<details>
<summary><code>frozen-peer</code>: a timeout is not a failure</summary>

A payment to a frozen node is reported as timed out, then succeeds when the node resumes.

![Run viewer for frozen-peer: 3 step checks passed, with a timed out payment that later succeeds](docs/images/frozen-peer.png)

</details>

## Writing a custom scenario

Any project can define its own scenario YAML files instead of, or alongside, the built-in
ones. Pass a path ending in `.yaml`/`.yml`, or containing a path separator, anywhere a
scenario name is accepted; it is resolved relative to the current working directory.

```yaml
# scenarios/checkout.yaml
name: checkout
description: A customer pays a merchant over a direct channel
nodes: [customer, merchant]
channels:
  - from: customer
    to: merchant
    capacity: 500
seed:
  - action: send_payment
    from: customer
    to: merchant
    amount: 120
expect:
  status: succeeded
```

```bash
npx fiber-lab up ./scenarios/checkout.yaml
```

```typescript
const ctx = await setupScenario("./scenarios/checkout.yaml");
```

## test-kit API reference

Import from `fiber-test-lab/test-kit`. Every helper polls the relevant RPC with the interval
and timeout configured in `fiber-lab.config.ts` (default: 1 second interval, 60 second
timeout), because FNN does not push events over its HTTP RPC.

```typescript
import {
  setupScenario,
  expectPaymentSucceeds,
  expectPaymentFails,
  expectChannelState,
  expectBalance,
  expectFee,
  expectInvoiceStatus,
  expectOnchainCapacity,
  subscribePayments,
} from "fiber-test-lab/test-kit";
```

### setupScenario

```typescript
function setupScenario(
  input: string | ScenarioInput,
  options?: { keep?: boolean; config?: Partial<GlobalConfig> },
): Promise<ScenarioContext>
```

Builds the topology, opens the declared channels, runs the seed steps, and verifies every
expectation, exactly like `fiber-lab up`. Does not tear anything down on success or on an expectation
mismatch; call `ctx.reset()` explicitly when done. On a runtime failure inside the seed steps,
it tears down automatically unless `options.keep` is `true`.

Parameters:

- `input` -- a built-in scenario name, a path to a `.yaml` file (see Writing a custom
  scenario), or a scenario object with the same shape, validated by the same rules.
- `options.keep` -- when `true`, containers are left running after a runtime failure for
  debugging, instead of being torn down.
- `options.config` -- settings for this run only; see Configuration.

Returns a `ScenarioContext`.

Typical use:

```typescript
const ctx = await setupScenario("direct-channel");
try {
  await expectPaymentSucceeds(ctx);
} finally {
  await ctx.reset();
}
```

### ScenarioContext

The object returned by `setupScenario`.

```typescript
interface ScenarioContext {
  runId: string;
  network: string;
  scenario: Scenario;
  expectation: ExpectationResult | null;
  store: RunLogStore;
  endpoints: Record<string, string>;
  ckbEndpoint: string;
  runtime: ScenarioRuntime;
  readonly lastPaymentId: string | null;
  readonly lastPaymentFrom: string | null;
  call(node: string, method: string, params?: unknown[]): Promise<unknown>;
  watchPayments(node: string): Promise<PaymentWatcher>;
  pay(from: string, to: string, amount: number, options?: PayOptions): Promise<PaymentOutcome>;
  payInvoice(from: string, invoice: CreatedInvoice, options?: PayOptions): Promise<PaymentOutcome>;
  awaitPayment(outcome: PaymentOutcome, options?: { timeoutMs?: number }): Promise<PaymentOutcome>;
  newInvoice(to: string, amount: number, options?: InvoiceOptions): Promise<CreatedInvoice>;
  newHoldInvoice(to: string, amount: number, options?: HoldInvoiceOptions): Promise<CreatedInvoice>;
  settleInvoice(invoice: CreatedInvoice, options?: { preimage?: string }): Promise<InvoiceActionResult>;
  cancelInvoice(invoice: CreatedInvoice): Promise<InvoiceActionResult>;
  openChannel(from: string, to: string, capacity: number, options?: OpenChannelOptions): Promise<OpenedChannel>;
  closeChannel(from: string, to: string, options?: { force?: boolean }): Promise<ClosedChannel>;
  disconnectPeer(from: string, to: string): Promise<void>;
  connectPeer(from: string, to: string): Promise<void>;
  killNode(node: string): Promise<void>;
  startNode(node: string): Promise<void>;
  pauseNode(node: string): Promise<void>;
  resumeNode(node: string): Promise<void>;
  mine(blocks?: number): Promise<bigint>;
  advanceEpochs(epochs: number): Promise<bigint>;
  balances(node: string, options?: { peer?: string; asset?: Asset }): Promise<ChannelBalances>;
  onchainCapacity(node: string): Promise<bigint>;
  mineUntil<T>(probe: () => Promise<T | null | undefined>, options?: { label?: string; timeoutMs?: number }): Promise<T>;
  readonly rusd: UdtScript;
  mintRusd(to: string | LockScript, amount: number | bigint): Promise<{ txHash: string }>;
  wsAddress(node: string): string;
  startBrowserHost(options: { fiberJsDir: string; port?: number }): Promise<BrowserHost>;
  browserNode(options: { ckbRpcUrl: string; account?: number }): BrowserNodeSetup;
  reset(): Promise<void>;
}
```

- `runId` -- the unique identifier for this run. Also usable with `fiber-lab logs <runId>`.
- `network` -- the isolated Docker network name for this run.
- `scenario` -- the parsed scenario definition (nodes, channels, seed, expect).
- `expectation` -- the result of comparing the scenario's expectations against what actually
  happened. Shape: `{ match: boolean, expected, actual, reason?, routeHops?, stepChecks: number,
  failedChecks: { step, action, check }[] }`; `expected` and `actual` are `null` for a scenario
  that only declares expectations on its steps.
- `store` -- the run-log store; `store.data` is the full run-log object (see Run-log
  reference).
- `endpoints` -- the host-mapped RPC endpoint for each node, keyed by node name, for example
  `{ alice: "http://127.0.0.1:32812" }`.
- `lastPaymentId` -- the `payment_hash` of the most recent `send_payment` step, or `null` if
  that payment failed synchronously and never received a hash (this happens for failures like
  `insufficient_outbound` and `peer_offline`, which FNN rejects before creating a payment
  record).
- `lastPaymentFrom` -- the node name that sent the most recent payment. Both this and
  `lastPaymentId` follow payments made through `ctx.pay` as well.
- `call(node, method, params)` -- makes a raw JSON-RPC call to the named node and logs it to
  the run-log, for scenario steps or assertions not covered by the built-in helpers.
- `watchPayments(node)` -- opens a WebSocket subscription on the given node (see
  subscribePayments below).
- `pay`, `payInvoice` -- send a payment and wait for it, recorded as a `send_payment` step. They
  never throw for a payment outcome: read `state` (`succeeded`, `failed`, `inflight`, `timeout`),
  along with `status`, `error` and `reason`. `options.waitFor: "inflight"` returns once the payment
  is on its way, `options.timeoutMs` bounds the wait, and `options.params` passes extra fields to
  `send_payment`, such as `max_fee_amount`.
- `awaitPayment` -- follows a payment left in flight, or one whose earlier wait timed out, to the end.
- `newInvoice` -- creates an invoice, returning its `address` and `paymentHash`.
- `newHoldInvoice` -- creates an invoice whose payment waits for `settleInvoice` or `cancelInvoice`.
  Pass `paymentHash` when the payer made the secret; otherwise the lab makes one and returns it as
  `preimage`.
- `settleInvoice`, `cancelInvoice` -- resolve with `{ ok, error }`, so a refusal can be asserted on.
  `settleInvoice` takes `options.preimage` to try a different secret.
- `openChannel` -- opens a channel the scenario did not declare and waits until both sides report
  it ready, mining as needed.
- `closeChannel` -- closes a channel, mining until it is closed, and resolves with `{ ok, error, channelId, flags }`.
- `disconnectPeer`, `connectPeer`, `killNode`, `startNode`, `pauseNode`, `resumeNode` -- the same as
  the seed actions of those names. A restarted node gets a new host port; `endpoints` follows it.
- `mine`, `advanceEpochs` -- move the chain and return the new tip.
- `balances`, `onchainCapacity` -- read current balances, in base units.
- `mineUntil` -- mines until `probe` returns a value, for anything the lab does not wait for itself,
  such as a channel a browser node opens.
- `rusd`, `mintRusd` -- the run's one RUSD script, and issuing it to a node or to any lock.
- `wsAddress`, `startBrowserHost`, `browserNode` -- run a browser Fiber node against the lab (see
  [From a browser Fiber node](#from-a-browser-fiber-node)).
- `reset()` -- tears down every Docker resource for this run. Does not delete the run-log file.

### expectPaymentSucceeds

```typescript
function expectPaymentSucceeds(
  ctx: ScenarioContext,
  paymentId?: string | null,
): Promise<void>
```

Polls `get_payment` on the sending node until the payment reaches a terminal status, and
throws if that status is not `Success`.

Parameters:

- `ctx` -- the context returned by `setupScenario`.
- `paymentId` -- the payment hash to check. Defaults to `ctx.lastPaymentId`.

What it verifies: that a payment settled successfully. Use this for scenarios expected to
succeed, such as `direct-channel`, `two-hop-route`, `round-trip`, and `multi-asset`.

On failure, the thrown error message includes the path to the run-log file for the run, since
the containers may still be running and the run-log is the durable record either way.

### expectPaymentFails

```typescript
function expectPaymentFails(
  ctx: ScenarioContext,
  paymentId?: string | null,
  reason?: ErrorCategory,
): Promise<void>
```

Asserts that a payment failed, and optionally that it failed for a specific classified reason.

Parameters:

- `ctx` -- the context returned by `setupScenario`.
- `paymentId` -- the payment hash to check. Defaults to `ctx.lastPaymentId`. When this is
  `null` (a payment that failed synchronously, see `lastPaymentId` above), the function reads
  the recorded error from the run-log directly instead of polling.
- `reason` -- one of the `ErrorCategory` values (see Error category reference). When given,
  the raw failure is classified and compared against this value; the assertion fails if they
  do not match.

What it verifies: that a payment failed, and that it failed for the expected reason rather
than some other cause. Use this for scenarios expected to fail, such as
`insufficient-capacity` (reason `insufficient_outbound`), `peer-offline` (reason
`peer_offline`), `expired-invoice` (reason `invoice_expired`), and `two-hop-bottleneck`
(reason `no_route_found`).

```typescript
const ctx = await setupScenario("insufficient-capacity");
try {
  await expectPaymentFails(ctx, ctx.lastPaymentId, "insufficient_outbound");
} finally {
  await ctx.reset();
}
```

### expectChannelState

```typescript
function expectChannelState(
  ctx: ScenarioContext,
  channelId: string,
  expected: { status?: string; capacity?: number },
): Promise<void>
```

Polls `list_channels` across every node in the scenario until the channel is found and its
state matches, then optionally checks its capacity.

Parameters:

- `ctx` -- the context returned by `setupScenario`.
- `channelId` -- the channel id to check, typically obtained by calling
  `ctx.call(node, "list_channels", [{}])` first.
- `expected.status` -- the expected `state_name`, for example `"ChannelReady"`. When given,
  this function polls until the channel reaches that state or the timeout elapses.
- `expected.capacity` -- the expected total channel capacity in CKB. Computed as the sum of
  the channel's local and remote balances plus the reserve the node reports in `node_info`, since
  `FNN`'s `list_channels` response does not include the original funding amount directly.

What it verifies: that a channel reached a specific lifecycle state (most commonly
`ChannelReady`) and, optionally, that it was funded with the expected capacity.

```typescript
const ctx = await setupScenario("direct-channel");
try {
  const { channels } = (await ctx.call("alice", "list_channels", [{}])) as {
    channels: { channel_id: string }[];
  };
  await expectChannelState(ctx, channels[0].channel_id, { status: "ChannelReady", capacity: 500 });
} finally {
  await ctx.reset();
}
```

### expectBalance, expectFee, expectInvoiceStatus, expectOnchainCapacity

```typescript
await expectBalance(ctx, { node: "alice", peer: "bob", local: 351, remote: { min: 49 } });
await expectFee(ctx, 0.1);                         // defaults to the last payment
await expectInvoiceStatus(ctx, invoice, "Paid");
await expectOnchainCapacity(ctx, "alice", { min: 1000 });
```

These take the same values as the step expectations above and poll until they hold or the timeout
runs out. On failure they name every check that did not hold, with the expected and actual values,
and the path of the run-log.

### subscribePayments and ctx.watchPayments

```typescript
function subscribePayments(endpoint: string, config: GlobalConfig): Promise<PaymentWatcher>

interface PaymentWatcher {
  wait(hash: string): Promise<{ status: string }>;
  close(): void;
}
```

Opens a WebSocket connection to a node's `subscribe_store_changes` RPC and resolves payment
status changes as they are pushed by the node, instead of polling `get_payment` on an
interval. `ctx.watchPayments(node)` is the convenient form that resolves the node's endpoint
and the current configuration automatically; call it before sending the payment so no event
is missed.

Parameters:

- `endpoint` -- the node's RPC endpoint (also used as the WebSocket endpoint; FNN serves both
  on the same port).
- `config` -- the loaded `GlobalConfig`, used for the wait timeout.

`PaymentWatcher.wait(hash)` resolves with `{ status: "Success" | "Failed" }` once that
terminal event arrives, or rejects after the configured timeout.

What it verifies: the same outcome as polling `get_payment`, but event-driven, which is
useful when a test needs to react to a payment settling without a fixed polling interval.

```typescript
const ctx = await setupScenario("direct-channel");
const watcher = await ctx.watchPayments("alice");
try {
  const bob = (await ctx.call("bob", "node_info")) as { pubkey: string };
  const res = (await ctx.call("alice", "send_payment", [
    { target_pubkey: bob.pubkey, amount: "0x2540be400", keysend: true },
  ])) as { payment_hash: string };
  const final = await watcher.wait(res.payment_hash);
  // final.status === "Success"
} finally {
  watcher.close();
  await ctx.reset();
}
```

## Error category reference

`expect.reason` in a scenario file, and the `reason` parameter of `expectPaymentFails`, both
take one of the following values. FNN always returns JSON-RPC error code -32000 regardless of
the underlying cause, so `fiber-test-lab` classifies failures by matching known substrings in
the raw error message, plus one out-of-band signal for peer connectivity.

| Value | Verified against a live node | Classification signal |
|---|---|---|
| `insufficient_outbound` | Yes | Raw message contains "Insufficient balance" or "max outbound liquidity ... insufficient". |
| `no_route_found` | Yes | Raw message contains "PathFind error: no path found". |
| `peer_offline` | Yes | The target is no longer present in the sending node's `list_peers`, checked at the moment the payment fails. This takes priority over the message text, because an offline peer produces the same "max outbound liquidity 0" message as `insufficient_outbound`. |
| `invoice_expired` | Yes | Raw message contains "invoice is expired". |
| `invoice_cancelled` | Yes | `failed_error` is "InvoiceCancelled": the receiver cancelled a held payment. |

Only pass a value from this list as `reason` in `expect` or as the third argument to
`expectPaymentFails`; anything else will fail zod validation (in a scenario file) or simply
never match (as a runtime argument). A category joins this list once a live scenario reproduces it
and a classifier can tell it apart.

## Run-log reference

Every run writes a JSON file to `.fiber-lab/runs/<runId>.json`, relative to the current
working directory of the process that called `setupScenario` or ran the CLI. This file is the
durable record of what happened during a run; it survives `reset`, since only Docker resources
are torn down, not the log.

```typescript
interface RunLog {
  runId: string;
  scenario: string;
  status: "running" | "completed" | "failed" | "reset";
  startedAt: string;
  finishedAt: string | null;
  network: string;
  versions?: { fnn: string; ckb: string };
  nodes: { name: string; container: string | null; endpoint: string | null }[];
  steps: { action: string; input: unknown; result: unknown; at: string; checks?: CheckResult[] }[];
  rpcCalls: { node: string; method: string; params: unknown; response: unknown; error: unknown; at: string }[];
  error: string | null;
}
```

`steps` records one entry per seed action and per `open_channel`, with the result of any step
expectation in `checks`; `rpcCalls` records every single RPC request and response or error made
during the run, in order, including those to the CKB devnet, which is the primary tool for
debugging a scenario after the containers are gone.

Inspect a run-log with the CLI:

```bash
npx fiber-lab logs <runId>          # summary
npx fiber-lab logs <runId> --rpc    # every RPC call
npx fiber-lab logs <runId> --json   # the raw file
```

Or read the file directly, or access `ctx.store.data` from within a test that still holds the
`ScenarioContext`.

## Determinism and version pinning

The same scenario, run against the same pinned versions, produces the same result. This
depends entirely on the pinned versions listed above; results observed against a different
FNN or `@ckb-ccc` version should not be assumed to hold, and should be re-verified. Each
scenario builds an isolated Docker network and container set per run-id, so parallel or
repeated runs do not interfere with each other, and `reset --all` removes any leftover
resources from a run that failed to tear down on its own.

## Continuous integration

The repository is also a GitHub Action that installs the lab, runs the scenarios, and uploads the
run-logs, HTML reports and JUnit file as an artifact:

```yaml
- uses: actions/checkout@v4
- uses: nhkhanq/fiber-test-lab@v1.2.0
  with:
    scenarios: ./scenarios/checkout.yaml   # or all: "true", or tags: "smoke payment"
```

To test against another FNN release, set the action's `fnn-version` input, or the
`FIBER_LAB_FNN_VERSION` environment variable anywhere else. To pull prebuilt images instead of
building them, set `image-registry` or `FIBER_LAB_IMAGE_REGISTRY`; a missing image falls back to a
local build. The `Publish images` workflow pushes `linux/amd64` and `linux/arm64` images to GHCR.

The action caches the images between runs, so the FNN release is only downloaded when a version or
the image definition changes. With `prepare-only: "true"` it installs the lab and gets the images,
then stops, for a job that runs its own tests next.

## License

MIT. See [LICENSE](LICENSE).
