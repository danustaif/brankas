// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { brankasPolicyScript, freezeGuardScript } from "@brankas/off-chain";
//
// Node-only helpers (reading the environment, building a wallet from it) live
// behind the "@brankas/off-chain/node" subpath so they never reach a browser
// bundle. Provider configuration (config.ts) and deployments/*.json IO
// (deployment.ts) are exported from "./node" too.
export * from "./datum.js";
export * from "./errors.js";
export * from "./events.js";
export * from "./read.js";
export * from "./scripts.js";
export * from "./tx/index.js";
