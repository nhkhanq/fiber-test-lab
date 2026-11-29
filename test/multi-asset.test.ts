import { describe, expect, it } from "vitest";
import { loadConfig } from "../lib/config";
import { reset } from "../lib/docker/orchestrator";
import { runScenario } from "../lib/scenario/run";

const SCENARIO = "multi-asset";
const TIMEOUT_MS = 300_000;

describe("multi-asset", () => {
  it(
    "Alice pays Bob in RUSD (sUDT) over a UDT channel — succeeds",
    async () => {
      const config = loadConfig();
      const { up, store, expectation } = await runScenario(SCENARIO, config);
      try {
        expect(expectation?.match, "expectation should match").toBe(true);

        const mint = store.data.steps.find((s) => s.action === "mint_udt");
        expect(mint, "should have a mint_udt step").toBeTruthy();

        const send = store.data.steps.find((s) => s.action === "send_payment");
        expect((send?.result as { status?: string })?.status, "payment RUSD Success").toBe("Success");
        expect((send?.input as { asset?: string })?.asset).toBe("RUSD");
      } finally {
        await reset(up.runId, config);
      }
    },
    TIMEOUT_MS,
  );

  it(
    "Alice pays Charlie in RUSD through Bob: both channels carry the one RUSD the faucet issued",
    async () => {
      const config = loadConfig();
      const { up, store, expectation } = await runScenario("rusd-two-hop", config);
      try {
        expect(expectation?.match, JSON.stringify(expectation)).toBe(true);
        const mints = store.data.steps.filter((s) => s.action === "mint_udt");
        expect(mints.map((m) => (m.input as { node: string }).node).sort()).toEqual(["alice", "bob"]);
        const scripts = mints.map((m) => JSON.stringify((m.result as { script: unknown }).script));
        expect(new Set(scripts).size).toBe(1);
        expect(JSON.parse(scripts[0]!)).toEqual(up.genesis.rusd);
      } finally {
        await reset(up.runId, config);
      }
    },
    TIMEOUT_MS,
  );
});
