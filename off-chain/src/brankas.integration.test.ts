import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./scripts.js";

// End-to-end tests against a real local devnet (Yaci DevKit). Gated so they run
// ONLY when a devnet is available and the on-chain blueprint has been built:
//
//   • INDEXER_URL — written to ../.env by `just -f devnet/Justfile dev`, or
//     exported by the devnet component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise they skip, so `just test` stays green with no devnet. This file
// ends in `.test.ts`, so it is excluded from the library build (tsconfig).

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure, but only
// once a devnet is actually live (INDEXER_URL set).
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Brankas on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

(canRun ? describe : describe.skip)("Brankas on a Yaci devnet", () => {
  it("connects and reads protocol parameters", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const params = await provider.fetchProtocolParameters();
    expect(params.minFeeA).toBeGreaterThan(0);
  }, 60_000);
});
