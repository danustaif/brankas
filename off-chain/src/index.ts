// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { brankasPolicyScript, freezeGuardScript } from "@brankas/off-chain";
//
// Node-only helpers (reading the environment, building a wallet from it) live
// behind the "@brankas/off-chain/node" subpath so they never reach a browser
// bundle.
export * from "./scripts.js";
