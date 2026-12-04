import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import Page from "../src/app/page";
import { DOCK_ITEMS, DOCK_SETTINGS } from "../src/components/ui/dock";
import { requestCity } from "../src/components/search-panel";
import { floatingPathPose } from "../src/components/ui/floating-paths";
import { stepSpring } from "../src/components/ui/handoff-beam-utils/spring";
import { valueNoise1D } from "../src/components/ui/handoff-beam-utils/random";

const root = path.join(__dirname, "..");

async function redirectTarget(sp: Record<string, string>) {
  try {
    await Page({ searchParams: Promise.resolve(sp) });
    return null;
  } catch (e) {
    const digest = String((e as { digest?: string }).digest ?? "");
    // NEXT_REDIRECT;<type>;<url>;<status>;
    return digest.split(";")[2] ?? digest;
  }
}

describe("маршруты нового приложения", () => {
  it("старые ссылки /?run=ID ведут в /parser?run=ID", async () => {
    expect(await redirectTarget({ run: "7" })).toBe("/parser?run=7");
    expect(await redirectTarget({ run: "abc" })).toBe("/parser");
    expect(await redirectTarget({})).toBeNull();
  });

  it("на каждом маршруте активен ровно один пункт дока", () => {
    const all = [...DOCK_ITEMS, DOCK_SETTINGS];
    const expected: Record<string, string> = {
      "/": "/",
      "/parser": "/parser",
      "/analytics": "/parser",
      "/clients": "/clients",
      "/ai-manager": "/ai-manager",
      "/settings": "/settings",
    };
    for (const [pathname, href] of Object.entries(expected)) {
      const active = all.filter((i) => i.match(pathname));
      expect(active.map((i) => i.href), pathname).toEqual([href]);
    }
  });

  it("все маршруты существуют, прежних ссылок /?run и /#search не осталось", () => {
    for (const route of ["page.tsx", "parser/page.tsx", "clients/page.tsx", "ai-manager/page.tsx", "settings/page.tsx", "analytics/page.tsx"]) {
      expect(fs.existsSync(path.join(root, "src/app", route)), route).toBe(true);
    }
    const dir = path.join(root, "src/components");
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".tsx"))) {
      const src = fs.readFileSync(path.join(dir, file), "utf8");
      expect(src, file).not.toMatch(/["`]\/\?run=|href="\/#search"/);
    }
  });
});

describe("форма поиска", () => {
  it("страна не уходит отдельным полем: «Украина» без города — ограниченный маршрут", () => {
    expect(requestCity({ country: "ua", city: "  " })).toBe("Украина");
    expect(requestCity({ country: "ua", city: "Киев" })).toBe("Киев");
    expect(requestCity({ country: "other", city: "" })).toBe("");
  });
});

describe("анимационные помощники", () => {
  it("Floating Paths повторяет исходные кадры Motion", () => {
    expect(floatingPathPose(0, 20)).toEqual({ pathLength: 0.3, pathOffset: 0, opacity: 0.3 });
    expect(floatingPathPose(10, 20)).toMatchObject({ pathOffset: 1, opacity: 0.6 });
    expect(floatingPathPose(20, 20)).toEqual(floatingPathPose(0, 20));
  });
  it("пружина сходится к цели и устойчива при большом dt", () => {
    const s = { x: 0, v: 0 };
    for (let i = 0; i < 300; i++) stepSpring(s, 1, { stiffness: 64, damping: 16, mass: 1 }, 1 / 60);
    expect(s.x).toBeCloseTo(1, 3);
    const big = stepSpring({ x: 0, v: 0 }, 1, { stiffness: 64, damping: 16, mass: 1 }, 5);
    expect(Number.isFinite(big.x)).toBe(true);
    expect(Math.abs(big.x - 1)).toBeLessThan(0.01);
  });
  it("value noise непрерывен и детерминирован", () => {
    const a = valueNoise1D(11);
    const b = valueNoise1D(11);
    expect(a(3.3)).toBe(b(3.3));
    expect(Math.abs(a(2.0001) - a(2))).toBeLessThan(0.001);
    for (let t = 0; t < 10; t += 0.37) {
      expect(a(t)).toBeGreaterThanOrEqual(0);
      expect(a(t)).toBeLessThanOrEqual(1);
    }
  });
});
