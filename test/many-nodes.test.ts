import { describe, expect, it } from "vitest";
import { describeEnvironment } from "../lib/scenario/environment";
import { setupScenario } from "../test-kit";

const SPOKES = ["s1", "s2", "s3", "s4", "s5", "s6", "s7"];
const TIMEOUT_MS = 900_000;

describe("many nodes", () => {
  it(
    "runs eight nodes, more than the six accounts genesis used to fund, and routes between two of them",
    async () => {
      const ctx = await setupScenario(
        {
          name: "hub-and-seven",
          nodes: ["hub", ...SPOKES],
          channels: [
            { from: "s1", to: "hub", capacity: 500 },
            ...SPOKES.slice(1).map((s) => ({ from: "hub", to: s, capacity: 500 })),
          ],
        },
        { config: { maxNodesPerScenario: 8 } },
      );
      try {
        const env = describeEnvironment(ctx.store.data);
        expect(Object.keys(env.nodes)).toHaveLength(8);
        expect(new Set(Object.values(env.nodes).map((n) => n.privateKey)).size).toBe(8);
        expect(new Set(Object.values(env.nodes).map((n) => n.pubkey)).size).toBe(8);

        const before = (await ctx.balances("s7", { peer: "hub" })).local;
        for (const spoke of SPOKES.slice(1)) {
          expect((await ctx.pay("hub", spoke, 1)).state, `hub -> ${spoke}`).toBe("succeeded");
        }
        const routed = await ctx.pay("s1", "s7", 2);
        expect(routed.state).toBe("succeeded");
        expect((await ctx.balances("s7", { peer: "hub" })).local - before).toBe(3n * 100_000_000n);
      } finally {
        await ctx.reset();
      }
    },
    TIMEOUT_MS,
  );
});
