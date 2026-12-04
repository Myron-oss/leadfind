import type { Metadata, Viewport } from "next";
import { Unbounded, Golos_Text } from "next/font/google";
import { Shell } from "@/components/shell";
import "./globals.css";

const unbounded = Unbounded({
  variable: "--font-unbounded",
  subsets: ["latin", "cyrillic"],
  weight: ["500", "600", "700", "800", "900"],
  display: "swap",
});

const golos = Golos_Text({
  variable: "--font-golos",
  subsets: ["latin", "cyrillic"],
  weight: ["400", "500", "600", "700"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "LEADFIND — поиск бизнесов без сайта",
  description: "Находит локальные бизнесы без сайта и объясняет причины отбора",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: "#0b0b0a",
  colorScheme: "dark",
};

// Прелоадер показывается один раз за сессию. Скрипт выполняется до отрисовки;
// при любой ошибке (например, запрет sessionStorage) экран все равно уйдет сам.
const helloScript = `try{if(sessionStorage.getItem("lf-hello")){document.documentElement.classList.add("hello-seen")}else{sessionStorage.setItem("lf-hello","1")}}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ru" className={`${unbounded.variable} ${golos.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: helloScript }} />
      </head>
      <body className="min-h-dvh">
        <div className="hello" aria-hidden="true">
          <div className="hello-word">
            {"hello".split("").map((ch, i) => (
              <span className="hello-mask" key={i}>
                <span style={{ animationDelay: `${60 + i * 55}ms` }}>{ch}</span>
              </span>
            ))}
            <span className="hello-dot">.</span>
          </div>
          <div className="hello-meta">
            <span>Подготовка интерфейса</span>
            <div className="hello-bar" />
          </div>
        </div>
        <Shell>{children}</Shell>
      </body>
    </html>
  );
}
