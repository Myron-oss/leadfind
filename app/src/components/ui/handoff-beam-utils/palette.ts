// Палитра поверхности, на которой стоит HandoffBeam. Режим "mono" берёт text-цвет
// темы, поэтому свет всегда нейтральный — серебристый на тёмном, графитовый на светлом.

export type BjorkTone = "light" | "dark";

export interface BjorkTokens {
  /** Основной текст поверхности — им рисуется mono-луч. */
  text: string;
  /** Нейтральный акцент (фокус, активные элементы). */
  accent: string;
  surface: string;
  border: string;
}

export const BJORK_PALETTE: Readonly<Record<BjorkTone, Readonly<BjorkTokens>>> = {
  dark: { text: "#ededef", accent: "#d4d4d8", surface: "#141416", border: "#2a2a2f" },
  light: { text: "#18181b", accent: "#3f3f46", surface: "#f7f7f8", border: "#d4d4d8" },
};
