import { describe, expect, it } from "vitest";
import { countryMatch, searchAreas, isExcludedSearchLocation } from "../src/lib/search-geography";

describe("маршрут поиска страны", () => {
  it.each(["Україна", "Украина", " Ukraine ", "UA", "вся Украина", "по Україні", "all Ukraine", "country Ukraine", "Україна 🇺🇦"])("разворачивает %s в квалифицированные города", (area) => {
    const areas = searchAreas(area);
    expect(areas).toHaveLength(28);
    expect(new Set(areas).size).toBe(areas.length);
    expect(areas[0]).toBe("Київ, Україна"); expect(areas).toContain("Львів, Україна");
    expect(areas.every((a) => a.endsWith(", Україна"))).toBe(true);
  });
  it.each(["Київ", "Київ, Україна", "Львів", "Украинск", "Польща", "Київська область"])("сохраняет прямой запрос %s", (area) => {
    expect(searchAreas(area)).toEqual([area]);
  });
  it("возвращает отдельный массив для каждого маршрута", () => {
    const areas = searchAreas("Україна"); areas.length = 0; expect(searchAreas("Україна")).toHaveLength(28);
  });
});

describe("согласованные исключённые города", () => {
  const cities = ["Донецьк", "Донецк", "Donetsk", "Луганськ", "Луганск", "Luhansk", "Lugansk", "Сімферополь", "Симферополь", "Simferopol", "Севастополь", "Sevastopol", "Маріуполь", "Мариуполь", "Mariupol", "Мелітополь", "Мелитополь", "Melitopol", "Бердянськ", "Бердянск", "Berdiansk", "Berdyansk"];
  it.each(cities)("не допускает %s в маршрут или результаты при любой метке страны", (city) => {
    expect(searchAreas(city)).toEqual([]); expect(searchAreas(`г. ${city}, Украина`)).toEqual([]);
    expect(countryMatch({ city: "Київ", address: `вул. Миру, 1, ${city}, Україна` }, "Украина")).toBe("outside");
    expect(countryMatch({ city, address: null }, "Київ")).toBe("outside");
    expect(countryMatch({ city: "Київ", address: `123 Main Street, ${city}` }, "Львів")).toBe("outside");
  });
  it.each(["Большая Морская ул., 39, Севастополь", "ул. Карла Маркса, Симферополь", "улица Мира 1 Севастополь", "Адрес: 299011 г. Севастополь", "44GC+H2 Севастополь", "Sevastopol’"])("узнаёт реальные формы адреса %s", (address) => {
    expect(isExcludedSearchLocation({ address })).toBe(true);
  });
  it.each(["Севастопольська вулиця, 12, Київ", "Донецкая улица, 5, Харьков", "ул. Мариупольская, 7, Львов", "Донецька область, Краматорськ", "Барбершоп Донецк, вул. Соборна, 1, Київ"])("не путает название улицы, области или бизнеса с городом: %s", (address) => {
    expect(isExcludedSearchLocation({ city: "Київ", address })).toBe(false);
  });
  it("сохраняет согласованный список из 28 городов и его порядок", () => {
    expect(searchAreas("Украина")).toEqual(["Київ", "Львів", "Харків", "Одеса", "Дніпро", "Запоріжжя", "Вінниця", "Полтава", "Чернівці", "Черкаси", "Житомир", "Суми", "Чернігів", "Рівне", "Луцьк", "Тернопіль", "Івано-Франківськ", "Ужгород", "Хмельницький", "Кропивницький", "Миколаїв", "Херсон", "Кривий Ріг", "Біла Церква", "Кременчук", "Кам’янське", "Краматорськ", "Слов’янськ"].map((city) => `${city}, Україна`));
  });
});

describe("страна по фактическому адресу бизнеса", () => {
  it.each([null, "", "   ", "вул. Незалежності, 1"])("не использует город-заглушку без адресного доказательства: %s", (address) => {
    expect(countryMatch({ address, city: "Київ" }, "Україна")).toBe("unknown");
  });
  it.each(["вул. Соборна, 10, Україна", "123 Main St, Ukraine", "вул. Миру, 3, UA"])("принимает явную страну %s", (address) => {
    expect(countryMatch({ address, city: "Украина" }, "Украина")).toBe("inside");
  });
  it.each(["Київ", "Киев", "Kyiv", "Kiev", "Львів", "Львов", "Lviv", "Одесса", "Odesa", "Днепропетровск", "Кропивницький", "Ivano-Frankivsk", "Кам'янське"])("узнаёт населённый пункт %s в адресе", (city) => {
    expect(countryMatch({ address: `вул. Незалежності, 1, ${city}, 01001`, city: "не используется" }, "UA")).toBe("inside");
  });
  it.each(["м. Київ", "г. Киев", "місто Львів", "город Львов"])("понимает префикс населённого пункта %s", (city) => {
    expect(countryMatch({ address: `вул. Миру, 1, ${city}`, city: "Україна" }, "Україна")).toBe("inside");
  });
  it.each(["Ukraine Restaurant, Warszawa, Polska", "Україна, Варшава, Польща", "Київ, Москва, Россия", "Kyiv Street, London, United Kingdom", "Odessa, TX 79761, USA", "Cafe Ukraine, Toronto, Canada", "Lviv, Germany", "Ukraine, Tokyo, Japan", "вул. Українська, 1, Москва, Российская Федерация", "Warszawa, PL", "Berlin, DE"])("отклоняет явную чужую страну: %s", (address) => {
    expect(countryMatch({ address, city: "Київ" }, "Україна")).toBe("outside");
  });
  it.each(["12 Kyiv Street, London", "вул. Київська, 3, Варшава", "Київська область", "Cafe Ukraine, High Street, London"])("не принимает название улицы или бизнеса за украинский город/страну: %s", (address) => {
    expect(countryMatch({ address, city: "Київ" }, "Ukraine")).toBe("unknown");
  });
  it("не вводит фильтр страны в прямом поиске по городу", () => {
    expect(countryMatch({ address: null, city: "Київ" }, "Київ")).toBe("inside");
    expect(countryMatch({ address: "Warszawa, Polska", city: "Warszawa" }, "Warszawa")).toBe("inside");
  });
});
