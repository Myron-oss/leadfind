import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Локальная безопасность API:
// 1) принимаем только запросы на loopback-хост (защита от DNS-rebinding);
// 2) изменяющие запросы (POST/PUT/PATCH/DELETE) — только со страницы самого
//    приложения: Origin должен совпадать с хостом. Посторонние сайты в браузере
//    не смогут запустить браузерное задание или изменить данные.

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function deny(message: string) {
  return NextResponse.json({ error: message, action: "Откройте LEADFIND по адресу http://127.0.0.1:3000 или http://localhost:3000" }, { status: 403 });
}

export function proxy(request: NextRequest) {
  const host = request.headers.get("host") ?? "";
  if (!LOOPBACK.test(host)) return deny("Доступ разрешен только с этого компьютера (localhost)");

  if (MUTATING.has(request.method)) {
    const origin = request.headers.get("origin");
    if (!origin) return deny("Запрос без Origin отклонен");
    let originHost = "";
    try {
      originHost = new URL(origin).host;
    } catch {
      return deny("Некорректный Origin");
    }
    if (originHost.toLowerCase() !== host.toLowerCase()) return deny("Запрос с постороннего сайта отклонен");
    const site = request.headers.get("sec-fetch-site");
    if (site && site !== "same-origin") return deny("Запрос с постороннего сайта отклонен");
  }
  return NextResponse.next();
}

export const config = {
  matcher: "/api/:path*",
};
