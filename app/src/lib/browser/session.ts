import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { run } from "../db";
import { detectBrowser } from "../sources";
import { ActionRequiredError, StopRequestedError, type RunContext } from "../adapters/types";
import { detectObstacle, type PageProbe } from "./parse";

// Видимое окно Chrome с ОТДЕЛЬНЫМ профилем приложения (~/.leadfind/browser-profile).
// Личный профиль пользователя, его cookies и пароли не используются.
// Маскировка автоматизации, подмена отпечатков, прокси и решение CAPTCHA
// не применяются: при препятствии задание ждет действия пользователя.

// Профиль хранится вне папки проекта: служебные файлы Chrome не мешают сборке.
// Путь вычисляется при каждом запуске браузера, а не при импорте модуля:
// LEADFIND_BROWSER_PROFILE из .env.local может быть загружен позже импорта.
export function profileDir(env: Partial<Record<string, string | undefined>> = process.env): string {
  const custom = env.LEADFIND_BROWSER_PROFILE?.trim();
  return custom ? custom : path.join(os.homedir(), ".leadfind", "browser-profile");
}

const PROBE_JS = `(() => ({
  url: location.href,
  title: document.title || "",
  text: ((document.body && document.body.innerText) || "").slice(0, 3000),
  captchaFrame: !!document.querySelector('iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare"], #captcha-form, form[action*="/sorry"]')
}))()`;

function checkActive(ctx?: RunContext) {
  ctx?.signal?.throwIfAborted();
  if (ctx?.shouldStop()) throw new StopRequestedError();
}

/** Отменённый вызов не публикует поздно созданный ресурс. */
async function createResource<T>(create: () => Promise<T>, ctx: RunContext | undefined, dispose: (value: T) => Promise<unknown>): Promise<T> {
  checkActive(ctx);
  if (!ctx?.signal) return create();
  let cancelled = false;
  let abort: (() => void) | undefined;
  const created = Promise.resolve().then(create).then(async (value) => {
    if (cancelled) { await dispose(value).catch(() => {}); throw ctx.signal?.reason ?? new StopRequestedError(); }
    return value;
  });
  try {
    return await Promise.race([created, new Promise<never>((_resolve, reject) => {
      abort = () => { cancelled = true; reject(ctx.signal?.reason ?? new StopRequestedError()); };
      ctx.signal?.addEventListener("abort", abort, { once: true });
      if (ctx.signal?.aborted) abort();
    })]);
  } finally { if (abort) ctx.signal.removeEventListener("abort", abort); }
}

function setBrowserState(open: boolean, note: string | null) {
  try {
    run("UPDATE worker_state SET browser_open = ?, browser_note = ? WHERE id = 1 AND pid = ?", open ? 1 : 0, note, process.pid);
  } catch {
    /* состояние не критично */
  }
}

export class BrowserSession {
  private context: BrowserContext | null = null;
  private pages = new Map<string, Page>();
  private retiring = new WeakSet<Page>();
  private rawPages = new WeakMap<Page, Page>();
  private lastAction = 0;
  delayMs = 2000;

  get isOpen() {
    return this.context != null;
  }

  async ensure(runContext?: RunContext): Promise<BrowserContext> {
    checkActive(runContext);
    if (this.context) return this.context;
    const b = detectBrowser();
    if (!b.available || !b.path) throw new Error(`Браузер не найден: ${b.label}`);
    const browserPath = b.path;
    const dir = profileDir();
    fs.mkdirSync(dir, { recursive: true });
    const { chromium } = await import("playwright-core");
    checkActive(runContext);
    try {
      this.context = await createResource(() => chromium.launchPersistentContext(dir, {
        executablePath: browserPath,
        headless: false,
        viewport: null,
        args: ["--window-size=1280,900", "--no-first-run", "--no-default-browser-check"],
        timeout: 30_000,
      }), runContext, (context) => context.close());
    } catch (e) {
      checkActive(runContext);
      const msg = (e as Error).message;
      if (/ProcessSingleton|SingletonLock|profile.*in use|already in use/i.test(msg)) {
        throw new Error("Профиль браузера приложения уже используется другим процессом. Закройте лишнее окно LEADFIND и повторите");
      }
      throw new Error(`Не удалось открыть браузер: ${msg.split("\n")[0]}`);
    }
    this.context.on("close", () => {
      this.context = null;
      this.pages.clear();
      setBrowserState(false, "Окно браузера закрыто");
    });
    setBrowserState(true, `Открыт (${b.label})`);
    return this.context;
  }

  /** Отдельная вкладка под задачу (карты, поиск). */
  async page(name: string, runContext?: RunContext): Promise<Page> {
    checkActive(runContext);
    const ctx = await this.ensure(runContext);
    checkActive(runContext);
    let p = this.pages.get(name);
    if (!p || p.isClosed() || this.retiring.has(p)) {
      const existing = ctx.pages().find((x) => !x.isClosed() && !this.retiring.has(x) && x.url() === "about:blank" && ![...this.pages.values()].includes(x));
      p = existing ?? (await createResource(() => ctx.newPage(), runContext, (page) => page.close()));
      p.setDefaultTimeout(15_000);
      p.setDefaultNavigationTimeout(30_000);
      this.pages.set(name, p);
    }
    checkActive(runContext);
    if (!runContext) return p;
    const raw = p;
    const operations = new Set(["goto", "evaluate", "waitForSelector", "waitForTimeout", "bringToFront", "title", "content"]);
    const scoped = new Proxy(raw, { get: (target, key) => {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return operations.has(String(key))
        ? (...args: unknown[]) => this.operation(raw, runContext, () => value.apply(target, args))
        : value.bind(target);
    } });
    this.rawPages.set(scoped, raw);
    return scoped;
  }

  private retire(page: Page) {
    const raw = this.rawPages.get(page) ?? page;
    if (this.retiring.has(raw)) return;
    this.retiring.add(raw);
    for (const [key, value] of this.pages) if (value === raw) this.pages.delete(key);
    if (raw.close) void raw.close().catch(() => {});
  }

  /** Отмена охватывает чтение DOM и ожидания, а не только навигацию. */
  private async operation<T>(page: Page, ctx: RunContext, task: () => Promise<T>): Promise<T> {
    checkActive(ctx);
    let abort: (() => void) | undefined;
    try {
      const cancelled = new Promise<never>((_resolve, reject) => {
        abort = () => { this.retire(page); reject(ctx.signal?.reason ?? new StopRequestedError()); };
        ctx.signal?.addEventListener("abort", abort, { once: true });
        if (ctx.signal?.aborted) abort();
      });
      checkActive(ctx);
      const result = await Promise.race([task(), cancelled]);
      checkActive(ctx);
      return result;
    } finally { if (abort) ctx.signal?.removeEventListener("abort", abort); }
  }

  /** Умеренная частота: пауза между действиями. */
  async pace(ctx?: RunContext) {
    checkActive(ctx);
    const wait = this.lastAction + this.delayMs - Date.now();
    if (wait > 0) await new Promise<void>((resolve, reject) => {
      const finish = () => { ctx?.signal?.removeEventListener("abort", abort); resolve(); };
      const timer = setTimeout(finish, wait);
      const abort = () => { clearTimeout(timer); ctx?.signal?.removeEventListener("abort", abort); reject(ctx?.signal?.reason ?? new StopRequestedError()); };
      ctx?.signal?.addEventListener("abort", abort, { once: true });
      if (ctx?.signal?.aborted) abort();
    });
    checkActive(ctx);
    this.lastAction = Date.now();
  }

  async probe(page: Page, ctx?: RunContext): Promise<PageProbe> {
    try {
      return (await (ctx ? this.operation(page, ctx, () => page.evaluate(PROBE_JS)) : page.evaluate(PROBE_JS))) as PageProbe;
    } catch {
      checkActive(ctx);
      return { url: page.url(), title: "", text: "", captchaFrame: false };
    }
  }

  /**
   * Проверить страницу на препятствие. Если оно есть — остановить автоматические
   * действия и ждать пользователя (кнопка «Продолжить»). Возвращает true,
   * если ожидание было (действие нужно повторить).
   */
  async gate(page: Page, ctx: RunContext): Promise<boolean> {
    checkActive(ctx);
    const ob = detectObstacle(await this.probe(page, ctx));
    checkActive(ctx);
    if (!ob) return false;
    try {
      await this.operation(page, ctx, () => page.bringToFront());
    } catch {
      /* окно могли закрыть */
    }
    checkActive(ctx);
    await ctx.waitForUser(new ActionRequiredError(ob.kind, ob.message), async () => {
      checkActive(ctx);
      if (page.isClosed()) return false;
      return !detectObstacle(await this.probe(page, ctx));
    });
    checkActive(ctx);
    return true;
  }

  /**
   * Перейти по адресу с тайм-аутом, ограниченным повтором временных ошибок
   * и ожиданием пользователя при препятствии (не более 5 раз подряд).
   */
  async goto(page: Page, url: string, ctx: RunContext): Promise<void> {
    let obstacles = 0;
    let transient = 0;
    for (;;) {
      checkActive(ctx);
      await this.pace(ctx);
      checkActive(ctx);
      try {
        await this.operation(page, ctx, () => page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 }));
        checkActive(ctx);
      } catch (e) {
        checkActive(ctx);
        if (++transient <= 1 && /timeout|net::ERR_(TIMED_OUT|CONNECTION|NETWORK|INTERNET)/i.test((e as Error).message)) continue;
        throw new Error(`Страница не загрузилась: ${(e as Error).message.split("\n")[0]}`);
      }
      if (await this.gate(page, ctx)) {
        if (++obstacles > 5) throw new Error("Препятствие в браузере повторяется — задание остановлено");
        continue; // после действия пользователя повторяем переход один раз
      }
      return;
    }
  }

  async close() {
    const c = this.context;
    this.context = null;
    this.pages.clear();
    if (c) await c.close().catch(() => {});
    setBrowserState(false, null);
  }
}

let shared: BrowserSession | null = null;
export function getSession(): BrowserSession {
  if (!shared) shared = new BrowserSession();
  return shared;
}

export function markBrowserIdle() {
  setBrowserState(!!shared?.isOpen, shared?.isOpen ? "Открыт, ожидает задания" : null);
}

