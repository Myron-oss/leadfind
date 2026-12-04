import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type { LookupFunction } from "node:net";

// Безопасная загрузка внешних страниц.
// — только http/https и стандартные порты;
// — блокировка локальных, приватных и служебных адресов (IPv4 и IPv6);
// — проверка выполняется в момент соединения (через lookup), поэтому
//   DNS-rebinding не позволяет «подменить» адрес после проверки;
// — каждое перенаправление проверяется заново, их число ограничено;
// — тайм-аут и ограничение размера ответа.
// Содержимое страниц — недоверенные данные: мы извлекаем только признаки,
// ничего не исполняем и не следуем «инструкциям» из текста.

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedUrlError";
  }
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, oct) => (acc << 8) + Number(oct), 0) >>> 0;
}

const V4_BLOCKS: [string, number][] = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, метаданные облаков
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

function isBlockedV4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return V4_BLOCKS.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  });
}

function expandV6(ip: string): number[] | null {
  // Возвращает 8 групп по 16 бит.
  let addr = ip.toLowerCase();
  const zone = addr.indexOf("%");
  if (zone >= 0) addr = addr.slice(0, zone);
  // IPv4-хвост (::ffff:1.2.3.4)
  const v4tail = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4tail) {
    const n = ipv4ToInt(v4tail[1]);
    addr = addr.replace(v4tail[1], `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`);
  }
  const parts = addr.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(fill).fill("0"), ...tail].map((g) => parseInt(g || "0", 16));
  return groups.length === 8 && groups.every((g) => Number.isFinite(g)) ? groups : null;
}

function isBlockedV6(ip: string): boolean {
  const g = expandV6(ip);
  if (!g) return true;
  const allZeroPrefix = g.slice(0, 5).every((x) => x === 0);
  // ::ffff:a.b.c.d и ::a.b.c.d — проверяем как IPv4
  if (allZeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
    if (g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true; // :: и ::1
    const v4 = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
    return isBlockedV4(v4);
  }
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    // NAT64 — проверяем встроенный IPv4
    const v4 = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
    return isBlockedV4(v4);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // site-local (устар.)
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // документация
  if (g[0] === 0x2002) {
    // 6to4 — встроенный IPv4
    const v4 = `${g[1] >> 8}.${g[1] & 255}.${g[2] >> 8}.${g[2] & 255}`;
    return isBlockedV4(v4);
  }
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const fam = net.isIP(ip);
  if (fam === 4) return isBlockedV4(ip);
  if (fam === 6) return isBlockedV6(ip);
  return true;
}

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".intranet", ".arpa"];

/** Синтаксическая проверка URL до любых сетевых действий. */
export function assertUrlAllowed(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new BlockedUrlError("Некорректный адрес");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new BlockedUrlError(`Протокол ${u.protocol} запрещен`);
  }
  if (u.username || u.password) throw new BlockedUrlError("Адреса с учетными данными запрещены");
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  if (port !== 80 && port !== 443) throw new BlockedUrlError(`Порт ${port} запрещен`);
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new BlockedUrlError("Пустой хост");
  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new BlockedUrlError(`Хост ${host} относится к локальной сети`);
  }
  if (!host.includes(".") && net.isIP(host) === 0) {
    throw new BlockedUrlError(`Хост без домена (${host}) запрещен`);
  }
  if (net.isIP(host) && isBlockedIp(host)) {
    throw new BlockedUrlError(`Адрес ${host} относится к локальной или служебной сети`);
  }
  return u;
}

/** lookup, который отказывает в соединении с приватными адресами. */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return (callback as (e: Error | null, a: string, f: number) => void)(err, "", 0);
    const list = addresses as dns.LookupAddress[];
    const bad = list.find((a) => isBlockedIp(a.address));
    if (bad || list.length === 0) {
      return (callback as (e: Error | null, a: string, f: number) => void)(
        new BlockedUrlError(`Хост ${hostname} указывает на локальный или служебный адрес`),
        "",
        0,
      );
    }
    if ((options as dns.LookupOptions).all) {
      return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    }
    callback(null, list[0].address, list[0].family);
  });
};

export interface SafeResponse {
  url: string; // исходный
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
  redirects: string[];
  truncated: boolean;
}

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  userAgent?: string;
  signal?: AbortSignal;
}

type ResolvedFetchOptions = Required<Omit<SafeFetchOptions, "signal">> & Pick<SafeFetchOptions, "signal">;

function requestOnce(u: URL, opts: ResolvedFetchOptions): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    opts.signal?.throwIfAborted();
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(
      u,
      {
        method: "GET",
        lookup: guardedLookup,
        timeout: opts.timeoutMs,
        signal: opts.signal,
        headers: {
          "user-agent": opts.userAgent,
          accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
          "accept-encoding": "identity",
          "accept-language": "ru,en;q=0.8",
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        let finished = false;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > opts.maxBytes) {
            truncated = true;
            chunks.push(c.subarray(0, Math.max(0, c.length - (size - opts.maxBytes))));
            res.destroy();
            return;
          }
          chunks.push(c);
        });
        const finish = () => {
          if (finished) return;
          finished = true;
          if (!res.complete && !truncated) return reject(new Error("Ответ сервера оборвался до завершения загрузки"));
          const encoding = String(res.headers["content-encoding"] ?? "identity").toLowerCase();
          const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(String(res.headers["content-type"] ?? ""))?.[1] ?? "utf-8";
          try {
            let body = Buffer.concat(chunks);
            const cap = { maxOutputLength: opts.maxBytes };
            if (encoding === "gzip") body = gunzipSync(body, cap);
            else if (encoding === "deflate") body = inflateSync(body, cap);
            else if (encoding === "br") body = brotliDecompressSync(body, cap);
            else if (encoding !== "identity") throw new Error(`Неподдерживаемое сжатие ответа: ${encoding}`);
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: new TextDecoder(charset).decode(body), truncated });
          } catch (e) {
            reject(new Error(`Содержимое ответа не удалось декодировать (${encoding}, ${charset}): ${(e as Error).message}`));
          }
        };
        res.on("end", finish);
        res.on("close", finish);
        res.on("error", (e) => (truncated ? finish() : reject(e)));
      },
    );
    const hardTimer = setTimeout(() => req.destroy(new Error("Тайм-аут запроса")), opts.timeoutMs + 500);
    req.on("timeout", () => req.destroy(new Error("Тайм-аут запроса")));
    req.on("error", (e) => {
      clearTimeout(hardTimer);
      reject(e);
    });
    req.on("close", () => clearTimeout(hardTimer));
    req.end();
  });
}

export async function safeFetch(raw: string, options: SafeFetchOptions = {}): Promise<SafeResponse> {
  const opts: ResolvedFetchOptions = {
    timeoutMs: options.timeoutMs ?? 8000,
    maxBytes: options.maxBytes ?? 1_500_000,
    maxRedirects: options.maxRedirects ?? 5,
    userAgent: options.userAgent ?? "LEADFIND-MVP/0.1 (website presence check)",
    signal: options.signal,
  };
  let current = assertUrlAllowed(raw);
  const redirects: string[] = [];
  for (let hop = 0; hop <= opts.maxRedirects; hop++) {
    opts.signal?.throwIfAborted();
    const res = await requestOnce(current, opts);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (hop === opts.maxRedirects) throw new Error("Слишком много перенаправлений");
      const next = new URL(res.headers.location, current);
      current = assertUrlAllowed(next.toString()); // каждое перенаправление проверяется
      redirects.push(current.toString());
      continue;
    }
    return {
      url: raw,
      finalUrl: current.toString(),
      status: res.status,
      contentType: String(res.headers["content-type"] ?? ""),
      body: res.body,
      redirects,
      truncated: res.truncated,
    };
  }
  throw new Error("Слишком много перенаправлений");
}

/** Повтор при временных сбоях: ограниченное число попыток с паузой. */
export async function withRetry<T>(fn: () => Promise<T>, { attempts = 2, delayMs = 600, isRetryable = defaultRetryable, signal }: { attempts?: number; delayMs?: number; isRetryable?: (error: unknown) => boolean; signal?: AbortSignal } = {}): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    signal?.throwIfAborted();
    try {
      return await fn();
    } catch (e) {
      signal?.throwIfAborted();
      lastErr = e;
      if (!isRetryable(e) || i === attempts - 1) break;
      await new Promise<void>((resolve, reject) => {
        const done = () => { signal?.removeEventListener("abort", abort); resolve(); };
        const timer = setTimeout(done, delayMs * (i + 1));
        const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(signal?.reason ?? new Error("Проверка отменена")); };
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
    }
  }
  throw lastErr;
}

function defaultRetryable(e: unknown): boolean {
  if (e instanceof BlockedUrlError) return false;
  const msg = e instanceof Error ? e.message : String(e);
  return /тайм-аут|timeout|ECONNRESET|EAI_AGAIN|ETIMEDOUT|socket hang up|503|502|429/i.test(msg);
}
