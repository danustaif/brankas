import { bundledBlueprint, DEVNET_PARAMS, vaultScripts } from "@brankas/off-chain";
import { deserializeAddress, MeshWallet } from "@meshsdk/core";
import { blueprintHash, type Deployment, deploymentFromVault } from "@brankas/off-chain/node";

/** A consistent devnet deployment record (dummy seeds), as `deploy` writes it. */
export function deployment(guardian = "b2".repeat(28)): Deployment {
  return deploymentFromVault({
    network: "devnet",
    vault: vaultScripts({
      networkId: 0,
      owner: "a1".repeat(28),
      guardian,
      seeds: {
        members: { txHash: "01".repeat(32), outputIndex: 0 },
        guard: { txHash: "01".repeat(32), outputIndex: 1 },
        wallet: { txHash: "02".repeat(32), outputIndex: 0 },
      },
      params: DEVNET_PARAMS,
    }),
    blueprintHash: blueprintHash(bundledBlueprint!),
  });
}

/** A throwaway key wallet that signs CIP-8 messages, as a browser wallet would. */
export async function signer() {
  const words = MeshWallet.brew() as string[];
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const pkh = deserializeAddress(address).pubKeyHash;
  /** The body a guardian write sends: the signed message and its signature. */
  const sign = async (action: string, vault: string, data: unknown, time: number) => {
    const payload = Buffer.from(JSON.stringify({ app: "brankas", action, vault, time, data }), "utf8").toString("hex");
    const { signature, key } = await wallet.signData(payload, address);
    return { payload, signature, key };
  };
  return { address, pkh, sign };
}
