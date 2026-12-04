"use client";

import { useSyncExternalStore } from "react";
import type { BjorkTone } from "./palette";

const QUERY = "(prefers-color-scheme: dark)";

function subscribe(onChange: () => void) {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const mq = window.matchMedia(QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

function readClientTone(): BjorkTone {
  // Явная схема документа важнее системной: приложение может быть всегда тёмным.
  const scheme = document.documentElement.style.colorScheme || getComputedStyle(document.documentElement).colorScheme;
  if (scheme === "dark" || scheme === "light") return scheme;
  return window.matchMedia?.(QUERY).matches === false ? "light" : "dark";
}

/**
 * Тон поверхности. Явное значение побеждает; иначе определяется на клиенте
 * после гидрации. Сервер и первый клиентский рендер видят "dark" — без рассинхрона.
 */
export function useBjorkTone(tone?: BjorkTone): BjorkTone {
  const detected = useSyncExternalStore(subscribe, readClientTone, () => "dark" as const);
  return tone ?? detected;
}
