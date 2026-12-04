import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { openDb, run, setDb } from "../src/lib/db";
import { normPhone } from "../src/lib/classify";
import { phoneRegionFromAddress } from "../src/lib/phone-region";
import { checkClientPhone, leadPayload, phoneStatuses } from "../src/lib/telegram-phone";
import { PHONE_STATUS_LABEL, type PhoneLookupStatus } from "../src/lib/telegram-view";

// Изолированные тесты: мост подменён fetch-заглушкой, реальные номера и Telegram не используются.

const root = path.join(__dirname, "..");
const TOKEN = "y".repeat(48);

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

function biz(id: number, phone: string | null, address: string | null) {
  run(
    "INSERT INTO businesses(id, mode, source, source_id, name, category, city, address, phone, first_seen_at) VALUES(?, 'real', 'test', ?, ?, 'Кофейня', 'Київ', ?, ?, '2026-12-01')",
    id,
    `t:${id}`,
    `Кофейня ${id}`,
    address,
    phone,
  );
}

beforeEach(() => {
  setDb(openDb(":memory:"));
});

afterEach(() => {
  setDb(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("страна бизнеса для проверки телефона", () => {
  it("берётся только из явной страны в адресе", () => {
    expect(phoneRegionFromAddress("вул. Сагайдачного, 1, Київ, Україна, 02000")).toEqual({ region: "UA", source: "address" });
    expect(phoneRegionFromAddress("ul. Marszałkowska 1, 00-001 Warszawa, Polska")).toEqual({ region: "PL", source: "address" });
    expect(phoneRegionFromAddress("Hauptstraße 5, 10115 Berlin, Germany")?.region).toBe("DE");
    // Город без страны — не основание угадывать страну.
    expect(phoneRegionFromAddress("вул. Сагайдачного, 1, Київ")).toBeNull();
    expect(phoneRegionFromAddress("Kyiv")).toBeNull();
    expect(phoneRegionFromAddress(null)).toBeNull();
  });

  it("исходный телефон передаётся без изменений, +380 не подставляется", () => {
    const p = leadPayload({ id: 1, name: "A", category: "c", city: "Київ", address: "вул. Сагайдачного, 1, Київ", phone: "044 123 45 67", maps_url: null, rating: null, reviews_count: null }, false);
    expect(p).toEqual({ businessId: 1, phoneRaw: "044 123 45 67", region: null, regionSource: null });
  });
});

describe("нормализация парсера не меняется", () => {
  it("normPhone для дедупликации работает как раньше", () => {
    expect(normPhone("044 123 45 67")).toBe("380441234567");
    expect(normPhone("8 800 555 35 35")).toBe("78005553535");
    expect(normPhone("+380 (44) 123-45-67")).toBe("380441234567");
  });

  it("проверка Telegram не использует нормализацию парсера", () => {
    for (const f of ["src/lib/telegram-phone.ts", "src/lib/phone-region.ts"]) {
      const src = fs.readFileSync(path.join(root, f), "utf8");
      expect(src, f).not.toMatch(/import[^;]*normPhone|from ["']\.\/classify["']|from ["']@\/lib\/classify["']/);
    }
  });
});

describe("состояния в интерфейсе", () => {
  it("каждый статус проверки имеет понятную подпись", () => {
    const expected: Record<PhoneLookupStatus, string> = {
      not_checked: "Telegram не проверен",
      queued: "Проверка в очереди",
      resolved: "Аккаунт найден",
      unresolved: "Не удалось определить",
      error: "Не удалось определить",
      invalid_phone: "Нужно уточнить номер",
      rate_limited: "Проверка отложена",
    };
    expect(PHONE_STATUS_LABEL).toEqual(expected);
    // «Не удалось определить» не превращается в «нет Telegram».
    expect(Object.values(PHONE_STATUS_LABEL).join(" ")).not.toMatch(/нет telegram|не зарегистр/i);
  });
});

describe("серверный адаптер проверки телефона", () => {
  it("HTTP только ставит задачу в очередь моста и передаёт факты карточки", async () => {
    vi.stubEnv("LEADFIND_BRIDGE_TOKEN", TOKEN);
    vi.stubEnv("LEADFIND_BRIDGE_URL", "");
    biz(7, "044 123 45 67", "вул. Сагайдачного, 1, Київ, Україна");
    const calls: [string, RequestInit][] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return new Response(JSON.stringify({ lead: { businessId: 7, status: "queued" } }), { status: 202 });
    });
    const r = await checkClientPhone(7, { force: false });
    expect(r.lead.status).toBe("queued");
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe("http://127.0.0.1:3101/v1/leads/7/check");
    expect(new Headers(calls[0][1].headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    const sent = JSON.parse(String(calls[0][1].body));
    expect(sent.lead).toMatchObject({ businessId: 7, phoneRaw: "044 123 45 67", region: "UA", regionSource: "address" });
    expect(sent.lead.facts).toMatchObject({ name: "Кофейня 7", category: "Кофейня", city: "Київ" });
  });

  it("лишние поля отклоняются", async () => {
    biz(8, "+380441234567", null);
    await expect(checkClientPhone(8, { force: true, send: true })).rejects.toThrow();
  });

  it("список: недоступный мост — без меток, а не ошибка", async () => {
    vi.stubEnv("LEADFIND_BRIDGE_TOKEN", TOKEN);
    biz(9, "+380441234567", null);
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    await expect(phoneStatuses("9")).resolves.toEqual({ items: [] });
  });

  it("список: подтверждённая привязка даёт ссылку на Telegram, неподтверждённая — нет", async () => {
    vi.stubEnv("LEADFIND_BRIDGE_TOKEN", TOKEN);
    biz(10, "+380441234567", null);
    biz(11, "+380441234567", null);
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/v1/status")) {
        return new Response(JSON.stringify({ connection: { state: "connected" }, ai: { configured: false } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          items: [
            { businessId: 10, status: "resolved", binding: { status: "confirmed", openUrl: "https://t.me/x" } },
            { businessId: 11, status: "resolved", binding: { status: "suggested", openUrl: "https://t.me/x" } },
          ],
        }),
        { status: 200 },
      );
    });
    const r = await phoneStatuses("10,11");
    expect(r.items).toEqual([
      { businessId: 10, status: "resolved", bindingStatus: "confirmed", openUrl: "https://t.me/x" },
      { businessId: 11, status: "resolved", bindingStatus: "suggested", openUrl: null },
    ]);
  });
});

describe("безопасность", () => {
  it("нет маршрутов и вызовов отправки сообщений", () => {
    const routes = walk(path.join(root, "src/app/api")).filter((f) => f.endsWith("route.ts")).map((f) => path.relative(root, f));
    expect(routes.filter((r) => /send/i.test(r))).toEqual([]);
    for (const f of ["src/lib/telegram-phone.ts", "src/components/telegram-phone-panel.tsx"]) {
      const src = fs.readFileSync(path.join(root, f), "utf8");
      expect(src, f).not.toMatch(/send_message|sendMessage|\/send\b|importContacts|import_contacts/);
    }
  });

  it("серверный адаптер не попадает в клиентский код", () => {
    for (const f of walk(path.join(root, "src")).filter((x) => /\.(ts|tsx)$/.test(x))) {
      const src = fs.readFileSync(f, "utf8");
      if (/^["']use client["']/.test(src.trimStart())) expect(src, f).not.toMatch(/telegram-phone["']/);
    }
  });
});

describe("вход в Telegram с сайта", () => {
  it("номер, код и пароль уходят только на локальный мост, лишние поля отклоняются", async () => {
    const { telegramLogin } = await import("../src/lib/telegram-bridge");
    vi.stubEnv("LEADFIND_BRIDGE_TOKEN", TOKEN);
    vi.stubEnv("LEADFIND_BRIDGE_URL", "");
    const calls: [string, RequestInit][] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return new Response(JSON.stringify({ login: { available: true, step: "code_sent", phoneMasked: "+380 ••• •• 67" }, connection: { state: "not_authorized" } }), { status: 200 });
    });
    await telegramLogin({ step: "start", phone: "+380 44 123 45 67" });
    await telegramLogin({ step: "code", code: "12345" });
    await telegramLogin({ step: "password", password: "pw-секрет" });
    await telegramLogin({ step: "cancel" });
    expect(calls.map((c) => c[0])).toEqual([
      "http://127.0.0.1:3101/v1/account/login/start",
      "http://127.0.0.1:3101/v1/account/login/code",
      "http://127.0.0.1:3101/v1/account/login/password",
      "http://127.0.0.1:3101/v1/account/login/cancel",
    ]);
    expect(calls.every((c) => !c[0].includes("12345") && !c[0].includes("pw-"))).toBe(true); // секреты не в URL
    await expect(telegramLogin({ step: "start", phone: "+380441234567", remember: true })).rejects.toThrow();
    await expect(telegramLogin({ step: "send" })).rejects.toThrow();
  });

  it("неверный код из моста — понятное сообщение", async () => {
    const { telegramLogin } = await import("../src/lib/telegram-bridge");
    vi.stubEnv("LEADFIND_BRIDGE_TOKEN", TOKEN);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { code: "code_invalid", message: "x" } }), { status: 400 }));
    await expect(telegramLogin({ step: "code", code: "00000" })).rejects.toMatchObject({ status: 400, message: "Неверный код" });
  });
});
