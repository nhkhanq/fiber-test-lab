import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve, sep } from "node:path";
import { ccc } from "@ckb-ccc/core";
import type { GenesisFacts, LockScript } from "../ckb/chain";
import { DEV_FUNDED_KEYS, PACKAGE_ROOT } from "../constants";
import { fiberScripts, udtWhitelist } from "./nodeConfig";

const SECP256K1_CODE_HASH = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8";

/** The chain spec every node of a run builds genesis from. It loads no files, so a wasm node can
 *  use it as a string. */
export function chainSpec(): string {
  return readFileSync(join(PACKAGE_ROOT, "topology/docker/ckb/dev.toml"), "utf8");
}

export interface BrowserAccount {
  privateKey: string;
  lock: LockScript;
}

/** A funded devnet account no node of the run uses. Accounts are taken from the end of the pool,
 *  nodes from the start, so the two never meet. */
export function browserAccount(account: number, nodeCount: number): BrowserAccount {
  const index = DEV_FUNDED_KEYS.length - 1 - account;
  if (!Number.isInteger(account) || account < 0 || index < nodeCount) {
    throw new Error(
      `Browser account ${account} is not free: ${nodeCount} nodes use the first ${nodeCount} of ${DEV_FUNDED_KEYS.length} funded accounts`,
    );
  }
  const privateKey = `0x${DEV_FUNDED_KEYS[index]}`;
  const signer = new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet(), privateKey);
  return {
    privateKey,
    lock: { code_hash: SECP256K1_CODE_HASH, hash_type: "type", args: ccc.hashCkb(signer.publicKey).slice(0, 42) },
  };
}

/** `/dns4/alice/tcp/8228/p2p/Qm…` seen from the host: the mapped port, over WebSocket. */
export function wsAddress(announced: string, p2pPort: number): string {
  const peer = /\/p2p\/([^/]+)/.exec(announced)?.[1];
  return `/ip4/127.0.0.1/tcp/${p2pPort}/ws${peer === undefined ? "" : `/p2p/${peer}`}`;
}

export interface BrowserNodeSetup {
  /** Pass to fiber-js `Fiber.start` as the config. */
  config: string;
  chainSpec: string;
  ckbSecretKey: Uint8Array;
  /** A fresh node identity. Keep it to bring the same node back after a reload. */
  fiberSecretKey: Uint8Array;
  lock: LockScript;
}

export function browserNodeSetup(params: {
  facts: GenesisFacts;
  ckbRpcUrl: string;
  account: BrowserAccount;
}): BrowserNodeSetup {
  const { facts, ckbRpcUrl, account } = params;
  const config = {
    fiber: {
      listening_addr: "/ip4/127.0.0.1/tcp/8228",
      announce_listening_addr: false,
      chain: "dev",
      bootnode_addrs: [],
      scripts: fiberScripts(facts),
    },
    rpc: { listening_addr: "127.0.0.1:8227" },
    ckb: { rpc_url: ckbRpcUrl, udt_whitelist: udtWhitelist(facts) },
    services: ["fiber", "rpc", "ckb"],
  };
  return {
    config: JSON.stringify(config),
    chainSpec: chainSpec(),
    ckbSecretKey: new Uint8Array(Buffer.from(account.privateKey.slice(2), "hex")),
    fiberSecretKey: new Uint8Array(randomBytes(32)),
    lock: account.lock,
  };
}

const ISOLATION = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
};

const TYPES: Record<string, string> = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".map": "application/json",
};

export interface BrowserHost {
  url: string;
  /** Same origin as the page, so the node reaches CKB without CORS. */
  ckbRpcUrl: string;
  close(): Promise<void>;
}

/** A loopback page a browser Fiber node can run in: cross-origin isolated (fiber-js needs
 *  SharedArrayBuffer), fiber-js served from `fiberJsDir` under `/fiber-js/`, and the run's CKB RPC
 *  proxied at `/ckb`. */
export async function startBrowserHost(params: { ckbEndpoint: string; fiberJsDir: string; port?: number }): Promise<BrowserHost> {
  const root = resolve(params.fiberJsDir);
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      if (url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...ISOLATION });
        res.end("<!doctype html><meta charset=utf-8><title>fiber-lab browser node</title><body></body>");
        return;
      }
      if (url.pathname === "/ckb" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const upstream = await fetch(params.ckbEndpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: Buffer.concat(chunks),
        });
        res.writeHead(upstream.status, { "content-type": "application/json", ...ISOLATION });
        res.end(Buffer.from(await upstream.arrayBuffer()));
        return;
      }
      if (url.pathname.startsWith("/fiber-js/")) {
        const file = resolve(root, decodeURIComponent(url.pathname.slice("/fiber-js/".length)));
        if ((file === root || file.startsWith(root + sep)) && (await stat(file).catch(() => null))?.isFile()) {
          res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", ...ISOLATION });
          res.end(await readFile(file));
          return;
        }
      }
      res.writeHead(404, ISOLATION);
      res.end();
    } catch (error) {
      res.writeHead(502, ISOLATION);
      res.end(error instanceof Error ? error.message : String(error));
    }
  });
  await new Promise<void>((done) => server.listen(params.port ?? 0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    ckbRpcUrl: `${url}/ckb`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
