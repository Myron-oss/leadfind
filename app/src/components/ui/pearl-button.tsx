import Link from "next/link";
import type { ButtonHTMLAttributes, ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";
import styles from "./pearl-button.module.css";

// Сдержанная тёмная Pearl-капсула для переходов. Ссылка остаётся ссылкой (Next Link),
// действие — кнопкой type="button". Стили один раз в CSS-модуле.

type Common = { children: ReactNode; icon?: ReactNode; size?: "md" | "sm"; className?: string };
type AsButton = Common & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "className"> & { href?: never };
type AsLink = Common & Omit<ComponentProps<typeof Link>, "children" | "className">;

export function PearlButton(props: AsButton | AsLink) {
  const { children, icon, size = "md", className, ...rest } = props;
  const content = (
    <span className={styles.wrap}>
      <span className={styles.label}>
        {children}
        {icon ? <span className={styles.icon} aria-hidden="true">{icon}</span> : null}
      </span>
    </span>
  );
  const classes = cn(styles.button, size === "sm" && styles.sm, className);
  if ("href" in rest && rest.href !== undefined) {
    return <Link {...(rest as Omit<AsLink, keyof Common>)} className={classes}>{content}</Link>;
  }
  return <button type="button" {...(rest as Omit<AsButton, keyof Common>)} className={classes}>{content}</button>;
}
