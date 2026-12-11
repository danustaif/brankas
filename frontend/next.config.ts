import type { NextConfig } from "next";

// The browser only talks to this origin: /api/* is proxied to the backend,
// which holds the provider key. No provider key or mnemonic reaches this
// process or the browser.
const backend = process.env.BACKEND_URL ?? "http://127.0.0.1:8787";

const nextConfig: NextConfig = {
  rewrites() {
    return [{ source: "/api/:path*", destination: `${backend}/:path*` }];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
