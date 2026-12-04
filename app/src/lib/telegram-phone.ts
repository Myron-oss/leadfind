import { z } from "zod";
import { all, one } from "./db";
import { HttpError } from "./errors";
import { phoneRegionFromAddress } from "./phone-region";
import { bridgeRequest, getTelegramStatus } from "./telegram-bridge";
import type { LeadPhoneView, PhoneListItem } from "./telegram-view";

// Серверная часть проверки телефона лида в Telegram. Импортируется только из
// route handlers: токен моста в браузер не попадает. Здесь нет вызовов Telegram —
// мост ставит задачу в свою очередь, а проверку выполняет отдельно. Отправки нет.

type BizRow = {
  id: number;
  name: string | null;
  category: string;
  city: string;
  address: string | null;
  phone: string | null;
  maps_url: string | null;
  rating: number | null;
  reviews_count: number | null;
};

const BIZ_COLUMNS = "id, name, category, city, address, phone, maps_url, rating, reviews_count";

function business(id: number): BizRow {
  const b = one<BizRow>(`SELECT ${BIZ_COLUMNS} FROM businesses WHERE id = ?`, id);
  if (!b) throw new HttpError(404, "Клиент не найден");
  return b;
}

function clip(value: string | null | undefined, max: number): string | undefined {
  const v = value?.trim();
  return v ? v.slice(0, max) : undefined;
}

/** Телефон, страна из адреса и фактические данные карточки (без домыслов) для моста. */
export function leadPayload(b: BizRow, withFacts: boolean) {
  const region = phoneRegionFromAddress(b.address);
  return {
    businessId: b.id,
    phoneRaw: b.phone ? b.phone.slice(0, 64) : null,
    region: region?.region ?? null,
    regionSource: region?.source ?? null,
    ...(withFacts
      ? {
          facts: {
            name: clip(b.name, 300),
            category: clip(b.category, 200),
            city: clip(b.city, 200),
            address: clip(b.address, 500),
            mapsUrl: clip(b.maps_url, 1000),
            rating: b.rating ?? undefined,
            reviewsCount: b.reviews_count ?? undefined,
          },
        }
      : {}),
  };
}

/** Состояние проверки для карточки клиента. Недоступный мост — реальное состояние, не ошибка. */
export async function clientPhoneLookup(businessId: number) {
  const b = business(businessId);
  const status = await getTelegramStatus();
  if (status.bridge !== "online") return { status, lead: null as LeadPhoneView | null };
  try {
    const r = await bridgeRequest<{ items: LeadPhoneView[] }>("POST", "/v1/leads/sync", { items: [leadPayload(b, true)] });
    return { status, lead: r.items[0] ?? null };
  } catch (e) {
    if (e instanceof HttpError && e.status === 409) return { status, lead: null as LeadPhoneView | null };
    throw e;
  }
}

const checkSchema = z.object({ force: z.boolean().optional() }).strict();

/** «Проверить номер» / «Повторить проверку»: только ставит задачу в очередь моста. */
export async function checkClientPhone(businessId: number, input: unknown) {
  const { force } = checkSchema.parse(input ?? {});
  const b = business(businessId);
  return bridgeRequest<{ lead: LeadPhoneView }>("POST", `/v1/leads/${b.id}/check`, { lead: leadPayload(b, true), force: force ?? false });
}

const patchSchema = z
  .object({
    telegramEnabled: z.boolean().optional(),
    draftsEnabled: z.boolean().optional(),
    phoneOverride: z.string().trim().max(64, "Номер — не длиннее 64 символов").nullable().optional(),
  })
  .strict();

export async function patchClientPhone(businessId: number, input: unknown) {
  const data = patchSchema.parse(input);
  const b = business(businessId);
  if (data.phoneOverride != null && !/\d/.test(data.phoneOverride)) throw new HttpError(400, "Введите номер телефона цифрами", "Например: +380 44 123 45 67");
  // Перед изменением мост получает актуальный телефон карточки.
  await bridgeRequest("POST", "/v1/leads/sync", { items: [leadPayload(b, true)] });
  return bridgeRequest<{ lead: LeadPhoneView }>("PATCH", `/v1/leads/${b.id}`, data);
}

const bindingSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("confirm"), bindingId: z.number().int().positive().safe() }).strict(),
  z.object({ op: z.literal("correct"), peerId: z.number().int().positive().safe() }).strict(),
]);

/** Подтвердить найденный аккаунт или указать правильный диалог вручную. */
export async function clientBinding(businessId: number, input: unknown) {
  const data = bindingSchema.parse(input);
  const b = business(businessId);
  return bridgeRequest<{ lead: LeadPhoneView }>("POST", `/v1/leads/${b.id}/binding`, data, 20000);
}

export async function removeClientBinding(businessId: number) {
  const b = business(businessId);
  return bridgeRequest<{ lead: LeadPhoneView }>("DELETE", `/v1/leads/${b.id}/binding`);
}

export async function clientBindingHistory(businessId: number) {
  const b = business(businessId);
  return bridgeRequest<{ items: unknown[] }>("GET", `/v1/leads/${b.id}/binding/history`);
}

const idsSchema = z.array(z.number().int().positive().safe()).max(100);

/** Краткие состояния для списка клиентов. Мост недоступен или аккаунт не подключён — пустой список. */
export async function phoneStatuses(rawIds: string | null): Promise<{ items: PhoneListItem[] }> {
  const ids = idsSchema.parse(
    (rawIds ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .map(Number),
  );
  if (!ids.length) return { items: [] };
  const status = await getTelegramStatus();
  if (status.bridge !== "online") return { items: [] };
  const rows = all<BizRow>(`SELECT ${BIZ_COLUMNS} FROM businesses WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids);
  if (!rows.length) return { items: [] };
  try {
    const r = await bridgeRequest<{ items: LeadPhoneView[] }>("POST", "/v1/leads/sync", { items: rows.map((b) => leadPayload(b, false)) });
    return {
      items: r.items.map((l) => ({
        businessId: l.businessId,
        status: l.status,
        bindingStatus: l.binding?.status ?? null,
        openUrl: l.binding?.status === "confirmed" ? l.binding.openUrl : null,
      })),
    };
  } catch (e) {
    if (e instanceof HttpError && (e.status === 409 || e.status === 503)) return { items: [] };
    throw e;
  }
}
