import { bundledBlueprint, DEVNET_PARAMS, vaultScripts } from "@brankas/off-chain";
import { blueprintHash, type Deployment, deploymentFromVault } from "@brankas/off-chain/node";

/** A consistent devnet deployment record (dummy seeds), as `deploy` writes it. */
export function deployment(): Deployment {
  return deploymentFromVault({
    network: "devnet",
    vault: vaultScripts({
      networkId: 0,
      owner: "a1".repeat(28),
      guardian: "b2".repeat(28),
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
