"use client";

import { useEffect, useRef, type RefObject } from "react";

export interface VisibleLoopOptions {
  /** Ограничение частоты кадров; 0 — частота дисплея. */
  fpsCap?: number;
  /** Отключить цикл полностью (например, статичный кадр при reduced motion). */
  enabled?: boolean;
}

/** Длинная пауза (вкладка в фоне, троттлинг) не должна давать скачок времени. */
const MAX_DT = 0.1;

/**
 * requestAnimationFrame-цикл, который работает только пока элемент виден на экране
 * и вкладка активна. `frame` получает dt в секундах. После паузы время продолжается
 * с места остановки, без рывка. Все слушатели и кадры снимаются при размонтировании.
 */
export function useVisibleLoop<T extends Element>(
  ref: RefObject<T | null>,
  frame: (dtSeconds: number) => void,
  options: VisibleLoopOptions = {},
) {
  const frameRef = useRef(frame);
  useEffect(() => {
    frameRef.current = frame;
  });
  const fpsCap = options.fpsCap ?? 0;
  const enabled = options.enabled ?? true;

  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    let raf = 0;
    let last: number | null = null;
    let carry = 0;
    let inView = true;
    let pageVisible = document.visibilityState === "visible";
    const minStep = fpsCap > 0 ? 1 / fpsCap : 0;

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (last == null) {
        last = now;
        frameRef.current(0);
        return;
      }
      let dt = (now - last) / 1000;
      last = now;
      if (dt > MAX_DT) dt = MAX_DT;
      if (minStep) {
        carry += dt;
        if (carry < minStep) return;
        dt = carry;
        carry = 0;
      }
      frameRef.current(dt);
    };
    const start = () => {
      if (raf || !inView || !pageVisible) return;
      last = null; // продолжить без скачка после паузы
      carry = 0;
      raf = requestAnimationFrame(tick);
    };
    const stop = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    };
    const onVisibility = () => {
      pageVisible = document.visibilityState === "visible";
      if (pageVisible) start();
      else stop();
    };
    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver((entries) => {
        inView = entries.some((e) => e.isIntersecting);
        if (inView) start();
        else stop();
      });
      observer.observe(el);
    }
    document.addEventListener("visibilitychange", onVisibility);
    start();
    return () => {
      stop();
      observer?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [ref, fpsCap, enabled]);
}
