import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  // The dev badge sits on top of the bottom-left corner of the frame.
  devIndicators: false,
  cacheComponents: true,
  partialPrefetching: true,
};

export default nextConfig;
