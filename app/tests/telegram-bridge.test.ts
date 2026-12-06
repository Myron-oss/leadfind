import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bridgeBaseUrl, bridgeRequest, bridgeToken } from "../src/lib/telegram-bridge";
import { HttpError } from "../src/lib/errors";

const root = path.join(__dirname, "..");
const TOKEN = "x".repeat(48);

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("серверный адаптер Telegram-моста", () => {
  it("принимает только loopback http", () => {
    expect(bridgeBaseUrl({} as NodeJS.ProcessEnv)).toBe("http://127.0.0.1:3101");
    expect(bridgeBaseUrl({ LEADFIND_BRIDGE_URL: "http://localhost:4000" } as unknown as NodeJS.ProcessEnv)).toBe("http://localhost:4000");
    for (const bad of ["https://bridge.example.com", "http://192.168.1.5:3101", "http://user:pw@127.0.0.1:3101", "nonsense"]) {
      expect(() => bridgeBaseUrl({ LEADFIND_BRIDGE_URL: bad } as unknown as NodeJS.ProcessEnv)).toThrow(HttpError);
    }
  });

  it("читает токен из окружения или файла состояния моста", () => {
    expect(bridgeToken({ LEADFIND_BRIDGE_TOKEN: TOKEN } as unknown as NodeJS.ProcessEnv)).toBe(TOKEN);
    expect(bridgeToken({ LEADFIND_BRIDGE_TOKEN: "short" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-bridge-"));
    expect(bridgeToken({ LEADFIND_BRIDGE_STATE_DIR: dir } as unknown as NodeJS.ProcessEnv)).toBeNull();
    fs.writeFileSync(path.join(dir, "api-token"), TOKEN + "\n");
    expect(bridgeToken({ LEADFIND_BRIDGE_STATE_DIR: dir } as unknown as NodeJS.ProcessEnv)).toBe(TOKEN);
  });

  it("передаёт токен только в заголовке и переводит ошибки моста", async () => {
    vi.stubEnv("LEADFIND_BRIDGE_TOKEN", TOKEN);
    vi.stubEnv("LEADFIND_BRIDGE_URL", "");
    const calls: [string, RequestInit][] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return new Response(JSON.stringify({ error: { code: "telegram_not_connected", message: "x" } }), { status: 503 });
    });
    await expect(bridgeRequest("GET", "/v1/dialogs")).rejects.toMatchObject({ status: 409, message: "Telegram-аккаунт не подключён" });
    expect(calls[0][0]).toBe("http://127.0.0.1:3101/v1/dialogs");
    expect(new Headers(calls[0][1].headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls[0][0]).not.toContain(TOKEN);
  });

  it("недоступный мост — понятная ошибка 503, а не падение", async () => {
    vi.stubEnv("LEADFIND_BRIDGE_TOKEN", TOKEN);
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    await expect(bridgeRequest("GET", "/v1/status")).rejects.toMatchObject({ status: 503, message: "Telegram-мост не запущен" });
  });

  it("медленный ответ моста — таймаут, а не «мост не запущен»", async () => {
    vi.stubEnv("LEADFIND_BRIDGE_TOKEN", TOKEN);
    vi.stubGlobal("fetch", async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    await expect(bridgeRequest("POST", "/v1/account/login/code", { code: "1" })).rejects.toMatchObject({
      status: 504,
      message: "Telegram-мост не ответил вовремя",
    });
  });

  it("токен и адаптер не попадают в клиентский код", () => {
    const files = walk(path.join(root, "src")).filter((f) => /\.(ts|tsx)$/.test(f));
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8");
      expect(src, f).not.toMatch(/NEXT_PUBLIC_[A-Z_]*BRIDGE|NEXT_PUBLIC_[A-Z_]*TOKEN/);
      if (/^["']use client["']/.test(src.trimStart())) {
        expect(src, f).not.toMatch(/telegram-bridge["']/);
        expect(src, f).not.toMatch(/LEADFIND_BRIDGE_TOKEN/);
      }
    }
  });

  it("в приложении нет маршрута отправки сообщений Telegram", () => {
    const routes = walk(path.join(root, "src/app/api")).filter((f) => f.endsWith("route.ts")).map((f) => path.relative(root, f));
    const telegramRoutes = routes.filter((r) => r.includes("telegram"));
    expect(telegramRoutes.length).toBeGreaterThan(0);
    expect(telegramRoutes.filter((r) => /send/i.test(r))).toEqual([]);
    const adapter = fs.readFileSync(path.join(root, "src/lib/telegram-bridge.ts"), "utf8");
    expect(adapter).not.toMatch(/send_message|sendMessage|\/send\b/);
  });
});
