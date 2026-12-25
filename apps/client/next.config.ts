import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Static files in out/, for the Worker bikemap-web (wrangler.jsonc)
  output: "export",
  images: { unoptimized: true },
};

export default nextConfig;
