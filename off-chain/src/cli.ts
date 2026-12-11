import { brankasValidators } from "./scripts.js";
import { loadEnv } from "./node.js";

// Runnable entry point for `just dev` / `npm start`. Prints which validators
// are bundled and whether the environment is ready to submit transactions. The
// blueprint is bundled from ../blueprint/plutus.json before this runs (the npm
// "pre" hooks call scripts/bundle-blueprint.mjs). Transaction commands arrive
// with the Brankas builders.

function printStatus(): void {
  const validators = brankasValidators();
  if (validators === null) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component first:  just -f ../on-chain/Justfile build");
    return;
  }

  console.log("Bundled on-chain blueprint:");
  console.log(`  brankas_policy: ${validators.brankasPolicy.length} hex chars`);
  console.log(`  freeze_guard:   ${validators.freezeGuard.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  console.log(`Environment ready: ${env.env.network} via ${env.env.provider.kind}.`);
}

const [command] = process.argv.slice(2);
if (command === undefined || command === "status") {
  printStatus();
} else {
  console.error(`Unknown command "${command}". Use: status`);
  process.exit(1);
}
