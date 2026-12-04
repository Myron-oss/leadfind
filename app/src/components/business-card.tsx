"use client";

import { ArrowUpRight, QrCode, Star } from "lucide-react";
import { memo } from "react";
import { fmtNum, type RunItemView } from "@/lib/client";
import { Monogram, SocialIcon } from "./ui";

// Карточка результата: только реальные поля сохранённой проверки.
// Соцсети и Maps — только найденные; QR-тег — только подтверждённое меню.

function plural(n: number, one: string, few: string, many: string) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

const EXT = { target: "_blank", rel: "noopener noreferrer nofollow" } as const;

function cardVerdict(item: RunItemView) {
  if (item.outcome === "manual") return { text: "Нужна проверка", title: "Проверка сайта не завершена — это не значит, что сайта нет" };
  if (item.websiteVerdict === "not_found") return { text: "Сайт не найден", title: "Сайт не найден после проверки источников" };
  return { text: "Нужна проверка", title: "Недостаточно данных" };
}

export const BusinessCard = memo(function BusinessCard({ item, index, onOpen }: { item: RunItemView; index: number; onOpen: (id: number) => void }) {
  const verdict = cardVerdict(item);
  const sources = item.checkedSources.map((s) => (s === "Google Maps" ? "Maps" : s));
  return (
    <article className="card-matte row-enter flex min-w-0 flex-col p-5 sm:p-6" style={{ animationDelay: `${Math.min(index, 6) * 40}ms` }} aria-labelledby={`biz-${item.id}`}>
      <div className="flex items-start gap-4">
        <Monogram name={item.name} size={58} />
        <div className="min-w-0 flex-1">
          <h3 id={`biz-${item.id}`} title={item.name} className="line-clamp-2 font-[family-name:var(--font-display)] text-[clamp(20px,1.8vw,25px)] font-bold leading-[1.15] tracking-[-0.02em] [overflow-wrap:anywhere]">
            {item.name}
          </h3>
          <div className="mt-0.5 truncate text-[15px] text-[#bcbcc3]" title={`${item.category} · ${item.city}`}>
            {item.category} · {item.city}
          </div>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="inline-flex items-center gap-1.5 text-[16px]">
          <Star size={17} className="fill-current" aria-hidden />
          <b className="tnum">{item.rating != null ? fmtNum(item.rating, 1) : "—"}</b>
          <span className="text-[#c4c4ca]">
            · {item.reviewsCount != null ? `${fmtNum(item.reviewsCount)} ${plural(item.reviewsCount, "отзыв", "отзыва", "отзывов")}` : "отзывы неизвестны"}
          </span>
        </span>
        {item.menu ? (
          <span className="tag">
            <QrCode size={15} aria-hidden /> Есть {item.menu.kind === "pdf_menu" ? "PDF-меню" : "QR-меню"}
          </span>
        ) : null}
      </div>
      <div className="mt-2.5">
        <span className="tag" title={verdict.title}>
          {verdict.text}
        </span>
      </div>

      {item.social.length || item.mapsUrl ? (
        <ul className="mt-4 flex flex-wrap gap-2.5" aria-label="Найденные ссылки">
          {item.social.map((s) => (
            <li key={s.url}>
              <a href={s.url} {...EXT} className="icon-tile" aria-label={`${s.network} — ${item.name}`}>
                <SocialIcon network={s.network} size={21} />
              </a>
            </li>
          ))}
          {item.mapsUrl ? (
            <li>
              <a href={item.mapsUrl} {...EXT} className="icon-tile" aria-label={`Google Maps — ${item.name}`}>
                <SocialIcon network="Google Maps" size={21} />
              </a>
            </li>
          ) : null}
        </ul>
      ) : (
        <p className="mt-4 text-[13.5px] text-subtle">Ссылок на соцсети и карту не найдено</p>
      )}

      <div className="mt-auto pt-4">
        <div className="divider mb-4" />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="min-w-0 text-[13.5px] text-[#b4b4bb]">Проверено: {sources.join(" · ")}</span>
          {item.businessId != null ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpen(item.businessId!)} aria-label={`Подробнее: ${item.name}`}>
              Подробнее <ArrowUpRight size={16} aria-hidden />
            </button>
          ) : null}
        </div>
      </div>
    </article>
  );
});
