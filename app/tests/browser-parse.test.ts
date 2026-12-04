import { describe, it, expect } from "vitest";
import {
  parseRating,
  parseCount,
  parseReviewsCount,
  cleanLabel,
  phoneFromItemId,
  unwrapGoogleUrl,
  unwrapDdgHref,
  placeKeyFromUrl,
  businessStatusFromText,
  detectObstacle,
  hasNoReviews,
} from "../src/lib/browser/parse";
import { candidateFromDetails } from "../src/lib/browser/local";
import { runInNewContext } from "node:vm";
import type { BrowserSession } from "../src/lib/browser/session";
import { DEFAULT_SETTINGS } from "../src/lib/types";

// Разбор строк в форматах, которые показывает Google Maps на разных языках.
// Это модульные тесты разбора, а не проверка живого поиска.

describe("числа и локализация", () => {
  it.each([
    ["4,6", 4.6],
    ["4.6", 4.6],
    ["3,9 звезды", 3.9],
    ["Rated 4.5 out of 5", 4.5],
    ["5", 5],
    ["", null],
    ["12", null],
  ])("рейтинг %s → %s", (t, v) => expect(parseRating(t)).toBe(v));

  it.each([
    ["1 234", 1234],
    ["1 234", 1234],
    ["1 234", 1234],
    ["1,234", 1234],
    ["1.234", 1234],
    ["(1 205)", 1205],
    ["1,2 тыс.", 1200],
    ["12 тис.", 12000],
    ["1.2K", 1200],
    ["20", 20],
  ])("число %s → %s", (t, v) => expect(parseCount(t)).toBe(v));

  it("отзывы из подписей: русский, украинский, английский", () => {
    expect(parseReviewsCount(["4,6 звезды", "1 205 отзывов"], "4,6\n(1 205)")).toBe(1205);
    expect(parseReviewsCount(["312 відгуків"], "")).toBe(312);
    expect(parseReviewsCount(["1,234 reviews"], "")).toBe(1234);
    expect(parseReviewsCount([], "4,4\n(19)")).toBe(19);
  });

  it("количество фотографий не принимается за отзывы", () => {
    expect(parseReviewsCount(["Фото (2 345)", "Photos 120"], "")).toBeNull();
    expect(parseReviewsCount(["Фото (2 345)", "87 отзывов"], "")).toBe(87);
  });

  it("нет отзывов распознается", () => {
    expect(hasNoReviews("Нет отзывов")).toBe(true);
    expect(hasNoReviews("Немає відгуків")).toBe(true);
    expect(hasNoReviews("4,5 (100)")).toBe(false);
  });
});

describe("поля карточки", () => {
  it("адрес, телефон, ссылки", () => {
    expect(cleanLabel("Адрес: вул. Хрещатик, 1, Київ")).toBe("вул. Хрещатик, 1, Київ");
    expect(phoneFromItemId("phone:tel:+380441234567")).toBe("+380441234567");
    expect(unwrapGoogleUrl("https://www.google.com/url?q=https://kava.ua/&sa=U")).toBe("https://kava.ua/");
    expect(unwrapGoogleUrl("https://kava.ua/menu")).toBe("https://kava.ua/menu");
    expect(unwrapDdgHref("//duckduckgo.com/l/?uddg=https%3A%2F%2Fkava.ua%2F&rut=x")).toBe("https://kava.ua/");
    expect(unwrapDdgHref("//duckduckgo.com/y.js?ad_domain=x")).toBeNull();
  });

  it("ключ места стабилен для одной карточки с разными параметрами", () => {
    const a = "https://www.google.com/maps/place/Kava/data=!4m7!3m6!1s0x40d4cf4ee15a4505:0x764931d2170146fe!8m2!3d50.45!4d30.52?hl=ru";
    const b = "https://www.google.com/maps/place/Kava/data=!4m7!3m6!1s0x40d4cf4ee15a4505:0x764931d2170146fe!8m2!3d50.45!4d30.52?authuser=0&rclk=1";
    expect(placeKeyFromUrl(a)).toBe(placeKeyFromUrl(b));
    expect(placeKeyFromUrl(a)).toBe("ftid:0x40d4cf4ee15a4505:0x764931d2170146fe");
  });

  it("закрытость определяется справочно", () => {
    expect(businessStatusFromText("Закрыто навсегда")).toBe("CLOSED_PERMANENTLY");
    expect(businessStatusFromText("Тимчасово закрито")).toBe("CLOSED_TEMPORARILY");
    expect(businessStatusFromText("Открыто ⋅ Закроется в 22:00")).toBeNull();
  });

  it("нечитаемый рейтинг и отзывы остаются null, а не 0", () => {
    const ref = { source: "google_maps_browser", sourceId: "x", name: "Кава", category: "кофейни", city: "Київ" };
    const c = candidateFromDetails(
      { name: "Кава", blockText: "", blockLabels: [], headText: "Кав'ярня", address: "", phoneId: "", phoneLabel: "", website: "", category: "", url: "https://www.google.com/maps/place/x" },
      ref,
    );
    expect(c.rating).toBeNull();
    expect(c.reviewsCount).toBeNull();
    const n = candidateFromDetails(
      { name: "Кава", blockText: "Нет отзывов", blockLabels: [], headText: "", address: "", phoneId: "", phoneLabel: "", website: "", category: "", url: "https://www.google.com/maps/place/x" },
      ref,
    );
    expect(n.reviewsCount).toBe(0);
    expect(n.rating).toBeNull();
  });
});

describe("препятствия в браузере", () => {
  const p = (url: string, text = "", captchaFrame = false, title = "") => ({ url, title, text, captchaFrame });
  it.each([
    [p("https://www.google.com/sorry/index?continue=x"), "captcha"],
    [p("https://consent.google.com/m?continue=x"), "consent"],
    [p("https://accounts.google.com/v3/signin"), "signin"],
    [p("https://www.google.com/maps/search/x", "Our systems have detected unusual traffic"), "captcha"],
    [p("https://html.duckduckgo.com/html/?q=x", "Unfortunately, bots use DuckDuckGo too."), "captcha"],
    [p("https://www.google.com/maps/search/x", "", true), "captcha"],
  ])("%o → %s", (probe, kind) => {
    expect(detectObstacle(probe)?.kind).toBe(kind);
  });

  it("обычные страницы не считаются препятствием", () => {
    expect(detectObstacle(p("https://www.google.com/maps/search/кав'ярні+Київ", "Результаты"))).toBeNull();
    expect(detectObstacle(p("https://html.duckduckgo.com/html/?q=x", "Kava — official site"))).toBeNull();
  });
});

describe("соцсети из карточки", () => {
  it("скрипт профиля исполняется и извлекает сайт из описания", async () => {
    const { createLocalAdapters } = await import("../src/lib/browser/local");
    const session = {
      delayMs: 0,
      page: async () => ({
        evaluate: async (script: string) => runInNewContext(script, {
          location: { href: "https://www.instagram.com/kava/", hostname: "www.instagram.com" },
          document: {
            title: "Кава",
            querySelector: (selector: string) => selector === "header" ? { innerText: "Кава · kava.example.com", querySelectorAll: () => [] } : null,
            querySelectorAll: () => [],
            body: { innerText: "Кава · kava.example.com" },
          },
        }),
      }),
      goto: async () => {},
    } as unknown as BrowserSession;
    const result = await createLocalAdapters(session, DEFAULT_SETTINGS).social.inspect(
      "https://www.instagram.com/kava/", { name: "Кава", city: "Київ", phone: null, address: null },
      { shouldStop: () => false, charge: () => {}, waitForUser: async () => {} },
    );
    expect(result.accessible).toBe(true);
    expect(result.links.map((url) => new URL(url).hostname)).toContain("kava.example.com");
  });

  it("ссылки соцсетей и сайт извлекаются из карточки Google Maps", () => {
    const ref = { source: "google_maps_browser", sourceId: "x", name: "Кава", category: "кофейни", city: "Київ" };
    const c = candidateFromDetails(
      {
        name: "Кава",
        blockText: "4,7\n(120)",
        blockLabels: ["120 відгуків"],
        headText: "",
        address: "Адреса: вул. Хрещатик, 1",
        phoneId: "phone:tel:+380441112233",
        phoneLabel: "",
        website: "https://www.instagram.com/kava_kyiv/",
        category: "",
        links: ["https://www.google.com/url?q=https://www.facebook.com/kavakyiv&sa=U", "https://support.google.com/maps", "/maps/contrib/123"],
        url: "https://www.google.com/maps/place/x",
      },
      ref,
    );
    expect(c.socialLinks).toEqual(["https://instagram.com/kava_kyiv", "https://facebook.com/kavakyiv"]);
    expect(c.reviewsCount).toBe(120);
    expect(c.rating).toBe(4.7);
  });

  it("ссылки из описания профиля: переадресации и домены в тексте", async () => {
    const { profileLinks, unwrapSocialRedirect } = await import("../src/lib/browser/local");
    expect(unwrapSocialRedirect("https://l.instagram.com/?u=https%3A%2F%2Fkava.ua%2F&e=x")).toBe("https://kava.ua/");
    expect(unwrapSocialRedirect("https://l.facebook.com/l.php?u=https%3A%2F%2Flinktr.ee%2Fkava")).toBe("https://linktr.ee/kava");
    const links = profileLinks({
      url: "https://www.instagram.com/kava_kyiv/",
      headerText: "Кав'ярня 🤎 Замовлення: kava-kyiv.com.ua · тел. 044 111 22 33 · instagram.com/other",
      links: ["https://www.instagram.com/explore/", "https://l.instagram.com/?u=https%3A%2F%2Ftaplink.cc%2Fkava", "https://help.instagram.com/"],
    });
    expect(links).toContain("https://taplink.cc/kava");
    expect(links).toContain("https://kava-kyiv.com.ua");
    expect(links.some((l) => l.includes("instagram"))).toBe(false);
  });

  it("страницы входа соцсетей распознаются как препятствие", () => {
    const p = (url: string) => ({ url, title: "", text: "", captchaFrame: false });
    expect(detectObstacle(p("https://www.instagram.com/accounts/login/?next=/kava/"))?.kind).toBe("signin");
    expect(detectObstacle(p("https://www.facebook.com/login/?next=x"))?.kind).toBe("signin");
    expect(detectObstacle(p("https://www.instagram.com/kava_kyiv/"))).toBeNull();
  });
});
