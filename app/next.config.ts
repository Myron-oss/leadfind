import type { NextConfig } from "next";

// LEADFIND — локальный MVP. Данные читаются из SQLite на каждом запросе,
// поэтому Cache Components выключены: все API-маршруты динамические.
const nextConfig: NextConfig = {
  cacheComponents: false,
  poweredByHeader: false,
  turbopack: {
    rules: {
      // Tailwind обрабатывает только глобальные стили. CSS-модули идут штатным
      // путём Next, иначе их классы теряются (styles.button === undefined).
      "*.css": {
        condition: { not: { path: /\.module\.css$/ } },
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
