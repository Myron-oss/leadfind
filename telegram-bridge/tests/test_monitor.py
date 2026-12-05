from __future__ import annotations

import asyncio
import sqlite3
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from telethon import errors
from telethon.tl import functions, types

from leadfind_bridge.gateway import ForbiddenTelegramRequest, TelethonGateway
from leadfind_bridge.models import AccountInfo
from leadfind_bridge.monitor import Monitor, RESOLVE_DAILY_LIMIT
from leadfind_bridge.storage import Store, SCHEMA, MIGRATIONS
from .fakes import FakeGateway
from .test_api_and_safety import make_client, AUTH

NOW = 1800000000.0
CHAT = -1000000000012


def message(mid=1, text='Нужен сайт', *, hours=0, edit=None, chat=CHAT, author='alice'):
    return dict(chatId=chat, messageId=mid, text=text, date=datetime.fromtimestamp(NOW, timezone.utc)-timedelta(hours=hours), editDate=edit, authorUsername=author)


class MonitorGateway(FakeGateway):
    def __init__(self):
        super().__init__()
        self.resolve_calls = []
        self.history_calls = []
        self.channels = {'orders_test': dict(chatId=CHAT, accessHash=999, title='Заказы', mode='member')}
        self.messages = []
        self.resolve_error = None
        self.history_error = None

    async def resolve_monitor_source(self, username):
        self.resolve_calls.append(username)
        if self.resolve_error:
            raise self.resolve_error
        return self.channels[username]

    async def fetch_monitor_history(self, source, *, offset_id=0, limit=100):
        self.history_calls.append((source['username'], offset_id))
        if self.history_error:
            raise self.history_error
        return sorted([m for m in self.messages if not offset_id or m['messageId']<offset_id], key=lambda m:-m['messageId'])[:limit]


@pytest.fixture
def monitor(tmp_path):
    store=Store(tmp_path/'bridge.db')
    store.set_account(AccountInfo(1000,'Owner'))
    gw=MonitorGateway()
    clock=[NOW]
    core=SimpleNamespace(gateway=gw, online=True, ops=SimpleNamespace(on_session_invalid=lambda _:None))
    mon=Monitor(store,core,clock=lambda:clock[0])
    mon.configure(True,72,['orders_test'])
    yield mon,gw,store,clock
    store.close()


def test_events_duplicates_edits_cursor_window_and_allowlist(monitor):
    mon,gw,store,clock=monitor
    async def go():
        await mon.tick()
        assert gw.monitor_chat_ids=={CHAT}
        await mon.handle_message(message())
        await mon.handle_message(message())
        await mon.handle_message(message(2,hours=73))
        await mon.handle_message(message(3,chat=-1000000000099))
        first=mon.messages(0,100)
        assert len(first['items'])==1 and first['nextCursor']==1
        edit=datetime.fromtimestamp(NOW+10,timezone.utc)
        await mon.handle_message(message(text='Нужен лендинг',edit=edit))
        await mon.handle_message(message(text='Старый текст'))
        changes=mon.messages(first['nextCursor'],100)
        assert len(changes['items'])==1 and changes['items'][0]['text']=='Нужен лендинг'
        assert changes['items'][0]['seq']==2
        assert 'accessHash' not in str(changes) and '999' not in str(changes)
        # Удаление текста при правке не оставляет прежний заказ.
        await mon.handle_message(message(text='',edit=edit+timedelta(seconds=1)))
        assert mon.messages(2,100)['items'][0]['text']==''
        mon.configure(False,72,['orders_test'])
        await mon.handle_message(message(4))
        assert gw.monitor_chat_ids==set()
        assert len(mon.messages(0,100)['items'])==1
    asyncio.run(go())


def test_reconnect_pagination_and_edit_refresh_without_gaps(monitor):
    mon,gw,store,clock=monitor
    async def go():
        await mon.tick()
        gw.messages=[message(mid=i) for i in range(1,251)]
        for _ in range(3):
            clock[0]+=3
            await mon.tick()
        assert len(mon.messages(0,500)['items'])==250
        assert gw.history_calls==[('orders_test',0),('orders_test',151),('orders_test',51)]
        # Событие от нового сообщения не сдвигает курсор догона истории.
        await mon.handle_message(message(260))
        gw.messages += [message(mid=i) for i in range(251,261)]
        gw.messages[-1]=message(260,text='Изменённый заказ',edit=datetime.fromtimestamp(NOW+20,timezone.utc))
        await mon.on_connected()
        clock[0]+=3
        await mon.tick()
        rows=mon.messages(0,500)['items']
        assert len(rows)==260
        assert next(m for m in rows if m['messageId']==260)['text']=='Изменённый заказ'
    asyncio.run(go())


def test_resolve_throttle_cache_daily_limit_and_manual_checks(monitor):
    mon,gw,store,clock=monitor
    async def go():
        gw.channels['second_test']={**gw.channels['orders_test'],'chatId':CHAT-1}
        mon.configure(True,72,['orders_test','second_test'])
        await mon.tick()
        await mon.tick()
        assert len(gw.resolve_calls)==1
        clock[0]+=10
        await mon.tick()
        assert len(gw.resolve_calls)==2
        mon.request_check('orders_test')
        clock[0]+=10
        await mon.tick()
        assert len(gw.resolve_calls)==2
        mon.request_check('third_test')
        store._db.execute('UPDATE mon_config SET resolve_count=?',(RESOLVE_DAILY_LIMIT,))
        await mon.tick()
        assert len(gw.resolve_calls)==2
        # Отключённые/исключённые источники не продолжают фоновую проверку.
        mon.configure(False,72,[])
        clock[0]+=86400
        store._db.execute('UPDATE mon_sources SET check_pending=0')
        await mon.tick()
        assert len(gw.resolve_calls)==2
    asyncio.run(go())


def test_flood_wait_is_persisted_and_respected_after_restart(monitor):
    mon,gw,store,clock=monitor
    async def go():
        gw.resolve_error=errors.FloodWaitError(None,120)
        await mon.tick()
        assert mon.status()['retryAt']==NOW+121
        clock[0]+=120
        restarted=Monitor(store,mon.core,clock=lambda:clock[0])
        await restarted.tick()
        assert len(gw.resolve_calls)==1
        clock[0]+=2
        gw.resolve_error=None
        await restarted.tick()
        assert len(gw.resolve_calls)==2
    asyncio.run(go())


@pytest.mark.parametrize('exc',[errors.UsernameInvalidError(None),errors.UsernameNotOccupiedError(None),errors.ChannelPrivateError(None)])
def test_unavailable_is_not_retried_until_cache_expires(monitor,exc):
    mon,gw,store,clock=monitor
    async def go():
        gw.resolve_error=exc
        await mon.tick()
        row=mon.status()['sources'][0]
        assert row['mode']=='unavailable' and row['reason']==type(exc).__name__
        clock[0]+=20
        mon.request_check('orders_test')
        await mon.tick()
        assert len(gw.resolve_calls)==1
    asyncio.run(go())


def test_public_poll_limit_intervals_and_history_private_error(monitor):
    mon,gw,store,clock=monitor
    async def go():
        names=[f'public_{i:02d}' for i in range(11)]
        mon.configure(True,72,names)
        for i,name in enumerate(names):
            store._db.execute("UPDATE mon_sources SET mode='public_not_member',chat_id=?,access_hash=1,checked_at=? WHERE username=?",(CHAT-i,NOW,name))
        for _ in range(11):
            await mon.tick(); clock[0]+=3
        assert len(gw.history_calls)==10
        assert mon.status()['sources'][-1]['reason']=='public_limit'
        assert not gw.monitor_chat_ids
        clock[0]+=300
        gw.history_error=errors.ChannelPrivateError(None)
        await mon.tick()
        assert any(r['mode']=='unavailable' for r in mon.status()['sources'])
    asyncio.run(go())


def test_account_isolation_cleanup_and_reenable(monitor):
    mon,gw,store,clock=monitor
    async def go():
        await mon.tick()
        await mon.handle_message(message())
        store.set_account(AccountInfo(2000,'Other'))
        await mon.on_connected()
        assert mon.messages(0,100)['items']==[] and not gw.monitor_chat_ids
        clock[0]+=73*3600
        mon.purge()
        store.set_account(AccountInfo(1000,'Owner'))
        assert mon.messages(0,100)['items']==[]
        assert mon.messages(0,100)['nextCursor']==1  # seq не возвращается к нулю после очистки
        store.purge_all_conversations()
        assert mon.sources()==[]
    asyncio.run(go())


def test_migration_v2_to_v3_preserves_private_dialogs(tmp_path):
    path=tmp_path/'old.db'
    db=sqlite3.connect(str(path))
    db.executescript(SCHEMA+MIGRATIONS[2])
    db.execute("INSERT INTO meta VALUES('schema_version','2')")
    db.execute("INSERT INTO dialogs(account_id,peer_id,access_hash,business_id,state_at,created_at,updated_at) VALUES(1,2,3,4,'x','x','x')")
    db.commit();db.close()
    store=Store(path)
    assert store.schema_version==max(MIGRATIONS)
    assert store._one('SELECT business_id FROM dialogs')['business_id']==4
    assert store._all('SELECT * FROM mon_messages')==[]
    store.close()


def test_repeated_configuration_preserves_history_and_does_not_rewrite_rows(monitor):
    mon, gw, store, clock = monitor
    store._db.execute("UPDATE mon_sources SET history_ready=1,history_synced_at=?,sync_id=42", (NOW,))
    before = store._db.total_changes
    for _ in range(50):
        mon.configure(True, 72, ['orders_test'])
    assert store._db.total_changes == before
    assert mon.sources()[0]['history_ready'] == 1
    assert mon.sources()[0]['sync_id'] == 42
    mon.configure(True, 168, ['orders_test'])
    assert mon.sources()[0]['history_ready'] == 0
    mon.configure(True, 168, [])
    assert not mon.sources()[0]['enabled']
    mon.configure(True, 168, ['orders_test'])
    assert mon.sources()[0]['enabled']


def test_reading_existing_monitor_config_does_not_issue_insert(monitor):
    mon, gw, store, clock = monitor
    commands = []
    store._db.set_trace_callback(commands.append)
    for _ in range(10):
        mon.status()
    store._db.set_trace_callback(None)
    assert not any(q.startswith(('INSERT', 'UPDATE', 'DELETE')) for q in commands)


def test_history_page_is_one_transaction_and_replay_does_not_change_cursor(monitor):
    mon, gw, store, clock = monitor
    gw.messages = [message(i) for i in range(1, 101)]
    async def go():
        await mon.tick()  # resolve source
        commands = []
        store._db.set_trace_callback(commands.append)
        await mon.tick()  # one page, no network await inside the write transaction
        store._db.set_trace_callback(None)
        assert commands.count('BEGIN IMMEDIATE') == 1
        assert mon.config()['seq'] == 100
        packet = mon.messages(0, 100)
        assert len(packet['items']) == 100 and packet['nextCursor'] == 100
        before = store._db.total_changes
        mon.ingest_many(mon.sources()[0], gw.messages)
        assert store._db.total_changes == before
        assert mon.config()['seq'] == 100
    asyncio.run(go())


def test_batch_rollback_restores_messages_and_seq(monitor):
    mon, gw, store, clock = monitor
    store._db.execute("UPDATE mon_sources SET chat_id=?", (CHAT,))
    store._db.execute("CREATE TRIGGER fail_monitor_batch BEFORE INSERT ON mon_messages WHEN NEW.message_id=2 BEGIN SELECT RAISE(ABORT,'test failure'); END")
    with pytest.raises(sqlite3.IntegrityError, match='test failure'):
        mon.ingest_many(mon.sources()[0], [message(1), message(2)])
    assert mon.config()['seq'] == 0
    assert mon.messages(0, 100)['items'] == []
    store._db.execute('DROP TRIGGER fail_monitor_batch')
    mon.ingest_many(mon.sources()[0], [message(1), message(2)])
    assert mon.config()['seq'] == 2


def test_v4_index_migration_preserves_messages_cursor_and_private_dialogs(tmp_path):
    path = tmp_path/'v4.db'
    db = sqlite3.connect(str(path))
    db.executescript(SCHEMA + ''.join(MIGRATIONS[v] for v in (2, 3, 4)))
    db.execute("INSERT INTO meta VALUES('schema_version','4')")
    db.execute("INSERT INTO mon_config(account_id,seq) VALUES(1000,42)")
    db.execute("INSERT INTO mon_messages(account_id,chat_id,message_id,seq,username,text,published_at) VALUES(1000,-100012,7,42,'orders_test','text','2026-12-04')")
    db.execute("INSERT INTO dialogs(account_id,peer_id,access_hash,business_id,state_at,created_at,updated_at) VALUES(1000,2,3,4,'x','x','x')")
    db.commit(); db.close()
    store = Store(path)
    assert store.schema_version == max(MIGRATIONS)
    assert store._one('SELECT seq FROM mon_config')['seq'] == 42
    assert store._one('SELECT text FROM mon_messages')['text'] == 'text'
    assert store._one('SELECT business_id FROM dialogs')['business_id'] == 4
    plan = lambda sql, args: ' '.join(r['detail'] for r in store._all('EXPLAIN QUERY PLAN ' + sql, *args))
    assert 'mon_source_feed' in plan('SELECT * FROM mon_messages WHERE account_id=? AND username=? AND seq>? ORDER BY seq LIMIT ?', (1000, 'orders_test', 0, 500))
    assert 'mon_message_expiry' in plan('DELETE FROM mon_messages WHERE account_id=? AND published_at<?', (1000, '2026-01-01'))
    assert 'mon_member_chat' in plan("SELECT * FROM mon_sources WHERE account_id=? AND chat_id=? AND enabled=1 AND mode='member'", (1000, CHAT))
    assert store._one("SELECT 1 FROM sqlite_master WHERE name='mon_feed'") is None
    assert not store._all('PRAGMA foreign_key_check')
    store.close()


@pytest.mark.parametrize('method,path',[('PUT','/v1/monitor/config'),('GET','/v1/monitor/status'),('GET','/v1/monitor/messages'),('POST','/v1/monitor/sources/orders_test/check')])
def test_monitor_api_auth_and_origin(tmp_path,method,path):
    client,*_=make_client(tmp_path)
    assert client.request(method,path).status_code==401
    assert client.request(method,path,headers={**AUTH,'origin':'http://127.0.0.1:3000'}).status_code==403


def test_monitor_config_api_validation(tmp_path):
    client,svc,gw,store=make_client(tmp_path)
    assert client.put('/v1/monitor/config',json={'enabled':True,'sources':['https://t.me/foo']},headers=AUTH).status_code==400
    assert client.put('/v1/monitor/config',json={'windowHours':0},headers=AUTH).status_code==400
    response=client.put('/v1/monitor/config',json={'enabled':True,'sources':['orders_test']},headers=AUTH)
    assert response.status_code==200 and response.json()['sources'][0]['mode']=='pending'
    assert client.get('/v1/monitor/messages?after=-1',headers=AUTH).status_code==400
    assert client.post('/v1/monitor/sources/orders_test/check',headers=AUTH).status_code==202


def test_gateway_allows_read_requests_and_forbids_join_search_and_send(tmp_path):
    async def go():
        gw=TelethonGateway(str(tmp_path/'session'),1,'0'*32)
        for request in [functions.channels.JoinChannelRequest(types.InputChannel(1,2)),functions.messages.ImportChatInviteRequest('hash'),functions.contacts.SearchRequest(q='jobs',limit=10),functions.messages.SendMessageRequest(types.InputPeerChannel(1,2),'text')]:
            with pytest.raises(ForbiddenTelegramRequest):
                await gw._call(request)
        assert set(gw._allowed_requests)=={functions.messages.GetPeerDialogsRequest,functions.messages.SaveDraftRequest,functions.contacts.ResolvePhoneRequest,functions.contacts.ResolveUsernameRequest,functions.messages.GetHistoryRequest,functions.channels.GetFullChannelRequest}
    asyncio.run(go())


def test_channel_post_never_uses_signature_or_forwarded_author_as_contact(tmp_path):
    gw=object.__new__(TelethonGateway)
    gw._types=types
    date=datetime.fromtimestamp(NOW,timezone.utc)
    post=types.Message(id=1,peer_id=types.PeerChannel(12),date=date,message='Нужен сайт',post=True,post_author='Alice @forged')
    assert gw._monitor_convert(post)['authorUsername'] is None
    assert gw._monitor_convert(types.Message(id=2,peer_id=types.PeerUser(1),date=date,message='private')) is None
    sender=types.User(id=42,username='real_person')
    group=types.Message(id=3,peer_id=types.PeerChannel(12),from_id=types.PeerUser(42),date=date,message='Нужен сайт')
    assert gw._monitor_convert(group,[sender])['authorUsername']=='real_person'


def test_stream_identity_survives_restart_but_changes_after_explicit_purge(monitor):
    mon,gw,store,clock=monitor
    first=mon.status()['streamId']
    assert first and Monitor(store,mon.core).status()['streamId']==first
    store.purge_all_conversations()
    assert mon.status()['streamId']!=first


def test_monitor_reports_members_and_history_completion(monitor):
    mon,gw,store,clock=monitor
    gw.channels['orders_test']['participantsCount']=1234
    async def go():
        await mon.tick()
        assert mon.status()['sources'][0]['participantsCount']==1234
        assert mon.status()['sources'][0]['historyReady'] is False
        gw.messages=[message(i) for i in range(1,151)]
        clock[0]+=3;await mon.tick()
        assert mon.status()['sources'][0]['historyReady'] is False
        clock[0]+=3;await mon.tick()
        assert mon.status()['sources'][0]['historyReady'] is True
        assert mon.status()['sources'][0]['historySyncedAt']==clock[0]
        assert mon.status()['lastSeq']==150
        mon.configure(True,168,['orders_test'])
        assert mon.status()['sources'][0]['historyReady'] is False
    asyncio.run(go())


def test_source_feed_is_filtered_and_does_not_expose_peer_secrets(monitor):
    mon,gw,store,clock=monitor
    async def go():
        await mon.tick()
        await mon.handle_message(message(1))
        # Второй источник в том же аккаунте.
        store._db.execute("INSERT INTO mon_sources(account_id,username,enabled,chat_id,mode) VALUES(1000,'second_test',1,?,'member')",(CHAT-1,))
        await mon.handle_message(message(2,chat=CHAT-1))
        packet=mon.messages(0,100,'orders_test')
        assert len(packet['items'])==1 and packet['items'][0]['sourceUsername']=='orders_test'
        assert 'access_hash' not in str(packet) and 'accessHash' not in str(packet)
        assert mon.messages(0,100,'second_test')['items'][0]['messageId']==2
    asyncio.run(go())


def test_approved_sources_take_precedence_over_observation_public_limit(monitor):
    mon,gw,store,clock=monitor
    names=[f'approved_{i:02d}' for i in range(10)]+['aaa_candidate']
    mon.configure(True,72,names)
    for i,name in enumerate(names):
        store._db.execute("UPDATE mon_sources SET mode='public_not_member',chat_id=?,access_hash=1,checked_at=? WHERE username=?",(CHAT-i,NOW,name))
    rejected=next(s for s in mon.status()['sources'] if s['username']=='aaa_candidate')
    assert rejected['reason']=='public_limit'
    mon.configure(False,72,names)
    mon.configure(True,72,names)
    assert all(not s['historyReady'] for s in mon.status()['sources'])


def test_v3_to_v4_preserves_monitor_cursor_and_private_dialogs(tmp_path):
    path=tmp_path/'v3.db'
    db=sqlite3.connect(str(path))
    db.executescript(SCHEMA+MIGRATIONS[2]+MIGRATIONS[3])
    db.execute("INSERT INTO meta VALUES('schema_version','3')")
    db.execute("INSERT INTO mon_config(account_id,seq) VALUES(1000,42)")
    db.execute("INSERT INTO mon_sources(account_id,username) VALUES(1000,'orders_test')")
    db.execute("INSERT INTO dialogs(account_id,peer_id,access_hash,business_id,state_at,created_at,updated_at) VALUES(1000,2,3,4,'x','x','x')")
    db.commit();db.close()
    store=Store(path)
    assert store.schema_version==max(MIGRATIONS)
    assert store._one('SELECT seq FROM mon_config')['seq']==42
    row=store._one('SELECT * FROM mon_sources')
    assert row['participants_count'] is None and row['history_ready']==0
    assert store._one('SELECT business_id FROM dialogs')['business_id']==4
    store.close()


@pytest.mark.parametrize('known_count',[None,1234])
def test_gateway_reads_size_without_participant_list_or_join(known_count):
    gw=object.__new__(TelethonGateway)
    gw._types,gw._functions=types,functions
    calls=[]
    async def call(request,**kwargs):
        calls.append(type(request).__name__)
        if isinstance(request,functions.contacts.ResolveUsernameRequest):
            channel=types.Channel(id=12,title='Orders',photo=types.ChatPhotoEmpty(),date=datetime.fromtimestamp(NOW,timezone.utc),access_hash=999,left=True,participants_count=known_count)
            return SimpleNamespace(peer=types.PeerChannel(12),chats=[channel],users=[])
        return SimpleNamespace(full_chat=SimpleNamespace(participants_count=4567))
    gw._call=call
    result=asyncio.run(gw.resolve_monitor_source('orders_test'))
    assert result['participantsCount']==(known_count if known_count is not None else 4567)
    assert result['mode']=='public_not_member'
    assert calls==(['ResolveUsernameRequest','GetFullChannelRequest'] if known_count is None else ['ResolveUsernameRequest'])


def test_member_count_unavailable_does_not_become_zero():
    gw=object.__new__(TelethonGateway)
    gw._types,gw._functions=types,functions
    async def call(request,**kwargs):
        if isinstance(request,functions.contacts.ResolveUsernameRequest):
            return SimpleNamespace(peer=types.PeerChannel(12),chats=[types.Channel(id=12,title='Orders',photo=types.ChatPhotoEmpty(),date=datetime.fromtimestamp(NOW,timezone.utc),access_hash=999,left=True)],users=[])
        raise errors.ChannelPrivateError(None)
    gw._call=call
    result=asyncio.run(gw.resolve_monitor_source('orders_test'))
    assert result['participantsCount'] is None and result['mode']=='public_not_member'
