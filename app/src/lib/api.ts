import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { HttpError, type Filters } from "./queries";

/** Единая обработка ошибок API: понятное сообщение и действие для пользователя. */
export async function handle(fn: () => unknown | Promise<unknown>) {
  try {
    const data = await fn();
    return NextResponse.json(data ?? { ok: true }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof ZodError) {
      const first = e.issues[0];
      // Неизвестные поля не отбрасываются молча — называем их по-русски.
      const message = first?.code === "unrecognized_keys"
        ? `Неизвестное поле: ${(first.keys ?? []).join(", ")}`
        : first?.message ?? "Некорректные данные";
      return NextResponse.json({ error: message, field: first?.path.join(".") }, { status: 400 });
    }
    if (e instanceof HttpError) {
      return NextResponse.json({ error: e.message, action: e.action }, { status: e.status });
    }
    console.error("[api]", e);
    return NextResponse.json(
      { error: "Внутренняя ошибка сервера", action: "Проверьте, что база данных доступна, и обновите страницу" },
      { status: 500 },
    );
  }
}

export async function body(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new HttpError(400, "Тело запроса должно быть JSON");
  }
}

export function idParam(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, "Некорректный идентификатор");
  return n;
}

export function parseFilters(sp: URLSearchParams): Filters {
  const period = Number(sp.get("period"));
  return {
    mode: "real",
    periodDays: Number.isFinite(period) && period > 0 ? period : null,
    city: sp.get("city") || null,
    category: sp.get("category") || null,
    q: sp.get("q")?.trim().slice(0, 100) || null,
  };
}
