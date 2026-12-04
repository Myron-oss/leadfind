import type { NextConfig } from "next";

// LEADFIND — локальный MVP. Данные читаются из SQLite на каждом запросе,
// поэтому Cache Components выключены: все API-маршруты динамические.
const nextConfig: NextConfig = {
  cacheComponents: false,
  poweredByHeader: false,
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
