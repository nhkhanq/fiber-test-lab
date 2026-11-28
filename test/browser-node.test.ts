import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../lib/config";
import { setupScenario, type BrowserNodeSetup } from "../test-kit";

const TIMEOUT_MS = 600_000;
const CKB = 100_000_000n;
// fiber-js must be the release of the FNN the lab runs; FIBER_LAB_FIBER_JS_DIR points at another build.
const fiberJsDir =
  process.env.FIBER_LAB_FIBER_JS_DIR ?? dirname(createRequire(import.meta.url).resolve("@nervosnetwork/fiber-js"));
const fiberJsVersion = (JSON.parse(readFileSync(join(fiberJsDir, "..", "package.json"), "utf8")) as { version: string }).version;
const matchesFnn = fiberJsVersion === loadConfig().fnnVersion;
const hex = (n: bigint) => `0x${n.toString(16)}`;

// Passed as a string: vitest rewrites import() inside a function it compiles, and the page has no such helper.
async function startBrowserNode(page: Page, url: string, setup: BrowserNodeSetup): Promise<{ pubkey: string }> {
  await page.goto(url);
  const args = JSON.stringify({
    config: setup.config,
    chainSpec: setup.chainSpec,
    fiberKey: [...setup.fiberSecretKey],
    ckbKey: [...setup.ckbSecretKey],
  });
  return page.evaluate(`(async () => {
    const { config, chainSpec, fiberKey, ckbKey } = ${args};
    const { Fiber } = await import("/fiber-js/index.js");
    window.fiber = new Fiber();
    await window.fiber.start(config, new Uint8Array(fiberKey), new Uint8Array(ckbKey), chainSpec, "info", "/flab-browser");
    return window.fiber.invokeCommand("node_info");
  })()`) as Promise<{ pubkey: string }>;
}

function browserCall(page: Page) {
  return async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const r = await page.evaluate(
      async ({ method, params }) => {
        try {
          const fiber = (globalThis as unknown as { fiber: { invokeCommand(m: string, p: unknown[]): Promise<unknown> } }).fiber;
          return { ok: await fiber.invokeCommand(method, [params]) };
        } catch (error) {
          return { error: String((error as Error)?.message ?? error) };
        }
      },
      { method, params },
    );
    if ("error" in r) throw new Error(`${method}: ${r.error}`);
    return r.ok as T;
  };
}

interface BrowserChannel {
  state: { state_name: string };
  local_balance: string;
  funding_udt_type_script: unknown;
}

describe("browser node", () => {
  it.skipIf(!matchesFnn)(
    "a fiber-js node in Chromium dials a lab node over WebSocket, opens CKB and RUSD channels, and pays",
    async () => {
      const ctx = await setupScenario({ name: "browser-peer", nodes: ["alice"] });
      const host = await ctx.startBrowserHost({ fiberJsDir });
      let browser: Browser | undefined;
      try {
        const setup = ctx.browserNode({ ckbRpcUrl: host.ckbRpcUrl });
        await ctx.mintRusd(setup.lock, 1_000_000);

        browser = await chromium.launch({ headless: true });
        const page = await browser.newPage();
        const info = await startBrowserNode(page, host.url, setup);
        expect(info.pubkey).toMatch(/^0?x?[0-9a-f]{66}$/);
        const call = browserCall(page);

        await call("connect_peer", { address: ctx.wsAddress("alice") });
        const alice = (await ctx.call("alice", "node_info")) as { pubkey: string };
        await ctx.mineUntil(
          async () => ((await call<{ peers: { pubkey: string }[] }>("list_peers")).peers.some((p) => p.pubkey === alice.pubkey) ? true : null),
          { label: "the browser node to connect to alice" },
        );

        const ready = (udt: boolean) =>
          ctx.mineUntil(
            async () => {
              const { channels } = await call<{ channels: BrowserChannel[] }>("list_channels");
              return channels.find((c) => c.state.state_name === "ChannelReady" && Boolean(c.funding_udt_type_script) === udt) ?? null;
            },
            { label: `the browser's ${udt ? "RUSD" : "CKB"} channel to be ready`, timeoutMs: 300_000 },
          );

        await call("open_channel", { pubkey: alice.pubkey, funding_amount: hex(500n * CKB), public: true });
        await ready(false);
        const invoice = await ctx.newInvoice("alice", 10);
        await call("send_payment", { invoice: invoice.address });
        const paid = await ctx.mineUntil(
          async () => {
            const p = await call<{ status: string }>("get_payment", { payment_hash: invoice.paymentHash });
            return p.status === "Success" || p.status === "Failed" ? p.status : null;
          },
          { label: "the browser's CKB payment" },
        );
        expect(paid).toBe("Success");
        expect(((await ctx.call("alice", "get_invoice", [{ payment_hash: invoice.paymentHash }])) as { status: string }).status).toBe("Paid");

        await call("open_channel", { pubkey: alice.pubkey, funding_amount: hex(10_000n), funding_udt_type_script: ctx.rusd, public: true });
        await ready(true);
        const rusdInvoice = await ctx.newInvoice("alice", 100, { asset: "RUSD" });
        await call("send_payment", { invoice: rusdInvoice.address });
        const rusdPaid = await ctx.mineUntil(
          async () => {
            const p = await call<{ status: string }>("get_payment", { payment_hash: rusdInvoice.paymentHash });
            return p.status === "Success" || p.status === "Failed" ? p.status : null;
          },
          { label: "the browser's RUSD payment" },
        );
        expect(rusdPaid).toBe("Success");
        expect((await ctx.balances("alice", { asset: "RUSD" })).local).toBe(100n);
      } finally {
        await browser?.close();
        await host.close();
        await ctx.reset();
      }
    },
    TIMEOUT_MS,
  );
});
