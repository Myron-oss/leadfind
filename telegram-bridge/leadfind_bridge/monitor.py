"""Opt-in чтение источников. Не вызывает AI, не вступает в чаты и не пишет в Telegram."""
from __future__ import annotations

import asyncio
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional

from telethon import errors

from .models import iso, utcnow
from .tg_ops import SESSION_ERRORS

USERNAME = re.compile(r"^[a-zA-Z][a-zA-Z0-9_]{3,31}$")
RESOLVE_INTERVAL = 10
RESOLVE_DAILY_LIMIT = 100
CACHE_S = 86400
POLL_S = 300
HISTORY_INTERVAL = 3
PUBLIC_LIMIT = 10


class Monitor:
    def __init__(self, store, core, *, clock=time.time):
        self.store, self.core, self.clock = store, core, clock
        self._lock: Optional[asyncio.Lock] = None

    @property
    def account_id(self):
        return self.store.account_id

    def config(self):
        aid = self.account_id
        if aid is None:
            return None
        existing = self.store._one("SELECT * FROM mon_config WHERE account_id=?", aid)
        if existing is not None:
            return existing
        self.store._db.execute("INSERT OR IGNORE INTO mon_config(account_id) VALUES(?)", (aid,))
        return self.store._one("SELECT * FROM mon_config WHERE account_id=?", aid)

    def configure(self, enabled: bool, window_hours: int, usernames):
        if len(usernames) > 500 or not 1 <= window_hours <= 720:
            raise ValueError("invalid_config")
        names = list(dict.fromkeys(u.lower() for u in usernames))
        if any(not USERNAME.fullmatch(u) for u in names):
            raise ValueError("invalid_username")
        c = self.config()
        if c is None:
            return
        with self.store.tx() as db:
            previously_enabled = {r['username'] for r in self.sources() if r['enabled']}
            if c['enabled'] != int(enabled) or c['window_hours'] != window_hours:
                db.execute("UPDATE mon_config SET enabled=?,window_hours=? WHERE account_id=?", (int(enabled), window_hours, self.account_id))
            if window_hours > c['window_hours']:
                db.execute("UPDATE mon_sources SET sync_id=0,page_offset=0,page_max=0,next_poll=0,history_ready=0 WHERE account_id=?", (self.account_id,))
            if names:
                placeholders = ','.join('?' for _ in names)
                db.execute(f"UPDATE mon_sources SET enabled=0 WHERE account_id=? AND enabled=1 AND username NOT IN ({placeholders})", (self.account_id, *names))
            else:
                db.execute("UPDATE mon_sources SET enabled=0 WHERE account_id=? AND enabled=1", (self.account_id,))
            for priority, name in enumerate(names):
                db.execute("""INSERT INTO mon_sources(account_id,username,enabled,priority) VALUES(?,?,1,?)
                              ON CONFLICT(account_id,username) DO UPDATE SET enabled=1,priority=excluded.priority
                              WHERE mon_sources.enabled<>1 OR mon_sources.priority<>excluded.priority""", (self.account_id, name, priority))
                if name not in previously_enabled or (enabled and not c['enabled']):
                    db.execute("UPDATE mon_sources SET history_ready=0,next_poll=0,page_offset=0,page_max=0 WHERE account_id=? AND username=?", (self.account_id, name))
        self.refresh_allowlist()
        self.purge()

    def refresh_allowlist(self):
        c = self.config()
        gw = self.core.gateway
        if gw is not None:
            gw.monitor_chat_ids = {r['chat_id'] for r in self.sources() if r['enabled'] and r['mode'] == 'member' and r['chat_id'] is not None} if c and c['enabled'] else set()

    def sources(self):
        return self.store._all("SELECT * FROM mon_sources WHERE account_id=? ORDER BY priority,username", self.account_id)

    def status(self):
        c = self.config()
        rows = self.sources()
        public = [r['username'] for r in rows if r['enabled'] and r['mode'] == 'public_not_member'][:PUBLIC_LIMIT]
        return {"accountId": self.account_id, "streamId": c['stream_id'] if c else None, "sourceStatsVersion": 1, "windowHours": c['window_hours'] if c else 0, "lastSeq": c['seq'] if c else 0, "enabled": bool(c and c['enabled']), "online": self.core.online,
                "retryAt": c['retry_at'] if c else 0,
                "sources": [{"username": r['username'], "enabled": bool(r['enabled']), "chatId": r['chat_id'], "title": r['title'],
                             "mode": r['mode'], "reason": 'public_limit' if r['enabled'] and r['mode'] == 'public_not_member' and r['username'] not in public else r['reason'],
                             "checkedAt": r['checked_at'], "participantsCount": r['participants_count'],
                             "historyReady": bool(r['history_ready']), "historySyncedAt": r['history_synced_at']} for r in rows]}

    def request_check(self, username):
        username = username.lower()
        if not USERNAME.fullmatch(username):
            raise ValueError("invalid_username")
        c = self.config()
        if c is None:
            return
        if len(self.sources()) >= 500 and not self.store._one("SELECT 1 FROM mon_sources WHERE account_id=? AND username=?", self.account_id, username):
            raise ValueError("source_limit")
        # Свежий результат — из кеша, даже при ручном повторе. Флаг enabled не меняется.
        self.store._db.execute("INSERT OR IGNORE INTO mon_sources(account_id,username) VALUES(?,?)", (self.account_id, username))
        self.store._db.execute("UPDATE mon_sources SET check_pending=1 WHERE account_id=? AND username=? AND checked_at<=?", (self.account_id, username, self.clock()-CACHE_S))

    async def on_connected(self):
        self.store._db.execute("UPDATE mon_sources SET next_poll=0,page_offset=0,page_max=0,history_ready=0 WHERE account_id=?", (self.account_id,))
        self.refresh_allowlist()

    def purge(self):
        for c in self.store._all("SELECT * FROM mon_config"):
            cutoff = iso(datetime.fromtimestamp(self.clock(), timezone.utc) - timedelta(hours=c['window_hours']))
            self.store._db.execute("DELETE FROM mon_messages WHERE account_id=? AND published_at<?", (c['account_id'], cutoff))

    async def handle_message(self, message, edited=False):
        c = self.config()
        if not c or not c['enabled'] or not self.core.online:
            return
        source = self.store._one("SELECT * FROM mon_sources WHERE account_id=? AND chat_id=? AND enabled=1 AND mode='member'", self.account_id, message['chatId'])
        if source:
            self.ingest(source, message)

    def ingest(self, source, m):
        self.ingest_many(source, [m])

    def ingest_many(self, source, messages):
        """Одна страница истории — одна транзакция; seq и сообщения фиксируются вместе."""
        if not messages or not source or not source['enabled']:
            return
        with self.store.tx() as db:
            c = self.config()
            if not c or not c['enabled']:
                return
            aid, seq = c['account_id'], c['seq']
            for m in messages:
                cutoff = datetime.fromtimestamp(self.clock(), timezone.utc) - timedelta(hours=c['window_hours'])
                if m['chatId'] != source['chat_id'] or m['date'] < cutoff:
                    continue
                values = (m['text'][:16384], iso(m['date']), iso(m.get('editDate')), m.get('authorUsername'), m.get('authorId'), m.get('authorName'))
                old = self.store._one("SELECT * FROM mon_messages WHERE account_id=? AND chat_id=? AND message_id=?", aid, m['chatId'], m['messageId'])
                if old:
                    if old['edited_at'] and (not values[2] or old['edited_at'] > values[2]):
                        continue
                    if (old['text'], old['published_at'], old['edited_at'], old['author_username'], old['author_id'], old['author_name']) == values:
                        continue
                seq += 1
                db.execute("""INSERT INTO mon_messages(account_id,chat_id,message_id,seq,username,text,published_at,edited_at,author_username,author_id,author_name)
                              VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,chat_id,message_id) DO UPDATE SET
                              seq=excluded.seq,username=excluded.username,text=excluded.text,published_at=excluded.published_at,
                              edited_at=excluded.edited_at,author_username=excluded.author_username,author_id=excluded.author_id,author_name=excluded.author_name""",
                           (aid, m['chatId'], m['messageId'], seq, source['username'], *values))
            if seq != c['seq']:
                db.execute("UPDATE mon_config SET seq=? WHERE account_id=?", (seq, aid))

    def messages(self, after, limit, source=None):
        self.purge()
        c = self.config()
        if source is not None:
            rows = self.store._all("SELECT * FROM mon_messages WHERE account_id=? AND username=? AND seq>? ORDER BY seq LIMIT ?", self.account_id, source, after, limit)
        else:
            rows = self.store._all("SELECT * FROM mon_messages WHERE account_id=? AND seq>? ORDER BY seq LIMIT ?", self.account_id, after, limit)
        return {"accountId": self.account_id, "streamId": c['stream_id'] if c else None, "items": [{"seq": r['seq'], "chatId": str(r['chat_id']), "messageId": r['message_id'],
                "sourceUsername": r['username'], "text": r['text'], "publishedAt": r['published_at'],
                "editedAt": r['edited_at'], "authorUsername": r['author_username'], "authorId": r['author_id'], "authorName": r['author_name']} for r in rows],
                "nextCursor": rows[-1]['seq'] if rows else max(after, c['seq'] if c else 0)}

    async def tick(self):
        if self._lock is None:
            self._lock = asyncio.Lock()
        async with self._lock:
            c = self.config()
            if not c or not self.core.online or self.core.gateway is None:
                return
            now = self.clock()
            if c['retry_at'] > now:
                return
            aid, gw = self.account_id, self.core.gateway
            day = datetime.fromtimestamp(now, timezone.utc).date().isoformat()
            if c['resolve_day'] != day:
                self.store._db.execute("UPDATE mon_config SET resolve_day=?,resolve_count=0 WHERE account_id=?", (day, aid))
                c = self.config()
            pending = next((r for r in self.sources() if r['checked_at'] <= now-CACHE_S and (r['check_pending'] or (c['enabled'] and r['enabled']))), None)
            try:
                if pending and now-c['last_resolve'] >= RESOLVE_INTERVAL and c['resolve_count'] < RESOLVE_DAILY_LIMIT:
                    self.store._db.execute("UPDATE mon_config SET last_resolve=?,resolve_count=resolve_count+1 WHERE account_id=?", (now, aid))
                    result = await gw.resolve_monitor_source(pending['username'])
                    if aid != self.account_id:
                        return
                    self.store._db.execute("""UPDATE mon_sources SET sync_id=CASE WHEN chat_id=? THEN sync_id ELSE 0 END,
                                              page_offset=0,page_max=0,chat_id=?,access_hash=?,title=?,mode=?,reason=NULL,checked_at=?,next_poll=0,check_pending=0,
                                              participants_count=?,history_ready=0
                                              WHERE account_id=? AND username=?""",
                                           (result['chatId'], result['chatId'], result['accessHash'], result['title'], result['mode'], now, result.get('participantsCount'), aid, pending['username']))
                    self.refresh_allowlist()
                    return
                if not c['enabled'] or now-c['last_history'] < HISTORY_INTERVAL:
                    return
                rows = [r for r in self.sources() if r['enabled'] and r['mode'] in ('member', 'public_not_member')]
                allowed = set([r['username'] for r in rows if r['mode'] == 'public_not_member'][:PUBLIC_LIMIT])
                source = next(iter(sorted((r for r in rows if r['next_poll'] <= now and (r['mode'] == 'member' or r['username'] in allowed)), key=lambda r: r['next_poll'])), None)
                if source is None:
                    return
                self.store._db.execute("UPDATE mon_config SET last_history=? WHERE account_id=?", (now, aid))
                pending = source
                page = await gw.fetch_monitor_history(source, offset_id=source['page_offset'], limit=100)
                if aid != self.account_id:
                    return
                # Конфигурация могла поменяться во время запроса.
                fresh = self.store._one("SELECT * FROM mon_sources WHERE account_id=? AND username=?", aid, source['username'])
                self.ingest_many(fresh, page)
                cutoff = datetime.fromtimestamp(now, timezone.utc) - timedelta(hours=c['window_hours'])
                done = len(page) < 100 or any(m['messageId'] <= source['sync_id'] or m['date'] < cutoff for m in page)
                maximum = max([source['page_max'], source['sync_id']] + [m['messageId'] for m in page])
                offset = min([m['messageId'] for m in page], default=0)
                self.store._db.execute("UPDATE mon_sources SET sync_id=?,page_offset=?,page_max=?,next_poll=?,reason=NULL,history_ready=?,history_synced_at=? WHERE account_id=? AND username=?",
                                       (maximum if done else source['sync_id'], 0 if done else offset, 0 if done else maximum, now+POLL_S if done or source['mode'] == 'public_not_member' else now+HISTORY_INTERVAL,
                                        int(done), now if done else source['history_synced_at'], aid, source['username']))
            except errors.FloodWaitError as exc:
                self.store._db.execute("UPDATE mon_config SET retry_at=? WHERE account_id=?", (now+max(1, exc.seconds)+1, aid))
            except SESSION_ERRORS as exc:
                if self.core.ops.on_session_invalid:
                    self.core.ops.on_session_invalid(type(exc).__name__)
            except (errors.UsernameInvalidError, errors.UsernameNotOccupiedError, errors.ChannelPrivateError, ValueError) as exc:
                if pending:
                    self.store._db.execute("UPDATE mon_sources SET mode='unavailable',reason=?,checked_at=?,check_pending=0 WHERE account_id=? AND username=?", (type(exc).__name__, now, aid, pending['username']))
                    self.refresh_allowlist()
            except Exception as exc:
                # Техническая ошибка не превращается в «канала нет». Повтор с backoff, без текста сообщений.
                self.store._db.execute("UPDATE mon_config SET retry_at=? WHERE account_id=?", (now+60, aid))
                if pending:
                    self.store._db.execute("UPDATE mon_sources SET reason=? WHERE account_id=? AND username=?", (type(exc).__name__, aid, pending['username']))
            self.purge()

    async def run(self):
        while True:
            self.purge()
            await self.tick()
            await asyncio.sleep(1)
