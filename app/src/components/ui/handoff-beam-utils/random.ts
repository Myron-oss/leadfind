// Детерминированный шум: одинаковый seed — одинаковая форма на сервере и клиенте.

/** Целочисленный хэш (вариант mulberry32 без состояния) → [0, 1). */
export function hash01(seed: number, n: number): number {
  let t = (Math.imul(seed | 0, 0x9e3779b1) ^ Math.imul(n | 0, 0x85ebca6b)) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** Последовательный генератор mulberry32 для стабильных параметров. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Одномерный value noise: значения в узлах решётки из хэша, между ними —
 * плавная интерполяция (smootherstep). Непрерывная функция t → [0, 1].
 */
export function valueNoise1D(seed: number): (t: number) => number {
  return (t: number) => {
    const i = Math.floor(t);
    const f = t - i;
    const u = f * f * f * (f * (f * 6 - 15) + 10);
    const a = hash01(seed, i);
    const b = hash01(seed, i + 1);
    return a + (b - a) * u;
  };
}
