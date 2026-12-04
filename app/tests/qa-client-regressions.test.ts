import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/lib/client";

afterEach(() => { vi.unstubAllGlobals(); });

describe("клиентские запросы при отмене, повреждённом ответе и HTTP-ошибке", () => {
  it("отмена устаревшего запроса сохраняет AbortError вместо ложного сообщения о потере сервера", async () => {
    const controller = new AbortController(); controller.abort();
    const aborted = new DOMException("Aborted", "AbortError");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(aborted));
    await expect(api("/api/businesses/1", { signal: controller.signal })).rejects.toBe(aborted);
  });

  it("HTTP 200 с HTML вместо JSON не принимается за загруженные данные", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>Сбой</html>", { status: 200 })));
    await expect(api("/api/businesses")).rejects.toMatchObject({ status: 200, message: "Сервер вернул некорректный ответ" });
  });

  it("ошибка сервера с телом null сохраняет HTTP-статус, а не падает TypeError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("null", { status: 503 })));
    await expect(api("/api/status")).rejects.toMatchObject({ status: 503, message: "Ошибка 503" });
  });

  it("сохраняет ключ повторного запроса при передаче Headers", async () => {
    const request = vi.fn().mockResolvedValue(new Response('{"id":1}', { status: 200 }));
    vi.stubGlobal("fetch", request);
    expect(await api("/api/runs", { method: "POST", headers: new Headers({ "idempotency-key": "test-key" }) })).toEqual({ id: 1 });
    const sent = request.mock.calls[0][1].headers as Headers;
    expect(sent.get("idempotency-key")).toBe("test-key"); expect(sent.get("content-type")).toBe("application/json");
  });

  it("обычная сетевая ошибка остаётся понятной пользователю", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(api("/api/status")).rejects.toBeInstanceOf(ApiError);
    await expect(api("/api/status")).rejects.toMatchObject({ status: 0 });
  });
});
