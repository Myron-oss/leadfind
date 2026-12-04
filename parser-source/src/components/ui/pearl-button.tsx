import Link from "next/link";
import type { ButtonHTMLAttributes, ComponentProps } from "react";
import { Sparkle, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import styles from "./pearl-button.module.css";

type PearlButtonProps = {
  label?: string;
  className?: string;
} & (
  | (Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> & { href?: never })
  | Omit<ComponentProps<typeof Link>, "children">
);

export function PearlButton({ label = "Перейти", className, ...props }: PearlButtonProps) {
  const content = (
    <span className={styles.wrap}>
      <span className={styles.label}>
        <span className={styles.icons} aria-hidden="true">
          <Sparkle size={18} className={styles.sparkle} />
          <Sparkles size={18} className={styles.sparkles} />
        </span>
        {label}
      </span>
    </span>
  );
  const classes = cn(styles.button, className);

  if (props.href !== undefined) {
    return <Link {...props} className={classes}>{content}</Link>;
  }

  return <button type="button" {...props} className={classes}>{content}</button>;
}
