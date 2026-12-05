import type { TgSettings } from "./settings";

export type Classification = {
  kind: "order" | "maybe" | "ad" | "vacancy" | "offtopic";
  projectType: string | null; budget: string | null; deadline: string | null; region: string | null;
  matchedKeywords: string[];
};
const folded = (s: string) => s.normalize("NFKC").toLocaleLowerCase();
export function matchesTerm(text: string, term: string, inflect = false) {
  text = folded(text);
  // «интеграция / интеграции», «мини-приложение / мини-приложения».
  const normalized = folded(term);
  const stem = inflect && normalized.length > 4 ? normalized.replace(/(?:ия|ія|ие|[аяе])$/u, '') : normalized;
  let escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (inflect && /[а-яіїєґ]ок$/u.test(stem)) escaped = escaped.slice(0, -2) + 'о?к';
  const suffix = inflect ? /[а-яіїєґ]$/iu.test(term) ? "[\\p{L}]{0,5}" : "(?:s|es)?" : "";
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}${suffix}(?=$|[^\\p{L}\\p{N}])`, "u").test(text);
}
const contains = matchesTerm;

// Проверяем предмет самого запроса, а не случайное упоминание сайта или бота
// в рекламе источника. Картинки «для сайта» и дизайн интерфейса — отдельные услуги.
function developmentRequest(fragment: string) {
  const developer = /(?:разработчик|розробник|программист|програміст|верстальщик|верстальник|developers?|programmers?|software engineer|frontend|front-end|backend|back-end|fullstack|full-stack)/iu.test(fragment);
  const automation = /(?:автоматизац|автоматизир|автоматизув|автоматизаці|automation|automate|интеграц|інтеграц|integration|воронк|воронок|chaterfy|\bcrm\b|\bn8n\b)/iu.test(fragment);
  const software = fragment.match(/(?:сайт|website|web[ -]?site|лендинг|лендінг|landing|интернет[ -]?магазин|інтернет[ -]?магазин|online store|e[ -]?commerce|мини[ -]?(?:ап[пк]|приложен)|міні[ -]?(?:ап|додат|застос)|мінізастос|mini[ -]?apps?|веб[ -]?приложен|web[ -]?apps?|скрипт|script)|(?:^|[^\p{L}])(?:бот[а-яіїєґ]{0,3}|bots?)(?=$|[^\p{L}])/iu);
  const graphicTask = fragment.match(/(?:дизайн|design|макет|mockup|figma|логотип|logo|иллюстрац|ілюстрац|illustrat|визуализац|візуалізаці|visuali[sz]|изображени|зображен|images?|картинк|карусел|стикер|стікер|обложк|обкладин|баннер|банер|banner|инфографик|інфографік|фотошоп|photoshop|\bcgi\b|\b3d\b|nuke artist|видеомонтаж|відеомонтаж|video edit|отрисова|нарисова|карточ(?:ек|ки|ка|ку)\s+(?:товар|для|маркетплейс))/iu);
  // «Изображения для сайта» — графика, «сайт для курса по дизайну» — разработка.
  const graphics = !!graphicTask && (!software || graphicTask.index! < software.index!)
    || /(?:web(?:site)?|landing(?: page)?|mini[ -]?app|bot)\s+(?:ui\s+)?design/iu.test(fragment)
    || /(?:скрипт|script).{0,40}(?:продаж|разговор|звонк|sales|after effects|nuke|photoshop)/iu.test(fragment);
  const implementation = /(?:разработ[а-я]*|розроб[а-яіїєґ]*|программир[а-я]*|програмув[а-яіїєґ]*|с?верста[а-я]*|зверста[а-яіїєґ]*|доработ[а-я]*|доопрац[а-яіїєґ]*|implement|develop|cod(?:e|ing))\s+(?:[\p{L}\p{N}-]+\s+){0,3}(?:сайт|website|лендинг|лендінг|landing|бот|bot|мини|міні|mini|веб|web|интернет|інтернет|скрипт|script)/iu.test(fragment)
    && !/(?:разработ[а-я]*|розроб[а-яіїєґ]*|доработ[а-я]*|доопрац[а-яіїєґ]*|develop)\s+(?:дизайн|design|макет|mockup|изображен|зображен|images?)/iu.test(fragment);
  return !!(software || developer || automation) && (!graphics || developer || automation || implementation);
}

// Запрос заказчика отличается от поиска клиентов и предложения своих услуг.
// В частности, «опыт не требуется» не является запросом на разработку.
function buyerIntent(text: string, keywords: string[]) {
  const hasTopic = (fragment: string) => developmentRequest(fragment) && keywords.some(term => matchesTerm(fragment, term, true));
  const demand = /(?:^|[^\p{L}\p{N}])(?:нуж(?:ен|на|но|ны)|ищу|ищем|требу(?:ется|ются)|потріб(?:ен|на|но|ні)|шукаю|шукаємо|необхідн[а-яіїєґ]*|(?:looking|searching) for|need|закажу|замовлю)(?=$|[^\p{L}\p{N}])/giu;
  for (const match of text.matchAll(demand)) {
    const before = text.slice(0, match.index).trimEnd();
    if (/(?:^|[^\p{L}])(?:не|not|don't|do not)$/iu.test(before)) continue;
    const request = text.slice(match.index + match[0].length, match.index + match[0].length + 180).split(/[.!?;\n]/u)[0];
    if (hasTopic(request)) return true;
    // «Лендинг для кафе. Ищу исполнителя» — тема может находиться в предыдущем заголовке.
    const heading = before.slice(-120).split(/[.!?;\n]/u).filter(part => part.trim()).at(-1) ?? '';
    if (/^\s*(?:исполнител|разработчик|дизайнер|программист|специалист|developer|designer|freelancer)/iu.test(request) && hasTopic(`${request} ${heading}`)) return true;
  }
  const brief = /(?:^|[\n:;.!?])\s*(?:(?:тз|задача|задание|завдання|task|brief)\s*[:—-]?\s*)?(?:сделать|создать|разработать|настроить|сверстать|доработать|зробити|створити|розробити|налаштувати|зверстати|доопрацювати|build|create|develop|implement)\s+([^.!?;\n]{1,180})/giu;
  for (const match of text.matchAll(brief)) if (hasTopic(match[1])) return true;
  const question = text.match(/(?:^|[^\p{L}])кто\s+(?:может|возьм[её]тся|сможет)\s+(?:сделать|создать|разработать|настроить)\s+([^.!?;\n]{1,180})/iu);
  return !!question && hasTopic(question[1]);
}

function serviceOffer(text: string) {
  const service = "(?:лендинг|лендінг|landing|сайт|website|web[ -]?site|интернет[ -]?магазин|інтернет[ -]?магазин|бот|bot|дизайн|design|логотип|logo|скрипт|script|интеграц|інтеграц|автоматизац|автоматизаці|воронк)";
  const provider = "(?:делаю|делаем|сделаю|сделаем|создаю|созда[её]м|создам|создадим|разрабатываю|разрабатываем|разработаю|разработаем|верстаю|верстаем|настраиваю|настраиваем|настрою|настроим|пишу|пишем|напишу|роблю|робимо|зроблю|зробимо|створюю|створюємо|створю|створимо|розробляю|розробляємо|розроблю|налаштовую|налаштую|предлагаю|предлагаем|пропоную|пропонуємо|(?:можу|можемо|могу|можем|готов|готова|готовы)\\s+(?:сделать|создать|разработать|настроить|зробити|створити|розробити|налаштувати))";
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${provider}(?:\\s+[\\p{L}\\p{N}+#.-]+){0,4}\\s+${service}`, "iu").test(text)
    || /(?:предлага[юем]+\s+услуг|пропону[ює].*послуг|наши услуги|наші послуги|our services|i (?:offer|build|create)|we (?:offer|build|create))/iu.test(text)
    || /(?:^|[^\p{L}])(?:ищу|ищем|шукаю|шукаємо|нужны|потрібні|looking for|seeking|need)\s+(?:(?:новые|нові|нових|новых|new|more)\s+)?(?:заказ[а-я]*|клиент[а-я]*|замовлен[а-яіїєґ]*|клієнт[а-яіїєґ]*|clients?|customers?|projects?|orders?)(?=$|[^\p{L}])/iu.test(text)
    || /(?:беру|возьму|приймаю)\s+(?:заказы|заказ|проект|замовлення)/iu.test(text);
}
export function classify(text: string, settings: Pick<TgSettings, "keywords" | "exclusions" | "regions">): Classification {
  const t = folded(text);
  const matchedKeywords = settings.keywords.filter(k => contains(t, k, true));
  const vacancy = /(?:ваканси[яию]|вакансі[яїю]|full[ -]?time|part[ -]?time|hiring|job opening|зарплат|резюме|cv\b|в штат|у штат)/iu.test(t);
  const intent = buyerIntent(t, settings.keywords);
  const educational = /(?:курс|интенсив|інтенсив|вебинар|вебінар|мастер[ -]?класс|майстер[ -]?клас|обучени|навчанн|workshop|bootcamp|course|webinar)/iu.test(t);
  const promotion = /(?:регистрируйся|реєструйся|запишись|записывайся|приходи|успей|встигни|sign up|enrol|register now|join us)/iu.test(t)
    || !intent && /(?:бесплатн|безкоштовн|скидк|знижк|розыгрыш|розіграш|discount|free)/iu.test(t);
  const ad = serviceOffer(t) || educational && promotion;
  const projectType = /(?:автоматизац|автоматизаці|automation|интеграц|інтеграц|integration|воронк|воронок|chaterfy)/iu.test(t) ? "Автоматизация и интеграции"
    : /(?:скрипт|script)/iu.test(t) ? "Скрипт"
    : /(?:мини[ -]?(?:ап[пк]|приложен)|міні[ -]?(?:ап|додат|застос)|мінізастос|mini[ -]?apps?|веб[ -]?приложен|web[ -]?apps?)/iu.test(t) ? "Мини-приложение"
    : /(?:^|[^\p{L}])бот[а-яіїєґ]{0,3}(?=$|[^\p{L}])|\bbots?\b/iu.test(t) ? "Бот"
    : /(?:интернет[ -]магазин|інтернет[ -]магазин|e[ -]?commerce|online store)/iu.test(t) ? "Интернет-магазин"
    : /(?:лендинг|лендінг|landing)/iu.test(t) ? "Лендинг"
    : /(?:сайт|website|web site)/iu.test(t) ? "Сайт"
    : /(?:дизайн|design|логотип|logo)/iu.test(t) ? "Дизайн" : null;
  const budget = text.match(/(?:[$€£]\s*\d[\d\s.,]*(?:\s*[-–]\s*\d[\d\s.,]*)?|\d[\d\s.,]*(?:\s*[-–]\s*\d[\d\s.,]*)?\s*(?:грн\.?|uah|usd|eur|руб\.?|₽|₴|доллар\w*|долар\w*|евро|євро|[$€£]))/iu)?.[0]?.trim() ?? null;
  const deadline = text.match(/(?:срок(?:и)?|термін|дедлайн|deadline)\s*[:—-]?\s*[^\n.!?]{1,70}|(?:до|by)\s+\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?|(?:за|within|in|протягом)\s+\d+\s*(?:дн\w*|день|днів|недел\w*|тижн\w*|days?|weeks?)/iu)?.[0]?.trim() ?? null;
  const region = settings.regions.find(r => contains(t, r))
    ?? text.match(/(?:регион|регіон|город|місто|city|location|region)\s*:\s*([^\n,.]{2,60})/iu)?.[1]?.trim()
    ?? null;
  const portfolio = /портфолио|портфоліо|portfolio/iu.test(t);
  return { kind: settings.exclusions.some(k => contains(t, k, true)) ? "offtopic" : vacancy ? "vacancy" : ad || portfolio && !intent ? "ad" : matchedKeywords.length ? intent ? "order" : "maybe" : "offtopic", projectType, budget, deadline, region, matchedKeywords };
}
