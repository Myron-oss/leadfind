import type { Candidate, PremisesAssessment, SocialProfile } from "../../src/lib/types";
import type { SafeResponse } from "../../src/lib/safe-fetch";
import { assertUrlAllowed } from "../../src/lib/safe-fetch";
import { normName, normPhone, socialNetworkOf, hostOf } from "../../src/lib/classify";
import type { AdapterSet, WebResult } from "../../src/lib/adapters/types";

// ТЕСТОВЫЕ ДАННЫЕ (только для автотестов, в приложение не входят).
// Все компании, адреса, страницы и профили вымышлены. Телефоны используют
// несуществующий код оператора (00), сайты — зарезервированную зону .example.
// Демо-адаптеры никогда не обращаются в сеть: страницы отдаются из памяти,
// но к ним применяются те же правила отбора, что и к реальным данным.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let delayScale = 1;
/** Для тестов: убрать искусственные задержки. */
export function setDemoDelayScale(n: number) {
  delayScale = n;
}
const jitter = (min: number, max: number) => sleep((min + Math.random() * (max - min)) * delayScale);

interface DemoSocial {
  url: string;
  accessible: boolean;
  bioPhone: boolean; // телефон в описании — признак принадлежности
  bioCity: boolean;
  posts: number | null;
  lastPostDays: number | null;
  links: string[];
}

interface DemoBiz {
  key: string;
  name: string;
  categories: string[];
  street: string;
  rating: number | null;
  reviews: number | null;
  status?: Candidate["businessStatus"];
  mapsLink?: string;
  web?: (city: string) => WebResult[];
  webError?: boolean;
  socials?: DemoSocial[];
  premises?: PremisesAssessment["result"];
  premisesSignals?: string[];
  scenario: string; // что демонстрирует запись — видно в карточке
}

const phoneOf = (n: number) => `+380 (00) 000-01-${String(n).padStart(2, "0")}`;

const DEMO: DemoBiz[] = [
  // ── Кофейни ──
  {
    key: "zerno", name: "Зерно и Пар", categories: ["кофейни"], street: "ул. Демонстрационная, 12", rating: 4.7, reviews: 214,
    socials: [{ url: "https://instagram.com/zerno_i_par_demo", accessible: true, bioPhone: true, bioCity: true, posts: 14, lastPostDays: 4, links: [] }],
    premises: "positive", premisesSignals: ["Аккуратный интерьер на фото профиля", "Есть фото фасада и вывески"],
    scenario: "Сайт не найден после проверки; соцсеть сохранена справочно — проходит",
  },
  {
    key: "utro", name: "Кофейня Утро", categories: ["кофейни"], street: "пр. Тестовый, 3", rating: 3.6, reviews: 88,
    scenario: "Рейтинг ниже порога — исключение",
  },
  {
    key: "porog", name: "Кофейня Порог", categories: ["кофейни"], street: "ул. Пробная, 33", rating: 3.8, reviews: 50,
    scenario: "Рейтинг 3,8 при пороге 3,9 — исключение",
  },
  {
    key: "devyat", name: "Кофейня Девятнадцать", categories: ["кофейни"], street: "ул. Образцовая, 19", rating: 4.6, reviews: 19,
    scenario: "19 отзывов при минимуме 20 — исключение",
  },
  {
    key: "rovno", name: "Кофейня Ровно", categories: ["кофейни"], street: "пр. Тестовый, 20", rating: 3.9, reviews: 20,
    scenario: "Ровно 3,9 и 20 отзывов — пороги пройдены, сайт не найден — отбор",
  },
  {
    key: "medlenny", name: "Медленный Кофе", categories: ["кофейни"], street: "ул. Образцовая, 7", rating: 4.8, reviews: 301,
    mapsLink: "https://medlennyj-kofe.example/",
    scenario: "Собственный сайт в карточке Google Maps — исключение",
  },
  {
    key: "chashka", name: "Чашка Тест", categories: ["кофейни"], street: "ул. Примерная, 15", rating: 4.5, reviews: 64,
    mapsLink: "https://taplink.cc/chashka_test_demo",
    scenario: "Taplink в карточке — исключение",
  },
  {
    key: "barista", name: "Бариста Демо", categories: ["кофейни"], street: "ул. Пробная, 22", rating: 4.6, reviews: 132,
    mapsLink: "https://barista-demo.choiceqr.com/",
    socials: [{ url: "https://instagram.com/barista_demo_club", accessible: true, bioPhone: true, bioCity: true, posts: 9, lastPostDays: 11, links: ["https://barista-demo.choiceqr.com/"] }],
    scenario: "Только электронное меню — проверка продолжается, проходит",
  },
  {
    key: "tochka1", name: "Кофе-Точка", categories: ["кофейни"], street: "ул. Демонстрационная, 1", rating: 4.4, reviews: 77,
    scenario: "Сеть из трех точек — сети больше не исключаются, филиалы не склеиваются",
  },
  {
    key: "tochka2", name: "Кофе-Точка", categories: ["кофейни"], street: "ул. Образцовая, 40", rating: 4.2, reviews: 51,
    scenario: "Сеть из трех точек — сети больше не исключаются, филиалы не склеиваются",
  },
  {
    key: "tochka3", name: "Кофе-Точка", categories: ["кофейни"], street: "пр. Тестовый, 18", rating: 4.3, reviews: 45,
    scenario: "Сеть из трех точек — сети больше не исключаются, филиалы не склеиваются",
  },
  {
    key: "lampa", name: "Ламповая Кофейня", categories: ["кофейни"], street: "ул. Пробная, 2", rating: 4.9, reviews: 120, status: "CLOSED_PERMANENTLY",
    scenario: "Закрыт навсегда — показывается справочно, на отбор не влияет",
  },
  {
    key: "penka", name: "Пенка", categories: ["кофейни"], street: "ул. Примерная, 31", rating: 4.6, reviews: 98,
    web: () => [{ url: "https://penka-coffee.example/", title: "Пенка — кофейня", snippet: "Свежая обжарка, завтраки весь день" }],
    scenario: "Сайт найден дополнительным поиском (совпал телефон) — исключение",
  },
  {
    key: "severnaya", name: "Кофейня Северная", categories: ["кофейни"], street: "ул. Демонстрационная, 50", rating: 4.5, reviews: 59,
    web: () => [{ url: "https://severnaya-kofe.example/", title: "Кофейня Северная", snippet: "Кофейня в г. Образцовск" }],
    scenario: "Похожий сайт с неподтвержденной принадлежностью — ручная проверка",
  },
  {
    key: "arabika", name: "Арабика Демо", categories: ["кофейни"], street: "ул. Образцовая, 9", rating: 4.4, reviews: 140,
    web: (city) => [{ url: "https://gorod-novosti.example/2026/kofejni", title: `Пять кофеен ${city}, где хорошо работать`, snippet: "В подборке — Арабика Демо и другие" }],
    socials: [{ url: "https://facebook.com/arabika.demo", accessible: true, bioPhone: true, bioCity: true, posts: 22, lastPostDays: 2, links: [] }],
    scenario: "Упоминание в статье СМИ не считается сайтом — проходит",
  },
  {
    key: "tihiy", name: "Тихий Угол", categories: ["кофейни"], street: "пр. Тестовый, 77", rating: 4.7, reviews: 83,
    mapsLink: "https://tihiy-ugol.example/",
    scenario: "Сайт указан в карточке — исключение независимо от тайм-аута",
  },
  {
    key: "ssoboy", name: "Кофе с Собой Демо", categories: ["кофейни"], street: "ул. Пробная, 40", rating: 4.9, reviews: 3,
    scenario: "Мало отзывов — исключение",
  },
  {
    key: "menusite", name: "Кофейня Веранда", categories: ["кофейни"], street: "ул. Примерная, 5", rating: 4.6, reviews: 175,
    mapsLink: "https://veranda-demo.choiceqr.com/",
    scenario: "На сервисе меню — полноценная страница бизнеса — исключение",
  },
  {
    key: "katalog", name: "Кофейня Лиственница", categories: ["кофейни"], street: "ул. Пробная, 61", rating: 4.5, reviews: 41,
    mapsLink: "https://gorod-zavedeniya.example/kafe/kofeynya-listvennica",
    scenario: "Неизвестный домен явно указан в поле сайта — исключение по правилу ссылки из карточки",
  },
  {
    key: "pdf", name: "Кофейня Абзац", categories: ["кофейни"], street: "ул. Образцовая, 61", rating: 4.5, reviews: 47,
    mapsLink: "https://files.example/abzac-menu.pdf",
    scenario: "Только PDF-меню — проходит",
  },
  // ── Салоны красоты ──
  {
    key: "lavanda", name: "Салон Лаванда", categories: ["салоны красоты"], street: "ул. Демонстрационная, 8", rating: 4.8, reviews: 260,
    mapsLink: "https://lavanda-demo.wixsite.com/salon",
    scenario: "Сайт на Wix — исключение",
  },
  {
    key: "barhat", name: "Студия Бархат", categories: ["салоны красоты"], street: "ул. Образцовая, 14", rating: 4.6, reviews: 92,
    socials: [{ url: "https://instagram.com/barhat_demo", accessible: false, bioPhone: false, bioCity: false, posts: null, lastPostDays: null, links: [] }],
    scenario: "Есть только Instagram — соцсети не проверяются, отбор по трем критериям",
  },
  {
    key: "iris", name: "Салон Ирис", categories: ["салоны красоты"], street: "пр. Тестовый, 25", rating: 4.5, reviews: 71,
    socials: [{ url: "https://instagram.com/iris_salon_demo", accessible: true, bioPhone: true, bioCity: true, posts: 30, lastPostDays: 3, links: ["https://linktr.ee/iris_salon_demo"] }],
    scenario: "Linktree указан только в профиле соцсети — профиль не открывается (соцсети временно недоступны)",
  },
  {
    key: "nogotok", name: "Ноготок Демо", categories: ["салоны красоты"], street: "ул. Пробная, 9", rating: null, reviews: null,
    scenario: "Рейтинг и отзывы не прочитаны — ручная проверка, а не «рейтинг 0»",
  },
  {
    key: "aura", name: "Салон Аура", categories: ["салоны красоты"], street: "ул. Примерная, 44", rating: 4.4, reviews: 55,
    web: () => [{ url: "https://prom.ua/c0000000-salon-aura-demo.html", title: "Салон Аура — магазин на Prom.ua", snippet: "Косметика от салона Аура" }],
    scenario: "Магазин на маркетплейсе — исключение",
  },
  // ── Барбершопы ──
  {
    key: "boroda", name: "Барбершоп Борода", categories: ["барбершопы"], street: "ул. Образцовая, 3", rating: 4.7, reviews: 190,
    mapsLink: "https://borodach-set.example/branches/demo",
    scenario: "Страница филиала на сайте сети — исключение",
  },
  {
    key: "lis", name: "Барбер Лис", categories: ["барбершопы"], street: "ул. Демонстрационная, 30", rating: 4.6, reviews: 66,
    socials: [{ url: "https://instagram.com/barber_lis_demo", accessible: true, bioPhone: true, bioCity: true, posts: 7, lastPostDays: 210, links: [] }],
    scenario: "Соцсеть давно не ведется — на отбор больше не влияет",
  },
  {
    key: "britva", name: "Опасная Бритва", categories: ["барбершопы"], street: "пр. Тестовый, 6", rating: 4.9, reviews: 310,
    socials: [{ url: "https://t.me/britva_demo", accessible: true, bioPhone: true, bioCity: true, posts: 18, lastPostDays: 6, links: [] }],
    premises: "positive", premisesSignals: ["Свежий ремонт на фото", "Профессиональное оборудование"],
    scenario: "Сайт не найден после проверки — проходит",
  },
  {
    key: "garazh", name: "Барбершоп Гараж", categories: ["барбершопы"], street: "ул. Пробная, 13", rating: 4.5, reviews: 80,
    mapsLink: "https://garazh-barber-demo.tilda.ws/",
    scenario: "Сайт на Tilda (бесплатный поддомен) — исключение",
  },
  // ── Автомойки ──
  {
    key: "pena", name: "Мойка Пена+", categories: ["автомойки"], street: "ул. Промышленная Демо, 4", rating: 4.3, reviews: 140,
    premises: "negative", premisesSignals: ["Нет фото помещения, только фото машин", "Вывеска не видна"],
    scenario: "Сайт не найден — проходит (помещение не оценивается)",
  },
  {
    key: "blesk", name: "Автомойка Блеск", categories: ["автомойки"], street: "ул. Образцовая, 90", rating: 4.4, reviews: 61,
    mapsLink: "https://blesk-shop.example/",
    scenario: "Интернет-магазин — исключение",
  },
  {
    key: "moyka24", name: "Мойка 24 Демо", categories: ["автомойки"], street: "пр. Тестовый, 101", rating: 4.1, reviews: 39,
    mapsLink: "https://2gis.ua/kyiv/firm/000000",
    scenario: "В карточке только справочник 2ГИС — проходит",
  },
  // ── СТО ──
  {
    key: "gayka", name: "СТО Гайка Демо", categories: ["сто"], street: "ул. Гаражная Демо, 11", rating: 4.5, reviews: 102,
    premises: "insufficient",
    scenario: "Сайт не найден — проходит",
  },
  {
    key: "porshen", name: "Автосервис Поршень", categories: ["сто"], street: "ул. Гаражная Демо, 27", rating: 4.2, reviews: 58,
    web: () => [{ url: "https://porshen-auto.example/", title: "Поршень Авто — ремонт двигателей", snippet: "Автосервис в г. Примерск" }],
    scenario: "Похожая страница без признаков принадлежности — ручная проверка",
  },
  {
    key: "klyuch", name: "СТО Ключ", categories: ["сто"], street: "ул. Пробная, 70", rating: 4.6, reviews: 75, status: "CLOSED_TEMPORARILY",
    scenario: "Временно закрыт — показывается справочно, на отбор не влияет",
  },
  // ── Детейлинг ──
  {
    key: "glyanec", name: "Детейлинг Глянец", categories: ["детейлинг"], street: "ул. Демонстрационная, 66", rating: 4.8, reviews: 88,
    socials: [{ url: "https://t.me/glyanec_detailing_demo", accessible: true, bioPhone: true, bioCity: true, posts: 25, lastPostDays: 1, links: ["https://glyanec-detailing.example/"] }],
    scenario: "Сайт указан только в Telegram-канале — канал не открывается (соцсети временно недоступны)",
  },
  {
    key: "vosk", name: "Детейлинг Воск Демо", categories: ["детейлинг"], street: "ул. Образцовая, 21", rating: 4.7, reviews: 49,
    socials: [{ url: "https://t.me/vosk_detailing_demo", accessible: true, bioPhone: true, bioCity: true, posts: 12, lastPostDays: 9, links: [] }],
    scenario: "Сайт не найден после проверки — проходит",
  },
  // ── Фитнес-студии ──
  {
    key: "dvizhenie", name: "Студия Движение", categories: ["фитнес-студии"], street: "пр. Тестовый, 40", rating: 4.7, reviews: 133,
    web: () => [{ url: "https://dvizhenie-studio.example/", title: "Студия Движение — расписание", snippet: "Пилатес, стретчинг, функциональный тренинг" }],
    scenario: "Сайт найден поиском по телефону — исключение",
  },
  {
    key: "puls", name: "Фитнес Пульс Демо", categories: ["фитнес-студии"], street: "ул. Пробная, 56", rating: 4.5, reviews: 71,
    socials: [{ url: "https://instagram.com/puls_fitness_demo", accessible: true, bioPhone: true, bioCity: true, posts: 16, lastPostDays: 8, links: [] }],
    scenario: "Сайт не найден — проходит",
  },
  {
    key: "yoga", name: "Йога Лофт", categories: ["фитнес-студии"], street: "ул. Примерная, 12", rating: 4.8, reviews: 95, webError: true,
    scenario: "Ошибка дополнительного поиска — ручная проверка (ошибка ≠ отсутствие сайта)",
  },
  // ── Повторная находка ──
  {
    key: "dubl", name: "Кофейня-Пекарня Дубль", categories: ["кофейни", "пекарни"], street: "ул. Демонстрационная, 90", rating: 4.6, reviews: 112,
    scenario: "Находится в двух категориях — без дубля",
  },
];

export const DEMO_CATEGORIES = ["кофейни", "салоны красоты", "барбершопы", "автомойки", "сто", "детейлинг", "фитнес-студии", "пекарни"];

function slug(s: string) {
  return normName(s).replace(/\s+/g, "-") || "city";
}

export function demoScenarioFor(sourceId: string): string | null {
  const key = sourceId.split(":").pop();
  return DEMO.find((d) => d.key === key)?.scenario ?? null;
}

function bizIndex(d: DemoBiz) {
  return DEMO.indexOf(d) + 1;
}

function candidateOf(d: DemoBiz, city: string, category: string): Candidate {
  return {
    source: "demo",
    sourceId: `demo:${slug(city)}:${d.key}`,
    name: d.name,
    category,
    city,
    address: `${d.street}, ${city} (демо-адрес)`,
    phone: phoneOf(bizIndex(d)),
    mapsUrl: null, // у демо-бизнесов нет настоящей карточки Google Maps
    rating: d.rating,
    reviewsCount: d.reviews,
    businessStatus: d.status ?? "OPERATIONAL",
    websiteUri: d.mapsLink ?? null,
    primaryType: null,
    socialLinks: d.socials?.map((x) => x.url) ?? [], // соцсети указаны в карточке
  };
}

// ── Страницы ──

function page(title: string, body: string, extraHead = "") {
  return `<!doctype html><html><head><title>${title}</title>${extraHead}</head><body>${body}</body></html>`;
}

/** Демо-страницы строятся под город запуска, чтобы проверка принадлежности работала честно. */
function demoPage(url: string, city: string): { status: number; html?: string; timeout?: boolean; contentType?: string } | null {
  const host = hostOf(url) ?? "";
  const by = (k: string) => DEMO.find((d) => d.key === k)!;
  const ph = (k: string) => phoneOf(bizIndex(by(k)));
  switch (true) {
    case host === "medlennyj-kofe.example":
      return {
        status: 200,
        html: page(
          "Медленный Кофе — кофейня",
          `<nav><a href="/about">О нас</a><a href="/gallery">Галерея</a><a href="/contacts">Контакты</a></nav>
           <h1>Медленный Кофе</h1><p>Спешелти-кофе в г. ${city}. Ул. Образцовая, 7.</p><p>Телефон: ${ph("medlenny")}</p>
           <section>Отзывы гостей</section>`,
        ),
      };
    case host === "barista-demo.choiceqr.com":
      return {
        status: 200,
        html: page(
          "Меню — Бариста Демо",
          `<h1>Меню</h1><ul><li>Капучино 220 грн</li><li>Латте 240 грн</li><li>Раф 260 грн</li><li>Круассан 180 грн</li><li>Сырники 320 грн</li></ul><button>Заказать</button>`,
        ),
      };
    case host === "veranda-demo.choiceqr.com":
      return {
        status: 200,
        html: page(
          "Кофейня Веранда",
          `<nav><a>О нас</a><a>Меню</a><a>Галерея</a><a>Забронировать стол</a><a>Отзывы</a><a>Контакты</a></nav>
           <h1>Кофейня Веранда</h1><p>Наша история началась в г. ${city}...</p><p>Капучино 230 грн, Латте 250 грн, Чизкейк 290 грн</p><p>${ph("menusite")}</p>`,
        ),
      };
    case host === "tihiy-ugol.example":
      return { status: 0, timeout: true };
    case host === "gorod-zavedeniya.example":
      return {
        status: 200,
        html: page(
          "Кофейня Лиственница — отзывы, меню, адрес",
          `<nav><a>Все заведения</a><a>Рестораны</a><a>Кофейни</a><a>Контакты</a></nav><h1>Кофейня Лиственница</h1><p>О нас. Отзывы посетителей. г. ${city}, ул. Пробная, 61. Телефон ${ph("katalog")}</p>`,
        ),
      };
    case host === "files.example":
      return { status: 200, html: "%PDF-1.4 demo", contentType: "application/pdf" };
    case host === "lavanda-demo.wixsite.com":
      return {
        status: 200,
        html: page("Салон Лаванда", `<h1>Салон Лаванда</h1><p>Услуги, наши мастера, онлайн-запись. г. ${city}</p><p>${ph("lavanda")}</p>`),
      };
    case host === "borodach-set.example":
      return {
        status: 200,
        html: page(
          "Барбершоп Борода — филиал",
          `<h1>Сеть барбершопов «Борода»</h1><p>Наши адреса: 12 филиалов. Выберите филиал.</p><p>Филиал: ${city}, ул. Образцовая, 3. Тел. ${ph("boroda")}</p>`,
        ),
      };
    case host === "garazh-barber-demo.tilda.ws":
      return { status: 200, html: page("Барбершоп Гараж", `<h1>Барбершоп Гараж</h1><p>Записаться онлайн. г. ${city}. ${ph("garazh")}</p>`) };
    case host === "blesk-shop.example":
      return {
        status: 200,
        html: page(
          "Автомойка Блеск — магазин автохимии",
          `<h1>Автомойка Блеск</h1><p>Каталог товаров</p><div>Шампунь 590 грн В корзину</div><div>Воск 890 грн В корзину</div><div>Полироль 1200 грн В корзину</div><div>Микрофибра 290 грн</div><div>Губка 150 грн</div><a>Корзина</a><a>Оформить заказ</a><p>г. ${city}, ${ph("blesk")}</p>`,
        ),
      };
    case host === "penka-coffee.example":
      return { status: 200, html: page("Пенка — кофейня", `<h1>Пенка</h1><p>О нас. Контакты: ${ph("penka")}. г. ${city}</p>`) };
    case host === "severnaya-kofe.example":
      return {
        status: 200,
        html: page("Кофейня Северная", `<h1>Кофейня Северная</h1><p>О нас. Контакты: г. Образцовск, ул. Ледяная, 1. +380 (00) 999-99-99</p>`),
      };
    case host === "gorod-novosti.example":
      return {
        status: 200,
        html: page(
          `Пять кофеен ${city}`,
          `<article><h1>Пять кофеен, где хорошо работать</h1><p>Автор: редакция. Опубликовано 12.10.2026.</p><p>Арабика Демо — уютное место в г. ${city}.</p></article>`,
          `<meta property="og:type" content="article">`,
        ),
      };
    case host === "prom.ua":
      return { status: 200, html: page("Салон Аура — Prom.ua", `<h1>Салон Аура</h1><p>Магазин продавца. г. ${city}</p>`) };
    case host === "porshen-auto.example":
      return { status: 200, html: page("Поршень Авто", `<h1>Поршень Авто</h1><p>Ремонт двигателей. Работаем с 2010 года. г. Примерск.</p>`) };
    case host === "glyanec-detailing.example":
      return { status: 200, html: page("Детейлинг Глянец", `<h1>Детейлинг Глянец</h1><p>Услуги, портфолио, контакты. ${ph("glyanec")}, г. ${city}</p>`) };
    case host === "dvizhenie-studio.example":
      return { status: 200, html: page("Студия Движение", `<h1>Студия Движение</h1><p>Расписание, тренеры, контакты: ${ph("dvizhenie")}</p>`) };
    default:
      return null;
  }
}

// ── Адаптеры ──

export function createDemoAdapters(): AdapterSet {
  return {
    mode: "demo",
    businessSearch: {
      id: "demo_search",
      label: "Демо: поиск бизнесов",
      requestPriceUsd: null,
      source: "demo",
      availability: () => ({ ok: true, label: "Демо-данные", reason: "Вымышленные компании, сеть не используется" }),
      async search({ city, category, limit, skip }) {
        await jitter(400, 700);
        const cat = normName(category);
        return DEMO.filter((d) => d.categories.some((c) => normName(c) === cat))
          .map((d) => candidateOf(d, city, category))
          .filter((candidate) => !skip?.(candidate.sourceId))
          .slice(0, limit);
      },
    },
    webSearch: {
      id: "demo_web",
      label: "Демо: веб-поиск",
      requestPriceUsd: null,
      availability: () => ({ ok: true, label: "Демо-данные" }),
      async search(query) {
        await jitter(150, 350);
        const q = normName(query);
        const qDigits = query.replace(/\D/g, "");
        const d = DEMO.find((x) => q.includes(normName(x.name)) || (qDigits.length >= 10 && normPhone(phoneOf(bizIndex(x))) === qDigits));
        if (!d) return [];
        if (d.webError) throw new Error("Демо: поисковый сервис вернул ошибку 503");
        const city = query.split(" ").slice(-1)[0] ?? "";
        const results = d.web ? d.web(city) : [];
        // Профили соцсетей тоже находятся поиском — как в реальной выдаче.
        for (const s of d.socials ?? []) results.push({ url: s.url, title: d.name, snippet: "Профиль в соцсети" });
        return results;
      },
    },
    pageFetcher: {
      id: "demo_pages",
      label: "Демо: страницы",
      availability: () => ({ ok: true, label: "Демо-данные" }),
      async fetch(url): Promise<SafeResponse> {
        assertUrlAllowed(url); // те же правила безопасности, что и в реальном режиме
        await jitter(120, 300);
        const city = demoFetchCity;
        const p = demoPage(url, city);
        if (!p) throw new Error("Демо: страница не найдена в наборе (ENOTFOUND)");
        if (p.timeout) throw new Error("Тайм-аут запроса");
        return {
          url,
          finalUrl: url,
          status: p.status,
          contentType: p.contentType ?? "text/html; charset=utf-8",
          body: p.html ?? "",
          redirects: [],
          truncated: false,
        };
      },
    },
    social: {
      id: "demo_social",
      label: "Демо: соцсети",
      availability: () => ({ ok: true, label: "Демо-данные" }),
      async inspect(url, biz): Promise<SocialProfile> {
        await jitter(150, 300);
        const network = socialNetworkOf(hostOf(url) ?? "") ?? "Соцсеть";
        const d = DEMO.find((x) => x.socials?.some((s) => s.url === url));
        const s = d?.socials?.find((x) => x.url === url);
        if (!s || !d) {
          return { network, url, ownership: "unconfirmed", ownershipSignals: [], meaningfulPosts: null, lastPostAt: null, accessible: false, links: [], note: "Профиль не найден" };
        }
        if (!s.accessible) {
          return { network, url, ownership: "unconfirmed", ownershipSignals: [], meaningfulPosts: null, lastPostAt: null, accessible: false, links: [], note: "Профиль недоступен (закрыт или требует входа)" };
        }
        const signals: string[] = [];
        if (s.bioPhone && normPhone(biz.phone) === normPhone(phoneOf(bizIndex(d)))) signals.push("совпадает телефон");
        if (s.bioCity) signals.push("совпадает город");
        if (normName(biz.name) === normName(d.name)) signals.push("совпадает название");
        return {
          network,
          url,
          ownership: signals.includes("совпадает телефон") ? "confirmed" : "unconfirmed",
          ownershipSignals: signals,
          meaningfulPosts: s.posts,
          lastPostAt: s.lastPostDays == null ? null : new Date(Date.now() - s.lastPostDays * 86400_000).toISOString(),
          accessible: true,
          links: s.links,
        };
      },
    },
  };
}

// Город текущего демо-запуска (для построения страниц). Worker обрабатывает
// один запуск за раз, поэтому модульной переменной достаточно.
let demoFetchCity = "Демоград";
export function setDemoCity(city: string) {
  demoFetchCity = city;
}

