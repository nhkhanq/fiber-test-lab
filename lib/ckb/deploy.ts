import { ccc } from "@ckb-ccc/core";
import { DEV_FAUCET_KEY, FIBER_CONTRACTS } from "../constants";
import type { CkbChain, DeployedCell, GenesisBlockFacts, GenesisFacts } from "./chain";

const SECP256K1_CODE_HASH = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8";
const UNSPENDABLE_ARGS = `0x${"00".repeat(20)}`;

export type ContractName = (typeof FIBER_CONTRACTS)[number];

export function hexKey(key: string): string {
  return key.startsWith("0x") ? key : `0x${key}`;
}

export function devnetClient(ckbEndpoint: string, genesis: GenesisBlockFacts): ccc.ClientPublicTestnet {
  const base = new ccc.ClientPublicTestnet({ url: ckbEndpoint });
  return new ccc.ClientPublicTestnet({
    url: ckbEndpoint,
    scripts: {
      ...base.scripts,
      [ccc.KnownScript.Secp256k1Blake160]: {
        codeHash: SECP256K1_CODE_HASH,
        hashType: "type",
        cellDeps: [
          {
            cellDep: {
              outPoint: { txHash: genesis.secp256k1DepGroup.txHash, index: genesis.secp256k1DepGroup.index },
              depType: "depGroup",
            },
          },
        ],
      },
    },
  });
}

/** The faucet's secp256k1 lock hash: the args of the run's RUSD. */
export function faucetLockHash(): string {
  const signer = new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet(), hexKey(DEV_FAUCET_KEY));
  return ccc.Script.from({ codeHash: SECP256K1_CODE_HASH, hashType: "type", args: ccc.hashCkb(signer.publicKey).slice(0, 42) }).hash();
}

export function occupiedCkb(dataBytes: number): bigint {
  // capacity 8 + lock (code_hash 32, hash_type 1, args 20) + data
  return BigInt(8 + 32 + 1 + 20 + dataBytes) * 100_000_000n;
}

/** Deploy Fiber's contracts in one transaction from the faucet. The cells sit under a lock nobody
 *  can sign for, so no later transaction can consume them by accident. */
export async function deployFiberContracts(params: {
  chain: CkbChain;
  genesis: GenesisBlockFacts;
  binaries: Record<ContractName, Uint8Array>;
  timeoutMs: number;
  probeIntervalMs: number;
}): Promise<GenesisFacts> {
  const { chain, genesis, binaries, timeoutMs, probeIntervalMs } = params;
  await chain.syncIndexer();
  const client = devnetClient(chain.endpoint, genesis);
  const signer = new ccc.SignerCkbPrivateKey(client, hexKey(DEV_FAUCET_KEY));
  const lock = ccc.Script.from({ codeHash: SECP256K1_CODE_HASH, hashType: "type", args: UNSPENDABLE_ARGS });

  const data = FIBER_CONTRACTS.map((name) => ccc.hexFrom(binaries[name]));
  const tx = ccc.Transaction.from({
    outputs: FIBER_CONTRACTS.map((name) => ({ lock, capacity: occupiedCkb(binaries[name].length) })),
    outputsData: data,
  });
  await tx.completeInputsByCapacity(signer);
  await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.Secp256k1Blake160);
  await tx.completeFeeBy(signer, 1000n);
  const txHash = await client.sendTransaction(await signer.signTransaction(tx), "passthrough");
  await chain.waitForCommit(txHash, timeoutMs, probeIntervalMs);

  const cell = (name: ContractName): DeployedCell => {
    const index = FIBER_CONTRACTS.indexOf(name);
    return { codeHash: ccc.hashCkb(data[index]!), txHash, index };
  };
  const simpleUdt = cell("simple_udt");
  return {
    ...genesis,
    auth: cell("auth"),
    fundingLock: cell("funding-lock"),
    commitmentLock: cell("commitment-lock"),
    simpleUdt,
    rusd: { code_hash: simpleUdt.codeHash, hash_type: "data", args: faucetLockHash() },
  };
}
