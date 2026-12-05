"use client";

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

// Модальное окно поверх страницы: одна тёмная полупрозрачная поверхность, фон размыт
// отдельным слоем. Фокус заперт внутри и возвращается на инициатор; Escape и кнопка
// закрытия работают всегда; фон получает inert и не прокручивается.

const subscribeNoop = () => () => {};

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),summary,[tabindex]:not([tabindex="-1"])';

export function focusablesIn(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.hidden && el.getClientRects().length > 0);
}

/** Фокус-ловушка, inert для приложения, блокировка прокрутки и возврат фокуса. */
export function useModalBehavior(open: boolean, panelRef: RefObject<HTMLElement | null>, onRequestClose: () => void, initialFocus?: RefObject<HTMLElement | null>) {
  const closeRef = useRef(onRequestClose);
  useEffect(() => {
    closeRef.current = onRequestClose;
  });
  useEffect(() => {
    if (!open) return;
    const restore = document.activeElement as HTMLElement | null;
    // Список под окном может перерисоваться (обновление после изменения) — тогда
    // фокус возвращается на кнопку с той же подписью, а не на <body>.
    const restoreLabel = restore?.getAttribute("aria-label") ?? null;
    const appRoot = document.querySelector<HTMLElement>(".app-root");
    const wasInert = appRoot?.inert ?? false;
    if (appRoot) appRoot.inert = true;
    const scope = () => {
      const panel = panelRef.current;
      const nested = panel?.querySelector<HTMLElement>('[role="alertdialog"]');
      return nested && focusablesIn(nested).length ? nested : panel;
    };
    const focusInside = () => {
      const container = scope();
      if (!container) return;
      (initialFocus?.current ?? focusablesIn(container)[0] ?? container).focus({ preventScroll: true });
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Escape внутри вложенного подтверждения закрывает только его (обрабатывается там).
        if ((e.target as HTMLElement | null)?.closest?.('[role="alertdialog"]')) return;
        e.preventDefault();
        closeRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const container = scope();
      if (!container) return;
      const items = focusablesIn(container);
      const first = items[0];
      const last = items[items.length - 1];
      if (!first) {
        e.preventDefault();
        return;
      }
      if (!container.contains(document.activeElement) || (e.shiftKey && document.activeElement === first)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    const onFocus = (e: FocusEvent) => {
      const container = scope();
      if (container && e.target instanceof Node && !container.contains(e.target)) focusInside();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus, true);
    const prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    const t = window.setTimeout(focusInside, 20);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus, true);
      if (appRoot) appRoot.inert = wasInert;
      document.documentElement.style.overflow = prevOverflow;
      const target = restore?.isConnected
        ? restore
        : restoreLabel
          ? [...document.querySelectorAll<HTMLElement>("[aria-label]")].find((el) => el.getAttribute("aria-label") === restoreLabel) ?? null
          : null;
      // После выхода анимации (элемент уже снова доступен, inert снят).
      window.setTimeout(() => target?.isConnected && target.focus({ preventScroll: true }), 0);
    };
  }, [open, panelRef, initialFocus]);
}

const EASE_OUT = [0.23, 1, 0.32, 1] as const;

export function Dialog({
  open,
  onRequestClose,
  label,
  labelledBy,
  children,
  className,
  initialFocus,
  scroll = "outside",
}: {
  open: boolean;
  onRequestClose: () => void;
  label?: string;
  labelledBy?: string;
  children: ReactNode;
  className?: string;
  initialFocus?: RefObject<HTMLElement | null>;
  /** Внутренняя прокрутка: панель ограничена экраном, скролл задаётся её содержимому. */
  scroll?: "outside" | "inside";
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const mounted = useSyncExternalStore(subscribeNoop, () => true, () => false);
  useModalBehavior(open, panelRef, onRequestClose, initialFocus);
  if (!mounted) return null;
  return createPortal(
    <AnimatePresence>
      {open ? (
        <div className={cn("fixed inset-0 z-50 flex justify-center overscroll-contain px-3 py-[max(16px,env(safe-area-inset-top))] sm:px-6 sm:py-8", scroll === "inside" ? "overflow-hidden" : "overflow-y-auto")} key="dialog">
          <motion.div
            className="fixed inset-0 bg-black/55 [backdrop-filter:blur(6px)] [-webkit-backdrop-filter:blur(6px)]"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: { duration: 0.16 } }}
            transition={{ duration: 0.2, ease: EASE_OUT }}
            onClick={onRequestClose}
            aria-hidden="true"
          />
          <motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-label={labelledBy ? undefined : label}
            aria-labelledby={labelledBy}
            tabIndex={-1}
            className={cn("glass relative my-auto h-fit w-full max-w-[1040px] outline-none", scroll === "inside" && "flex max-h-full min-h-0 flex-col overflow-hidden", className)}
            initial={reduce ? { opacity: 0 } : { opacity: 0, transform: "translateY(10px) scale(0.975)" }}
            animate={reduce ? { opacity: 1 } : { opacity: 1, transform: "translateY(0px) scale(1)" }}
            exit={reduce ? { opacity: 0, transition: { duration: 0.12 } } : { opacity: 0, transform: "translateY(6px) scale(0.985)", transition: { duration: 0.16, ease: EASE_OUT } }}
            transition={{ duration: 0.24, ease: EASE_OUT }}
          >
            {children}
          </motion.div>
        </div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}
