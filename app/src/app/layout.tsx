import type { Metadata, Viewport } from "next";
import { Shell } from "@/components/shell";
import "./globals.css";

// Системный шрифтовой стек (Apple / Segoe UI) с кириллицей: без загрузки
// внешних шрифтов и без блокирующего прелоадера.

export const metadata: Metadata = {
  title: { default: "LEADFIND", template: "%s — LEADFIND" },
  description: "Локальный поиск бизнесов без сайта: парсер, лиды и клиенты",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: "#0b0b0d",
  colorScheme: "dark",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ru">
      <body className="min-h-dvh">
        <Shell>{children}</Shell>
      </body>
    </html>
  );
}
