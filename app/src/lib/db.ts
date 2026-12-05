import { DatabaseSync, type StatementSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { businessCity } from "./location";
import { normAddress, normName, normPhone } from "./classify";
import { isExcludedSearchLocation } from "./search-geography";
import { retireSourcePercentages } from "./tg-leads/retire-percentages";

// Один файл SQLite на сервер Next.js и worker-процесс. WAL позволяет
// читать во время записи, busy_timeout сглаживает конкурентные записи.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL CHECK (mode IN ('real','demo')),
  status TEXT NOT NULL,
  city TEXT NOT NULL,
  categories TEXT NOT NULL,
  candidate_limit INTEGER NOT NULL,
  settings_snapshot TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  stage INTEGER NOT NULL DEFAULT 0,
  current_item TEXT,
  found INTEGER NOT NULL DEFAULT 0,
  checked INTEGER NOT NULL DEFAULT 0,
  selected INTEGER NOT NULL DEFAULT 0,
  excluded INTEGER NOT NULL DEFAULT 0,
  manual INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  cost_estimate_usd REAL NOT NULL DEFAULT 0,
  cost_note TEXT,
  error_message TEXT,
  notes TEXT,
  worker_id TEXT,
  heartbeat_at TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS runs_status ON runs(status);

CREATE TABLE IF NOT EXISTS businesses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL CHECK (mode IN ('real','demo')),
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  name TEXT,
  category TEXT NOT NULL,
  city TEXT NOT NULL,
  address TEXT,
  search_area TEXT,
  phone TEXT,
  maps_url TEXT,
  rating REAL,
  reviews_count INTEGER,
  business_status TEXT,
  norm_name TEXT,
  norm_phone TEXT,
  norm_address TEXT,
  lead_status TEXT NOT NULL DEFAULT 'new',
  note TEXT NOT NULL DEFAULT '',
  note_updated_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_checked_at TEXT,
  content_fetched_at TEXT,
  content_expires_at TEXT,
  content_purged INTEGER NOT NULL DEFAULT 0,
  UNIQUE (mode, source, source_id)
);
CREATE INDEX IF NOT EXISTS biz_phone ON businesses(mode, norm_phone);
CREATE INDEX IF NOT EXISTS biz_addr ON businesses(mode, norm_address);

CREATE TABLE IF NOT EXISTS run_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  seq INTEGER NOT NULL,
  is_new_business INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  reasons TEXT NOT NULL,
  website_verdict TEXT,
  website_evidence TEXT,
  social TEXT,
  premises TEXT,
  checks TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  UNIQUE (run_id, business_id)
);
CREATE INDEX IF NOT EXISTS items_biz ON run_items(business_id, id);

-- Компактные неизменяемые результаты сохраняют историю при удалении карточки
-- или снятии запрета. Никаких FK на удаляемый business / exclusion здесь нет.
CREATE TABLE IF NOT EXISTS run_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  website_verdict TEXT,
  reasons TEXT NOT NULL,
  is_new_business INTEGER NOT NULL DEFAULT 0,
  checked_at TEXT NOT NULL,
  name TEXT,
  category TEXT NOT NULL,
  city TEXT NOT NULL,
  rating REAL,
  reviews_count INTEGER,
  excluded_id INTEGER,
  UNIQUE (run_id, seq)
);
CREATE INDEX IF NOT EXISTS history_run_seq ON run_history(run_id, seq);

CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS tg_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'candidate' CHECK(state IN ('candidate','enabled','paused','excluded')),
  review TEXT NOT NULL DEFAULT 'needs_review' CHECK(review IN ('needs_review','orders','ads')),
  found_query TEXT, found_url TEXT, engine TEXT, snippet TEXT NOT NULL DEFAULT '', score INTEGER NOT NULL DEFAULT 0,
  chat_id TEXT, mode TEXT NOT NULL DEFAULT 'pending', reason TEXT, checked_at REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tg_leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, message_id INTEGER NOT NULL,
  source_username TEXT NOT NULL, text TEXT NOT NULL, published_at TEXT NOT NULL, edited_at TEXT, author_username TEXT,
  author_user_id TEXT, author_name TEXT, review TEXT CHECK(review IN ('lead','spam')),
  kind TEXT NOT NULL, classification TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','saved','in_work','hidden')), note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(chat_id,message_id)
);
CREATE INDEX IF NOT EXISTS tg_source_chat ON tg_sources(chat_id);
CREATE INDEX IF NOT EXISTS tg_leads_feed ON tg_leads(status,published_at DESC);
CREATE TABLE IF NOT EXISTS tg_excluded_users (
  user_id TEXT PRIMARY KEY, name TEXT, username TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tg_lead_marks (
  chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, marked_at TEXT NOT NULL, PRIMARY KEY(chat_id,message_id)
);
CREATE TABLE IF NOT EXISTS tg_discovery_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL, found INTEGER NOT NULL DEFAULT 0,
  query TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT
);
CREATE TABLE IF NOT EXISTS tg_search_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, query TEXT NOT NULL, engine TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tg_search_day ON tg_search_log(day);
-- Компактные наблюдения для автоотбора: хеш и категория, без исходного текста.
CREATE TABLE IF NOT EXISTS tg_source_samples (
  account_id INTEGER NOT NULL, chat_id TEXT NOT NULL, message_id INTEGER NOT NULL,
  source_username TEXT NOT NULL, text_hash TEXT NOT NULL, kind TEXT NOT NULL, published_at TEXT NOT NULL, edited_at TEXT,
  PRIMARY KEY(account_id,chat_id,message_id)
);
CREATE INDEX IF NOT EXISTS tg_source_sample_window ON tg_source_samples(account_id,source_username,published_at);

CREATE TABLE IF NOT EXISTS manual_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  decision TEXT NOT NULL CHECK (decision IN ('confirm','exclude')),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS decisions_biz ON manual_decisions(business_id, id);

CREATE TABLE IF NOT EXISTS lead_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  type TEXT NOT NULL,
  from_value TEXT,
  to_value TEXT,
  created_at TEXT NOT NULL
);

-- Исключенные бизнесы. Вся история (проверки, статус, заметки) удаляется,
-- остается отметка с причинами, чтобы бизнес не попадал в следующие поиски.
CREATE TABLE IF NOT EXISTS excluded_businesses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL CHECK (mode IN ('real','demo')),
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  name TEXT,
  category TEXT NOT NULL,
  city TEXT NOT NULL,
  run_id INTEGER,
  seq INTEGER,
  excluded_at TEXT NOT NULL,
  name_expires_at TEXT,
  reasons TEXT NOT NULL DEFAULT '[]',
  dismissed_at TEXT,
  details TEXT NOT NULL DEFAULT '{}',
  search_area TEXT,
  UNIQUE (mode, source, source_id)
);
CREATE INDEX IF NOT EXISTS excluded_run ON excluded_businesses(run_id, seq);

-- Дополнительные ключи той же точки, если ссылка выдачи и карточки различаются.
CREATE TABLE IF NOT EXISTS business_aliases (
  mode TEXT NOT NULL,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  PRIMARY KEY (mode, source, source_id)
);
CREATE INDEX IF NOT EXISTS business_alias_owner ON business_aliases(business_id);
CREATE TABLE IF NOT EXISTS excluded_aliases (
  mode TEXT NOT NULL,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  excluded_id INTEGER NOT NULL REFERENCES excluded_businesses(id) ON DELETE CASCADE,
  PRIMARY KEY (mode, source, source_id)
);
CREATE INDEX IF NOT EXISTS excluded_alias_owner ON excluded_aliases(excluded_id);

CREATE TABLE IF NOT EXISTS worker_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  worker_id TEXT,
  pid INTEGER,
  heartbeat_at TEXT,
  started_at TEXT
);
`;

let instance: DatabaseSync | null = null;

export function dbPath(): string {
  return process.env.LEADFIND_DB ?? path.join(/* turbopackIgnore: true */ process.cwd(), "data", "leadfind.db");
}

export function openDb(file = dbPath()): DatabaseSync {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.function("leadfind_location_allowed", { deterministic: true }, (city, address) => Number(!isExcludedSearchLocation({
    city: typeof city === "string" ? city : null, address: typeof address === "string" ? address : null,
  })));
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  // Web и worker могут стартовать одновременно: изменения схемы сериализованы.
  let migrating = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    migrating = true;
    db.exec(SCHEMA);
    migrate(db);
    db.exec("COMMIT");
  } catch (e) {
    if (migrating) db.exec("ROLLBACK");
    db.close();
    throw e;
  }
  return db;
}

/** Добавление колонок в существующую базу (SQLite не умеет ADD COLUMN IF NOT EXISTS). */
function migrate(db: DatabaseSync) {
  const ensure = (table: string, column: string, def: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (cols.some((c) => c.name === column)) return false;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
    return true;
  };
  ensure("tg_leads", "author_user_id", "TEXT");
  ensure("tg_leads", "author_name", "TEXT");
  ensure("tg_leads", "review", "TEXT CHECK(review IN ('lead','spam'))");
  ensure("tg_source_samples", "edited_at", "TEXT");
  for (const [column, definition] of Object.entries({
    participants_count: "INTEGER",
    history_ready: "INTEGER NOT NULL DEFAULT 0",
    history_synced_at: "REAL NOT NULL DEFAULT 0",
    selection_state: "TEXT NOT NULL DEFAULT 'pending'",
    selection_reason: "TEXT",
    selection_manual: "INTEGER NOT NULL DEFAULT 0",
    selection_account_id: "INTEGER",
    observed_seconds: "REAL NOT NULL DEFAULT 0",
    observation_tick_at: "REAL NOT NULL DEFAULT 0",
    evaluated_at: "REAL NOT NULL DEFAULT 0",
    quality_metrics: "TEXT",
    sample_cursor: "INTEGER NOT NULL DEFAULT 0",
    sample_ready: "INTEGER NOT NULL DEFAULT 0",
    sample_stream_id: "TEXT",
    backfill_cursor: "INTEGER",
  })) ensure("tg_sources", column, definition);
  db.exec(`UPDATE tg_sources SET selection_manual=1,selection_state='manual',
    selection_reason=CASE state WHEN 'excluded' THEN 'Исключён вручную' ELSE 'Приостановлен вручную' END
    WHERE state IN ('paused','excluded') AND selection_state='pending' AND selection_reason IS NULL`);
  retireSourcePercentages(db);
  ensure("runs", "waiting_since", "TEXT");
  ensure("runs", "resume_requested_at", "TEXT");
  ensure("runs", "action_kind", "TEXT");
  ensure("runs", "archived_at", "TEXT");
  ensure("businesses", "details_compacted_at", "TEXT");
  ensure("worker_state", "browser_open", "INTEGER NOT NULL DEFAULT 0");
  ensure("worker_state", "browser_note", "TEXT");
  ensure("excluded_businesses", "reasons", "TEXT NOT NULL DEFAULT '[]'");
  ensure("excluded_businesses", "dismissed_at", "TEXT");
  ensure("excluded_businesses", "archived_at", "TEXT");
  ensure("excluded_businesses", "details", "TEXT NOT NULL DEFAULT '{}'");
  const exclusionNameAdded = ensure("excluded_businesses", "norm_name", "TEXT NOT NULL DEFAULT ''");
  const businessSearchAdded = ensure("businesses", "search_name", "TEXT NOT NULL DEFAULT ''");
  const excludedSearchAdded = ensure("excluded_businesses", "search_name", "TEXT NOT NULL DEFAULT ''");
  ensure("excluded_businesses", "norm_phone", "TEXT NOT NULL DEFAULT ''");
  ensure("excluded_businesses", "norm_address", "TEXT NOT NULL DEFAULT ''");
  const businessLocationsAdded = ensure("businesses", "search_area", "TEXT");
  const excludedLocationsAdded = ensure("excluded_businesses", "search_area", "TEXT");
  if (businessLocationsAdded || excludedLocationsAdded) {
    // Сохраняем прежний регион, затем исправляем города без новых сетевых запросов.
    db.exec("UPDATE businesses SET search_area = city WHERE search_area IS NULL; UPDATE excluded_businesses SET search_area = city WHERE search_area IS NULL");
    const businesses = db.prepare("SELECT id, city, address FROM businesses").all() as { id: number; city: string; address: string | null }[];
    const updateBusiness = db.prepare("UPDATE businesses SET city = ? WHERE id = ?");
    for (const b of businesses) {
      const city = businessCity(b.address, b.city);
      if (city !== b.city) updateBusiness.run(city, b.id);
    }
    const exclusions = db.prepare("SELECT id, city, details FROM excluded_businesses").all() as { id: number; city: string; details: string }[];
    const updateExclusion = db.prepare("UPDATE excluded_businesses SET city = ? WHERE id = ?");
    for (const e of exclusions) {
      let address: string | null = null;
      try {
        const details = JSON.parse(e.details);
        if (typeof details?.address === "string") address = details.address;
      } catch { /* У старых отметок адрес может отсутствовать. */ }
      const city = businessCity(address, e.city);
      if (city !== e.city) updateExclusion.run(city, e.id);
    }
  }
  if (exclusionNameAdded || businessSearchAdded || excludedSearchAdded || !db.prepare("SELECT 1 FROM app_meta WHERE key = 'identity_ua_v1'").get()) {
    const businesses = db.prepare("SELECT id,name,phone,address,norm_name,norm_phone,norm_address,search_name FROM businesses").all() as { id: number; name: string | null; phone: string | null; address: string | null; norm_name: string | null; norm_phone: string | null; norm_address: string | null; search_name: string }[];
    const update = db.prepare("UPDATE businesses SET norm_name=?, norm_phone=?, norm_address=?,search_name=? WHERE id=?");
    for (const b of businesses) update.run(normName(b.name) || b.norm_name || "", normPhone(b.phone) || b.norm_phone || "", normAddress(b.address) || normAddress(b.norm_address), b.name?.toLocaleLowerCase() ?? b.search_name ?? "", b.id);
    const exclusions = db.prepare("SELECT id,name,details,norm_name,norm_phone,norm_address,search_name FROM excluded_businesses").all() as { id: number; name: string | null; details: string; norm_name: string; norm_phone: string; norm_address: string; search_name: string }[];
    const updateExclusion = db.prepare("UPDATE excluded_businesses SET norm_name=?, norm_phone=?, norm_address=?,search_name=? WHERE id=?");
    for (const e of exclusions) {
      let details: { phone?: string; address?: string } = {};
      try { details = JSON.parse(e.details ?? '{}') ?? {}; } catch { /* Старые причины не угадываем. */ }
      updateExclusion.run(normName(e.name) || e.norm_name, normPhone(details.phone) || e.norm_phone, normAddress(details.address) || normAddress(e.norm_address), e.name?.toLocaleLowerCase() ?? e.search_name ?? "", e.id);
    }
    db.prepare("INSERT OR REPLACE INTO app_meta(key,value) VALUES('identity_ua_v1','1')").run();
  }
  // Однократный перенос старых отметок, у которых ещё есть исторический запуск.
  // INSERT OR IGNORE оставляет уже сохранённые снимки неизменными.
  db.exec(`INSERT OR IGNORE INTO run_history(run_id,seq,outcome,website_verdict,reasons,is_new_business,checked_at,name,category,city,excluded_id)
    SELECT e.run_id,e.seq,'excluded',NULL,e.reasons,0,e.excluded_at,e.name,e.category,e.city,e.id
    FROM excluded_businesses e JOIN runs r ON r.id=e.run_id WHERE e.seq IS NOT NULL;
    CREATE INDEX IF NOT EXISTS excluded_identity_addr ON excluded_businesses(mode,norm_address);
    CREATE INDEX IF NOT EXISTS excluded_identity_phone ON excluded_businesses(mode,norm_phone,norm_name);
    CREATE INDEX IF NOT EXISTS excluded_identity_name ON excluded_businesses(mode,norm_name);
    CREATE INDEX IF NOT EXISTS biz_name ON businesses(mode,norm_name);`);
  // Индексы зависят от колонок миграций, поэтому создаются после ensure.
  db.exec(`
    CREATE INDEX IF NOT EXISTS items_run_outcome ON run_items(run_id, outcome);
    CREATE INDEX IF NOT EXISTS items_run_seq ON run_items(run_id, seq);
    CREATE INDEX IF NOT EXISTS items_latest ON run_items(business_id, id DESC) WHERE outcome <> 'skipped';
    CREATE INDEX IF NOT EXISTS excluded_pending ON excluded_businesses(mode, excluded_at DESC, id DESC) WHERE dismissed_at IS NULL;
    CREATE INDEX IF NOT EXISTS events_biz ON lead_events(business_id, id);
    CREATE INDEX IF NOT EXISTS tg_samples_expiry ON tg_source_samples(published_at);
    CREATE INDEX IF NOT EXISTS tg_leads_status_kind_id ON tg_leads(status,kind,id DESC);
    CREATE INDEX IF NOT EXISTS tg_leads_source_new ON tg_leads(source_username) WHERE status='new';
    CREATE INDEX IF NOT EXISTS tg_leads_author_new ON tg_leads(author_user_id) WHERE status='new' AND author_user_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS tg_discovery_expiry ON tg_discovery_runs(finished_at);
  `);
}

export function getDb(): DatabaseSync {
  if (!instance) instance = openDb();
  return instance;
}

/** Только для тестов: подменить соединение (например, :memory:). */
export function setDb(db: DatabaseSync | null) {
  instance = db;
}

export function now(): string {
  return new Date().toISOString();
}

export function tx<T>(fn: () => T): T {
  const db = getDb();
  const depth = transactionDepth.get(db) ?? 0;
  const savepoint = `leadfind_tx_${depth}`;
  db.exec(depth ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
  transactionDepth.set(db, depth + 1);
  try {
    const r = fn();
    db.exec(depth ? `RELEASE ${savepoint}` : "COMMIT");
    return r;
  } catch (e) {
    db.exec(depth ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK");
    throw e;
  } finally {
    transactionDepth.set(db, depth);
  }
}

const transactionDepth = new WeakMap<DatabaseSync, number>();
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
const MAX_STATEMENTS = 128;

/** Кэшируем план SQL, а не данные: изменения другого процесса видны сразу. */
function prepare(sql: string): StatementSync {
  const db = getDb();
  let cache = statements.get(db);
  if (!cache) statements.set(db, (cache = new Map()));
  const hit = cache.get(sql);
  if (hit) {
    cache.delete(sql);
    cache.set(sql, hit);
    return hit;
  }
  const statement = db.prepare(sql);
  if (cache.size >= MAX_STATEMENTS) cache.delete(cache.keys().next().value!);
  cache.set(sql, statement);
  return statement;
}

export type Row = Record<string, unknown>;

export function all<T = Row>(sql: string, ...params: SqlParam[]): T[] {
  return prepare(sql).all(...params) as T[];
}
export function one<T = Row>(sql: string, ...params: SqlParam[]): T | undefined {
  return prepare(sql).get(...params) as T | undefined;
}
export function run(sql: string, ...params: SqlParam[]) {
  return prepare(sql).run(...params);
}

export type SqlParam = string | number | bigint | null | Uint8Array;
