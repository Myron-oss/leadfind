import type { Candidate, SocialProfile } from "../types";
import type { SafeResponse } from "../safe-fetch";

// Каждый внешний источник — отдельный адаптер; правила отбора не зависят от источника.

export interface Availability {
  ok: boolean;
  label: string; // человекочитаемый статус
  reason?: string; // что не так / что требуется
}

export class SpendLimitError extends Error {
  constructor(message = "Достигнут лимит расходов запуска") {
    super(message);
    this.name = "SpendLimitError";
  }
}

export class SourceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceUnavailableError";
  }
}

/** Требуется действие пользователя в окне браузера (CAPTCHA, вход, согласие). */
export class ActionRequiredError extends Error {
  constructor(
    public kind: "captcha" | "consent" | "signin" | "blocked",
    message: string,
  ) {
    super(message);
    this.name = "ActionRequiredError";
  }
}

/** Пользователь остановил задание во время ожидания. */
export class StopRequestedError extends Error {
  constructor() {
    super("Остановлено пользователем");
    this.name = "StopRequestedError";
  }
}

export interface RunContext {
  /** Отмена текущей проверки (остановка задания или исчерпанный бюджет времени). */
  signal?: AbortSignal;
  /** Учесть оценочную стоимость запроса. Бросает SpendLimitError при превышении. */
  charge(usd: number, label: string): void;
  shouldStop(): boolean;
  /**
   * Перевести задание в ожидание действия пользователя и дождаться «Продолжить».
   * isCleared проверяет текущую страницу без новых запросов. Бросает
   * StopRequestedError, если пользователь остановил задание.
   */
  waitForUser(err: ActionRequiredError, isCleared: () => Promise<boolean>): Promise<void>;
}

/** Кандидат из списка выдачи: полный или только ссылка на карточку (браузер). */
export type CandidateRef = Pick<Candidate, "source" | "sourceId" | "name" | "category" | "city"> & Partial<Candidate>;

export interface BusinessSearchAdapter {
  id: string;
  label: string;
  availability(): Availability;
  /** Цена одного запроса по прайсу поставщика (оценка) или null, если неизвестна. */
  requestPriceUsd: number | null;
  /** skip — уже исключенные/просмотренные: не засчитываются в лимит, выдача листается дальше. */
  search(q: { city: string; category: string; limit: number; skip?: (sourceId: string) => boolean }, ctx: RunContext): Promise<CandidateRef[]>;
  /** Дочитать карточку (браузер). Если метода нет — search уже вернул полные данные. */
  details?(ref: CandidateRef, ctx: RunContext): Promise<Candidate>;
  /** Последовательная обработка (один браузер — одна вкладка). */
  sequential?: boolean;
  /** Значение source у кандидатов этого источника. */
  source: string;
}

export interface WebResult {
  url: string;
  title: string;
  snippet: string;
}

export interface WebSearchAdapter {
  id: string;
  label: string;
  availability(): Availability;
  requestPriceUsd: number | null;
  search(query: string, ctx: RunContext): Promise<WebResult[]>;
}

export interface PageFetcherAdapter {
  id: string;
  label: string;
  availability(): Availability;
  fetch(url: string, options?: { signal?: AbortSignal }): Promise<SafeResponse>;
}

export interface SocialAdapter {
  id: string;
  label: string;
  availability(): Availability;
  inspect(url: string, biz: { name: string; phone: string | null; address: string | null; city: string }, ctx: RunContext): Promise<SocialProfile>;
}

export interface AdapterSet {
  mode: "real" | "demo";
  businessSearch: BusinessSearchAdapter;
  webSearch: WebSearchAdapter;
  pageFetcher: PageFetcherAdapter;
  social: SocialAdapter;
}
