import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ccc } from "@ckb-ccc/core";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseToml } from "./toml";
import { CkbChain, parseGenesis } from "../../lib/ckb/chain";
import { GlobalConfigSchema } from "../../lib/config";
import { DEV_FAUCET_KEY, DEV_FUNDED_KEYS, PACKAGE_ROOT } from "../../lib/constants";
import { faucetLockHash, occupiedCkb } from "../../lib/ckb/deploy";
import { browserAccount, browserNodeSetup, chainSpec, startBrowserHost, wsAddress } from "../../lib/fiber/browser";
import { buildFailureCause, contextDigest, imageTags, isLabImage } from "../../lib/docker/images";
import { FiberClient } from "../../lib/fiber/client";
import { jsonRpcCall, type RpcCallRecord } from "../../lib/fiber/jsonRpc";
import { nodeConfigYaml } from "../../lib/fiber/nodeConfig";
import { parseScenario } from "../../lib/scenario/loader";
import { renderJUnit, suiteExitCode, type SuiteResult } from "../../lib/scenario/suite";
import { buildComposeProject } from "../../topology/compose.template";

type Handler = (method: string, params: unknown[]) => unknown;

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function rpcServer(handler: Handler): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { method, params, id } = JSON.parse(body) as { method: string; params: unknown[]; id: number };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: handler(method, params) }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function silentServer(): Promise<string> {
  const server = createServer(() => {});
  servers.push(server);
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("json-rpc", () => {
  it("logs a call that succeeds", async () => {
    const records: RpcCallRecord[] = [];
    const endpoint = await rpcServer(() => "0x1");
    await jsonRpcCall({ node: "ckb", endpoint, method: "m", params: [], timeoutMs: 1000, logger: (r) => records.push(r) });
    expect(records[0]).toMatchObject({ node: "ckb", method: "m", response: "0x1" });
  });

  it("times out on a node that accepts the connection and then says nothing", async () => {
    const records: RpcCallRecord[] = [];
    const endpoint = await silentServer();
    const client = new FiberClient({ endpoints: { alice: endpoint }, timeoutMs: 100, logger: (r) => records.push(r) });
    await expect(client.rawCall("alice", "node_info")).rejects.toThrow(/timed out after 100ms/);
    expect(records).toHaveLength(1);
    expect(records[0]?.error).toBeDefined();
    for (const server of servers) server.closeAllConnections?.();
  });
});

describe("CkbChain", () => {
  function fakeChain() {
    let tip = 0;
    let indexed = 0;
    const calls: string[] = [];
    const handler: Handler = (method) => {
      calls.push(method);
      switch (method) {
        case "generate_block":
          tip += 1;
          return "0xhash";
        case "generate_epochs":
          tip += 20;
          return "0x2";
        case "get_tip_block_number":
          return `0x${tip.toString(16)}`;
        case "get_indexer_tip":
          indexed = Math.min(tip, indexed + 5);
          return { block_number: `0x${indexed.toString(16)}` };
        case "get_cells_capacity":
          return { capacity: "0x64" };
        default:
          throw new Error(`unexpected ${method}`);
      }
    };
    return { handler, calls, tip: () => tip };
  }

  const options = { blockIntervalMs: 1 };

  it("mines the requested number of blocks and reports the tip", async () => {
    const fake = fakeChain();
    const chain = new CkbChain({ endpoint: await rpcServer(fake.handler), ...options });
    expect(await chain.mine(3)).toBe(3n);
    expect(fake.calls.filter((c) => c === "generate_block")).toHaveLength(3);
  });

  it("does not move the chain unless asked", async () => {
    const fake = fakeChain();
    const chain = new CkbChain({ endpoint: await rpcServer(fake.handler), ...options });
    await chain.syncIndexer();
    await chain.tip();
    expect(fake.tip()).toBe(0);
  });

  it("keeps mining until the probe holds, then waits for the indexer", async () => {
    const fake = fakeChain();
    const chain = new CkbChain({ endpoint: await rpcServer(fake.handler), ...options });
    const value = await chain.mineUntil(async () => (fake.tip() >= 8 ? "done" : null), {
      label: "x",
      timeoutMs: 5000,
      probeIntervalMs: 1,
    });
    expect(value).toBe("done");
    expect(fake.tip()).toBeGreaterThanOrEqual(8);
    expect(fake.calls.at(-1)).toBe("get_indexer_tip");
  });

  it("gives up with the label in the message", async () => {
    const fake = fakeChain();
    const chain = new CkbChain({ endpoint: await rpcServer(fake.handler), ...options });
    await expect(
      chain.mineUntil(async () => null, { label: "the channel", timeoutMs: 20, probeIntervalMs: 1 }),
    ).rejects.toThrow(/waiting for the channel/);
  });

  it("sends the epoch count as hex", async () => {
    const seen: unknown[][] = [];
    const fake = fakeChain();
    const endpoint = await rpcServer((method, params) => {
      if (method === "generate_epochs") seen.push(params);
      return fake.handler(method, params);
    });
    await new CkbChain({ endpoint, ...options }).advanceEpochs(10);
    expect(seen).toEqual([["0xa"]]);
  });

  it("reports capacity in shannon", async () => {
    const chain = new CkbChain({ endpoint: await rpcServer(fakeChain().handler), ...options });
    expect(await chain.capacityOf({ code_hash: "0x", hash_type: "type", args: "0x" })).toBe(100n);
  });
});

describe("genesis", () => {
  const specPath = join(PACKAGE_ROOT, "topology/docker/ckb/dev.toml");

  it("funds one account for every key the lab can hand a node", async () => {
    const spec = parseToml(await readFile(specPath, "utf8"));
    const issued = spec.issuedArgs;
    const client = new ccc.ClientPublicTestnet();
    for (const key of DEV_FUNDED_KEYS) {
      const { publicKey } = new ccc.SignerCkbPrivateKey(client, `0x${key}`);
      expect(issued).toContain(ccc.hashCkb(publicKey).slice(0, 42));
    }
  });

  it("loads no contract from a file, so a browser node can build the same genesis", async () => {
    const spec = parseToml(await readFile(specPath, "utf8"));
    expect(spec.systemCells.length).toBeGreaterThan(0);
    expect(spec.systemCells.every((c) => c.startsWith("specs/cells/"))).toBe(true);
    expect(chainSpec()).not.toMatch(/file = \{ file =/);
  });

  it("gives the faucet the cell the miner and the deploy draw on", async () => {
    const { issuedArgs } = parseToml(await readFile(specPath, "utf8"));
    const { publicKey } = new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet(), `0x${DEV_FAUCET_KEY}`);
    expect(issuedArgs[0]).toBe(ccc.hashCkb(publicKey).slice(0, 42));
  });

  it("funds fourteen accounts beyond the faucet", () => {
    expect(DEV_FUNDED_KEYS).toHaveLength(14);
    expect(new Set(DEV_FUNDED_KEYS).size).toBe(14);
  });

  it("derives the dep group from block 0", () => {
    const facts = parseGenesis({
      header: { hash: "0xgenesis" },
      transactions: [
        { hash: "0xcellbase", outputs_data: [] },
        { hash: "0xdepgroups", outputs_data: [] },
      ],
    });
    expect(facts).toEqual({ hash: "0xgenesis", secp256k1DepGroup: { txHash: "0xdepgroups", index: 0 } });
  });

  it("refuses a block that does not look like this devnet's genesis", () => {
    expect(() => parseGenesis({ header: { hash: "0x" }, transactions: [] })).toThrow(/Genesis block/);
  });

  it("sizes a contract cell to exactly what it occupies", () => {
    expect(occupiedCkb(0)).toBe(61n * 100_000_000n);
    expect(occupiedCkb(1000)).toBe(1061n * 100_000_000n);
  });

  it("issues RUSD from the faucet, so every node holds the same token", () => {
    expect(faucetLockHash()).toMatch(/^0x[0-9a-f]{64}$/);
    expect(faucetLockHash()).toBe(faucetLockHash());
  });
});

const FACTS = {
  hash: "0xg",
  secp256k1DepGroup: { txHash: "0xd", index: 0 },
  auth: { codeHash: "0xauth", txHash: "0xdeploy", index: 0 },
  fundingLock: { codeHash: "0xfunding", txHash: "0xdeploy", index: 1 },
  commitmentLock: { codeHash: "0xcommit", txHash: "0xdeploy", index: 2 },
  simpleUdt: { codeHash: "0xudt", txHash: "0xdeploy", index: 3 },
  rusd: { code_hash: "0xudt", hash_type: "data" as const, args: "0xissuer" },
};

describe("node config", () => {
  it("points FNN at the deployed funding and commitment locks, each with auth", () => {
    const yaml = nodeConfigYaml("alice", FACTS);
    expect(yaml).toContain("name: FundingLock");
    expect(yaml).toContain("code_hash: 0xfunding");
    expect(yaml).toContain("name: CommitmentLock");
    expect(yaml).toContain("code_hash: 0xcommit");
    expect(yaml.match(/tx_hash: 0xdeploy/g)?.length).toBe(5);
  });

  it("whitelists the deployed simple_udt", () => {
    const yaml = nodeConfigYaml("alice", FACTS);
    expect(yaml).toContain("code_hash: 0xudt");
    expect(yaml).toContain('index: "0x3"');
  });
});

describe("browser nodes", () => {
  it("dials a node through its mapped port over WebSocket", () => {
    expect(wsAddress("/dns4/alice/tcp/8228/p2p/QmPeer", 49153)).toBe("/ip4/127.0.0.1/tcp/49153/ws/p2p/QmPeer");
    expect(wsAddress("/dns4/alice/tcp/8228", 49153)).toBe("/ip4/127.0.0.1/tcp/49153/ws");
  });

  it("funds browser accounts from the end of the pool, never from a node's key", () => {
    const first = browserAccount(0, 3);
    expect(first.privateKey).toBe(`0x${DEV_FUNDED_KEYS[13]}`);
    expect(browserAccount(1, 3).privateKey).toBe(`0x${DEV_FUNDED_KEYS[12]}`);
    expect(first.lock.args).toMatch(/^0x[0-9a-f]{40}$/);
    expect(() => browserAccount(11, 3)).toThrow(/not free/);
    expect(() => browserAccount(0, 14)).toThrow(/not free/);
    expect(() => browserAccount(-1, 3)).toThrow(/not free/);
  });

  it("gives fiber-js the deployed scripts, the run's RUSD and a CKB RPC on the page's origin", () => {
    const setup = browserNodeSetup({ facts: FACTS, ckbRpcUrl: "http://127.0.0.1:9/ckb", account: browserAccount(0, 2) });
    const config = JSON.parse(setup.config);
    expect(config.fiber.chain).toBe("dev");
    expect(config.fiber.bootnode_addrs).toEqual([]);
    expect(config.fiber.scripts.map((s: { name: string }) => s.name)).toEqual(["FundingLock", "CommitmentLock"]);
    expect(config.ckb.rpc_url).toBe("http://127.0.0.1:9/ckb");
    expect(config.ckb.udt_whitelist[0].script.code_hash).toBe("0xudt");
    expect(setup.chainSpec).toBe(chainSpec());
    expect(setup.ckbSecretKey).toHaveLength(32);
    expect(setup.fiberSecretKey).toHaveLength(32);
  });

  it("serves an isolated page, fiber-js, and the CKB RPC on one origin", async () => {
    const ckb = await rpcServer((method) => (method === "get_tip_block_number" ? "0x7" : null));
    const dir = join(PACKAGE_ROOT, "test/unit");
    const host = await startBrowserHost({ ckbEndpoint: ckb, fiberJsDir: dir });
    try {
      const page = await fetch(host.url);
      expect(page.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(page.headers.get("cross-origin-embedder-policy")).toBe("require-corp");

      const file = await fetch(`${host.url}/fiber-js/toml.ts`);
      expect(file.status).toBe(200);
      expect(file.headers.get("cross-origin-embedder-policy")).toBe("require-corp");

      expect((await fetch(`${host.url}/fiber-js/..%2Finfrastructure.test.ts`)).status).toBe(404);
      expect((await fetch(`${host.url}/fiber-js/%2E%2E/%2E%2E/package.json`)).status).toBe(404);

      const rpc = await fetch(host.ckbRpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_tip_block_number", params: [] }),
      });
      expect(((await rpc.json()) as { result: string }).result).toBe("0x7");
    } finally {
      await host.close();
    }
  });
});

describe("images and compose", () => {
  const config = GlobalConfigSchema.parse({ fnnVersion: "0.9.1" });
  const images = imageTags("0.9.1", "abc");
  const scenario = (mining?: "auto" | "manual") =>
    parseScenario({
      name: "t",
      nodes: ["alice", "bob"],
      seed: [{ action: "send_payment", from: "alice", to: "bob", amount: 1 }],
      expect: { status: "succeeded" },
      ...(mining === undefined ? {} : { chain: { mining } }),
    });

  it("names images after the versions they contain", () => {
    expect(images.fnn).toBe("flab-fnn:0.9.1-abc");
    expect(images.ckb).toContain("fnn0.9.1");
  });

  it("recognises the lab's images and nobody else's", () => {
    expect(isLabImage("flab-fnn:0.9.1-abc", "flab")).toBe(true);
    expect(isLabImage("flab-ckb:0.207.0-fnn0.9.1-abc", "flab")).toBe(true);
    expect(isLabImage("flab_mw8nyzoid49873-alice:latest", "flab")).toBe(true);
    expect(isLabImage("redis:7-alpine", "flab")).toBe(false);
    expect(isLabImage("flabbergasted:latest", "flab")).toBe(false);
  });

  it("reports why a build failed, not the Dockerfile it echoes afterwards", () => {
    const output = [
      "#7 [3/6] RUN curl https://example/fnn.tar.gz",
      "#7 ERROR: process did not complete successfully: exit code: 22",
      "------",
      " > [3/6] RUN curl https://example/fnn.tar.gz:",
      "0.318 curl: (22) The requested URL returned error: 504",
      "------",
      "fnn.Dockerfile:12",
      "--------------------",
      "  12 | >>> RUN curl https://example/fnn.tar.gz",
      "--------------------",
      "ERROR: failed to build: failed to solve",
    ].join("\r\n");
    const cause = buildFailureCause(output);
    expect(cause).toContain("curl: (22) The requested URL returned error: 504");
    expect(cause).not.toContain("failed to solve");
  });

  it("falls back to the end of the output when there is no failing step to quote", () => {
    expect(buildFailureCause("one\ntwo\nCannot connect to the Docker daemon")).toContain("Cannot connect");
  });

  it("digests the build context, so a changed file means a new tag", async () => {
    const digest = await contextDigest();
    expect(digest).toMatch(/^[0-9a-f]{12}$/);
    expect(await contextDigest()).toBe(digest);
  });

  it("uses the shared images and never builds per run", () => {
    const project = buildComposeProject(scenario(), "run1", config, images);
    expect(project.services.alice?.image).toBe(images.fnn);
    expect(project.services.ckb?.image).toBe(images.ckb);
    expect(JSON.stringify(project)).not.toContain('"build"');
  });

  it("derives every name from the run-id", () => {
    const a = JSON.stringify(buildComposeProject(scenario(), "run1", config, images));
    const b = JSON.stringify(buildComposeProject(scenario(), "run2", config, images));
    expect(a).toContain("flab_run1_alice");
    expect(b).not.toContain("run1");
  });

  it("publishes ports only on loopback, on ports the OS picks", () => {
    const project = buildComposeProject(scenario(), "run1", config, images);
    for (const service of Object.values(project.services)) {
      for (const port of service.ports ?? []) expect(port).toMatch(/^127\.0\.0\.1::\d+$/);
    }
  });

  it("runs the miner only when a scenario asks for it", () => {
    const mining = (mode?: "auto" | "manual") =>
      buildComposeProject(scenario(mode), "run1", config, images).services.ckb?.environment?.CKB_AUTO_MINE;
    expect(mining()).toBe("false");
    expect(mining("auto")).toBe("true");
  });

  it("runs FNN as the invoking user when told one, so its files stay removable", () => {
    expect(buildComposeProject(scenario(), "r", config, images, "1001:1001").services.alice?.user).toBe("1001:1001");
    expect(buildComposeProject(scenario(), "r", config, images, null).services.alice?.user).toBeUndefined();
  });
});

describe("suite reporting", () => {
  const result: SuiteResult = {
    durationMs: 3000,
    passed: 1,
    failed: 1,
    errors: 1,
    cases: [
      { scenario: "ok", status: "passed", runId: "r1", durationMs: 1000, messages: [] },
      { scenario: "wrong", status: "failed", runId: "r2", durationMs: 1000, messages: [`fee <expected> & "got"`] },
      { scenario: "broken", status: "error", runId: null, durationMs: 1000, messages: ["docker\u0007 failed"] },
    ],
  };

  it("writes JUnit a CI server can read", () => {
    const xml = renderJUnit(result);
    expect(xml).toContain('<testsuites name="fiber-lab" tests="3" failures="1" errors="1" time="3.000">');
    expect(xml).toContain('<testcase classname="fiber-lab" name="ok" time="1.000">');
    expect(xml).toContain("<system-out>run-id: r2</system-out>");
  });

  it("escapes what it cannot print literally", () => {
    const xml = renderJUnit(result);
    expect(xml).toContain("fee &lt;expected&gt; &amp; &quot;got&quot;");
    expect(xml).not.toContain("\u0007");
  });

  it("marks failures and errors differently", () => {
    const xml = renderJUnit(result);
    expect(xml).toMatch(/name="wrong"[\s\S]*?<failure/);
    expect(xml).toMatch(/name="broken"[\s\S]*?<error/);
  });

  it("exits with the code of the worst outcome", () => {
    const counts = (passed: number, failed: number, errors: number): SuiteResult => ({ cases: [], durationMs: 0, passed, failed, errors });
    expect(suiteExitCode(counts(3, 0, 0))).toBe(0);
    expect(suiteExitCode(counts(2, 1, 0))).toBe(3);
    expect(suiteExitCode(counts(1, 1, 1))).toBe(2);
  });
});
