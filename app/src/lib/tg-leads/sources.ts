import type { TgSettings } from "./settings";
export function canonicalUsername(raw: string): string | null {
  const input=raw.trim();
  let username: string;
  if (input.startsWith("@")) username=input.slice(1);
  else if (/^[a-zA-Z][a-zA-Z0-9_]{3,31}$/.test(input)) username=input;
  else {
    let url: URL;
    try { url=new URL(/^(?:t\.me|telegram\.me)\//i.test(input) ? `https://${input}` : input); } catch {return null;}
    if(!["https:","http:"].includes(url.protocol)||!['t.me','telegram.me','www.t.me','www.telegram.me'].includes(url.hostname.toLowerCase())||url.username||url.password||url.port) return null;
    const parts=url.pathname.split('/').filter(Boolean);
    if(parts[0]==='s') parts.shift();
    if(parts.length>2 || (parts[1] && !/^\d+$/.test(parts[1]))) return null;
    username=parts[0] ?? '';
  }
  if(!/^[a-zA-Z][a-zA-Z0-9_]{3,31}$/.test(username)||/^(?:joinchat|share|proxy|socks|addstickers|addemoji|login|confirmphone|iv|c|s|boost|giftcode|invoice|contact)$/i.test(username)) return null;
  return username.toLowerCase();
}
const hints={ru:'заказы фриланс',uk:'замовлення фриланс',en:'freelance jobs requests'};
export function discoveryQueries(s: TgSettings) {
  return [...new Set(s.services.flatMap(service=>s.languages.flatMap(lang=>(s.regions.length?s.regions:['']).map(region=>`site:t.me ${service} ${hints[lang]} ${region}`.trim()))))];
}
export function scoreSource(text: string, settings: TgSettings) {
  const t=text.toLocaleLowerCase();
  const orders=/(?:заказ|замовлен|фриланс|freelance|looking for|requests|потріб|ищу)/iu.test(t);
  const ads=/(?:услуги|послуги|наши работы|наші роботи|portfolio|our services)/iu.test(t);
  return Math.max(0,Math.min(100,(orders?50:0)+(settings.keywords.some(k=>t.includes(k.toLocaleLowerCase()))?30:0)-(ads?40:0)));
}
/** OG-теги читаются как данные; HTML никогда не попадает в UI. */
export function ogMetadata(html: string) {
  const out: Record<string,string>={};
  for(const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs: Record<string,string>={};
    for(const m of tag.matchAll(/([\w:-]+)\s*=\s*(["'])([\s\S]*?)\2/g)) attrs[m[1].toLowerCase()]=m[3];
    const key=attrs.property ?? attrs.name;
    if(key==='og:title'||key==='og:description') out[key]=attrs.content?.replace(/&quot;/g,'"').replace(/&amp;/g,'&').replace(/&#39;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>') ?? '';
  }
  return {title:out['og:title']??'',description:out['og:description']??''};
}
