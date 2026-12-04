import { safeFetch, withRetry, BlockedUrlError } from "../safe-fetch";
import type { PageFetcherAdapter } from "./types";

// Загрузка найденных страниц с защитой от обращения к локальной и частной сети.
export const pageFetcher: PageFetcherAdapter = {
  id: "safe_fetch",
  label: "Проверка страниц",
  availability() {
    return { ok: true, label: "Работает" };
  },
  fetch(url, options) {
    return withRetry(() => safeFetch(url, { signal: options?.signal }), {
      attempts: 2,
      delayMs: 700,
      signal: options?.signal,
      isRetryable: (e) => !(e instanceof BlockedUrlError) && /тайм-аут|timeout|ECONNRESET|EAI_AGAIN|ETIMEDOUT|socket hang up/i.test(String((e as Error).message)),
    });
  },
};
