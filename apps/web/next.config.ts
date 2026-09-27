import path from "node:path";
import type { NextConfig } from "next";
import webpack from "webpack";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: [
    "@solana/wallet-adapter-react",
    "@solana/wallet-adapter-react-ui",
    "@solana/wallet-adapter-phantom",
    "@solana/wallet-adapter-solflare",
  ],
  webpack(config, { isServer }) {
    if (!isServer) {
      const shim = path.resolve(process.cwd(), "src/lib/browser-crypto.ts");
      config.resolve.alias = {
        ...(config.resolve.alias ?? {}),
        "node:crypto": shim,
      };
      config.plugins.push(new webpack.NormalModuleReplacementPlugin(/^node:crypto$/, shim));
    }
    return config;
  },
};

export default nextConfig;
