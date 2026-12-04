import os from "node:os";
import path from "node:path";

// Проверяем браузер компьютера во время запуска, а не включаем его пути в
// трассировку server bundle. Magic comment поддерживается локальной версией Next.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require(/* turbopackIgnore: true */ "node:fs") as typeof import("node:fs");

// Определение локального браузера без запуска Playwright (безопасно для сервера Next.js).

export interface BrowserInfo {
  available: boolean;
  path: string | null;
  label: string;
}

const CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];

export type WebSearchEngine = "google" | "duckduckgo";

/**
 * Поисковик для проверки сайтов. По умолчанию — обычный поиск Google в том же
 * окне Chrome, что и Google Maps. Другой вариант включается только явно:
 * LEADFIND_WEB_SEARCH=duckduckgo в .env.local.
 */
export function webSearchEngine(env: NodeJS.ProcessEnv = process.env): WebSearchEngine {
  return env.LEADFIND_WEB_SEARCH?.trim().toLowerCase() === "duckduckgo" ? "duckduckgo" : "google";
}

export function webSearchLabel(engine: WebSearchEngine = webSearchEngine()): string {
  return engine === "duckduckgo" ? "DuckDuckGo" : "поиск Google";
}

function isExecutableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch { return false; }
}

export function detectBrowser(): BrowserInfo {
  const custom = process.env.LEADFIND_BROWSER_PATH;
  if (custom) {
    return isExecutableFile(custom)
      ? { available: true, path: custom, label: path.basename(custom) }
      : { available: false, path: null, label: "LEADFIND_BROWSER_PATH должен указывать на доступный исполняемый файл браузера" };
  }
  for (const p of CANDIDATES) {
    if (isExecutableFile(p)) return { available: true, path: p, label: /chromium/i.test(p) ? "Chromium" : "Google Chrome" };
  }
  return {
    available: false,
    path: null,
    label: "Google Chrome не найден. Установите Chrome или укажите путь в LEADFIND_BROWSER_PATH",
  };
}
