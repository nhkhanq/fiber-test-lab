import { ccc } from "@ckb-ccc/core";
import type { CkbChain, GenesisFacts, LockScript, UdtScript } from "../ckb/chain";
import { devnetClient, hexKey } from "../ckb/deploy";
import { DEV_FAUCET_KEY } from "../constants";

export type { UdtScript };

export interface MintResult {
  script: UdtScript;
  txHash: string;
}

/** Issue RUSD to `to`. Every mint in a run comes from the faucet, so every node holds the same
 *  token and a UDT payment can cross more than one channel. */
export async function mintUdt(params: {
  chain: CkbChain;
  genesis: GenesisFacts;
  to: LockScript;
  amount: bigint;
  timeoutMs: number;
  probeIntervalMs: number;
}): Promise<MintResult> {
  const { chain, genesis, to, amount, timeoutMs, probeIntervalMs } = params;
  await chain.syncIndexer();

  const client = devnetClient(chain.endpoint, genesis);
  const issuer = new ccc.SignerCkbPrivateKey(client, hexKey(DEV_FAUCET_KEY));
  const { rusd, simpleUdt } = genesis;
  const type = ccc.Script.from({ codeHash: rusd.code_hash, hashType: rusd.hash_type, args: rusd.args });
  const lock = ccc.Script.from({ codeHash: to.code_hash, hashType: to.hash_type as ccc.HashTypeLike, args: to.args });

  const tx = ccc.Transaction.from({
    outputs: [{ lock, type, capacity: ccc.fixedPointFrom(300) }],
    outputsData: [ccc.numLeToBytes(amount, 16)],
  });
  tx.cellDeps.push(
    ccc.CellDep.from({ outPoint: { txHash: simpleUdt.txHash, index: simpleUdt.index }, depType: "code" }),
  );
  await tx.completeInputsByCapacity(issuer);
  await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.Secp256k1Blake160);
  await tx.completeFeeBy(issuer, 1000n);

  const txHash = await client.sendTransaction(await issuer.signTransaction(tx), "passthrough");
  await chain.waitForCommit(txHash, timeoutMs, probeIntervalMs);
  return { script: rusd, txHash };
}
