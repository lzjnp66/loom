/* The sidecar's only state: one SQLite file under <exe>\data (the kernel passes --db; a standalone run
 * falls back to %LOCALAPPDATA%\penguin-wall).
 *
 * node:sqlite ships with Node itself, so there is no native module to compile and nothing to
 * install next to the wallpaper. Everything the panel and the desktop need to agree on - the
 * current track, the queue, cached lyrics - ends up in these tables.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 1;

const DDL = `
create table if not exists meta (key text primary key, value text not null);

create table if not exists track (
  id          text primary key,
  source      text not null,               -- local | url | lx:netease | ...
  source_id   text,
  title       text not null default '',
  artist      text not null default '',
  album       text not null default '',
  duration_ms integer not null default 0,
  path        text,                        -- local file, or the resolved stream url
  added_at    integer not null
);

create table if not exists playlist (
  id         text primary key,
  name       text not null default '',
  kind       text not null default 'queue', -- queue | library | folder
  updated_at integer not null
);

create table if not exists playlist_track (
  playlist_id text not null,
  position    integer not null,
  track_id    text not null,
  primary key (playlist_id, position)
);

-- one row per cached lyric document, keyed by track
create table if not exists lyric (
  track_id  text primary key,
  doc       text not null,
  fetched_at integer not null
);

-- 导入/解析出来的歌单（链接解析的、.lxmc 文件导入的），整份歌单存成一段 JSON
create table if not exists saved_playlist (
  id         text primary key,             -- 'tx:7687969803' / 'lx:love:1794…'
  name       text not null default '',
  source     text not null default '',
  source_id  text not null default '',
  tracks     text not null,                -- json: [{source,id,name,singer,album,durationMs}]
  added_at   integer not null
);

-- 我的喜欢：一首歌一行，key 是 source:id
create table if not exists favorite (
  id          text primary key,
  source      text not null default '',
  source_id   text not null default '',
  name        text not null default '',
  singer      text not null default '',
  album       text not null default '',
  duration_ms integer not null default 0,
  added_at    integer not null
);

-- free-form json values: playback state, ui preferences the panel shares with the desktop
create table if not exists state (key text primary key, value text not null);
`;

const UPSERT = 'insert into state(key, value) values(?, ?) '
             + 'on conflict(key) do update set value = excluded.value';

// 懒建表：没导过手工歌词时不动既有 core.db 表结构（保持历史 Z5 表数基线）。
const MANUAL_LYRIC_DDL = `
create table if not exists lyric_manual (
  track_id   text primary key,
  title_key  text not null default '',
  doc        text not null,
  updated_at integer not null
);`;

// 懒建表：没存过打歌台草稿时不动既有 core.db 表结构（保持历史 Z5 表数基线）。
const DRAFT_LYRIC_DDL = `
create table if not exists lyric_draft (
  track_id   text primary key,
  title_key  text not null default '',
  draft      text not null,
  updated_at integer not null
);`;

// 懒建表：首次使用影视栏目写入操作时才建 4 张表；未用/关闭时 core.db 保持零变化。
const VIDEO_DDL = `
create table if not exists video_history (
  key          text primary key,
  source_id    text not null,
  detail_id    text not null,
  name         text not null default '',
  cover        text not null default '',
  line_index   integer not null default 0,
  ep_index     integer not null default 0,
  ep_name      text not null default '',
  position_sec real not null default 0,
  duration_sec real not null default 0,
  updated_at   integer not null
);

create table if not exists video_favorite (
  key        text primary key,
  source_id  text not null,
  detail_id  text not null,
  name       text not null default '',
  cover      text not null default '',
  remark     text not null default '',
  added_at   integer not null
);

create table if not exists video_subscription (
  id         text primary key,
  url        text not null,
  name       text not null default '',
  source_ids text not null default '[]',
  updated_at integer not null,
  last_error text not null default ''
);

create table if not exists video_skip (
  key        text primary key,
  intro_sec  real not null default 0,
  outro_sec  real not null default 0,
  updated_at integer not null
);`;

// 懒建表：首次使用阅读栏目写入操作时才建 5 张表；未用/关闭时 core.db 保持零变化。
const READER_DDL = `
create table if not exists book_shelf (
  id             text primary key,
  kind           text not null default 'online',
  book_type      text not null default 'text',
  format         text not null default '',
  source_id      text not null default '',
  detail_url     text not null default '',
  toc_url        text not null default '',
  local_path     text not null default '',
  name           text not null default '',
  author         text not null default '',
  cover          text not null default '',
  intro          text not null default '',
  group_name     text not null default '默认',
  chapter_count  integer not null default 0,
  latest_chapter text not null default '',
  added_at       integer not null,
  updated_at     integer not null
);

create table if not exists book_progress (
  book_id       text primary key,
  chapter_index integer not null default 0,
  chapter_title text not null default '',
  chapter_url   text not null default '',
  char_offset   integer not null default 0,
  scroll_ratio  real not null default 0,
  updated_at    integer not null
);

create table if not exists book_source_sub (
  id         text primary key,
  url        text not null,
  name       text not null default '',
  source_ids text not null default '[]',
  updated_at integer not null,
  last_error text not null default ''
);

create table if not exists book_replace_rule (
  id          text primary key,
  name        text not null default '',
  pattern     text not null,
  replacement text not null default '',
  is_regex    integer not null default 1,
  scope       text not null default 'global',
  enabled     integer not null default 1,
  order_num   integer not null default 0,
  updated_at  integer not null
);

create table if not exists book_chapter_cache (
  book_id       text not null,
  chapter_index integer not null,
  chapter_url   text not null default '',
  title         text not null default '',
  content       text not null,
  updated_at    integer not null,
  primary key (book_id, chapter_index)
);`;

export function openStore(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('pragma journal_mode = wal');
  db.exec('pragma synchronous = normal');
  db.exec(DDL);
  stampSchema(db);

  let manualTableReady = false;
  function hasManualTable() {
    if (manualTableReady) return true;
    const row = db.prepare("select 1 from sqlite_master where type = 'table' and name = 'lyric_manual'").get();
    if (row) { manualTableReady = true; return true; }
    return false;
  }
  function ensureManualTable() {
    if (manualTableReady) return;
    db.exec(MANUAL_LYRIC_DDL);
    manualTableReady = true;
  }

  let draftTableReady = false;
  function hasDraftTable() {
    if (draftTableReady) return true;
    const row = db.prepare("select 1 from sqlite_master where type = 'table' and name = 'lyric_draft'").get();
    if (row) { draftTableReady = true; return true; }
    return false;
  }
  function ensureDraftTable() {
    if (draftTableReady) return;
    db.exec(DRAFT_LYRIC_DDL);
    draftTableReady = true;
  }

  let videoTablesReady = false;
  function hasVideoTables() {
    if (videoTablesReady) return true;
    const row = db.prepare("select 1 from sqlite_master where type = 'table' and name = 'video_history'").get();
    if (row) { videoTablesReady = true; return true; }
    return false;
  }
  function ensureVideoTables() {
    if (videoTablesReady) return;
    db.exec(VIDEO_DDL);
    videoTablesReady = true;
  }

  let readerTablesReady = false;
  function hasReaderTables() {
    if (readerTablesReady) return true;
    const row = db.prepare("select 1 from sqlite_master where type = 'table' and name = 'book_shelf'").get();
    if (row) { readerTablesReady = true; return true; }
    return false;
  }
  function ensureReaderTables() {
    if (readerTablesReady) return;
    db.exec(READER_DDL);
    readerTablesReady = true;
  }

  return {
    file,
    db,

    getState(key, fallback = null) {
      const row = db.prepare('select value from state where key = ?').get(key);
      if (!row) return fallback;
      try { return JSON.parse(row.value); } catch { return fallback; }
    },

    setState(key, value) {
      db.prepare(UPSERT).run(key, JSON.stringify(value));
      return value;
    },

    countTracks() {
      return Number(db.prepare('select count(*) as n from track').get().n);
    },

    tracks(limit = 100) {
      return db.prepare('select * from track order by added_at desc limit ?').all(limit);
    },

    getLyric(trackId) {
      const row = db.prepare('select doc from lyric where track_id = ?').get(trackId);
      if (!row) return null;
      try { return JSON.parse(row.doc); } catch { return null; }
    },

    putLyric(trackId, doc) {
      db.prepare('insert into lyric(track_id, doc, fetched_at) values(?, ?, ?) '
               + 'on conflict(track_id) do update set doc = excluded.doc, fetched_at = excluded.fetched_at')
        .run(trackId, JSON.stringify(doc), Date.now());
    },

    getManualLyric(trackId) {
      if (!hasManualTable()) return null;
      const row = db.prepare('select doc, title_key, updated_at from lyric_manual where track_id = ?').get(trackId);
      if (!row) return null;
      try { return JSON.parse(row.doc); } catch { return null; }
    },

    putManualLyric(trackId, doc, titleKey = '') {
      ensureManualTable();
      db.prepare('insert into lyric_manual(track_id, title_key, doc, updated_at) values(?, ?, ?, ?) '
               + 'on conflict(track_id) do update set title_key = excluded.title_key, '
               + 'doc = excluded.doc, updated_at = excluded.updated_at')
        .run(String(trackId), String(titleKey || ''), JSON.stringify(doc), Date.now());
    },

    deleteManualLyric(trackId) {
      if (!hasManualTable()) return false;
      const info = db.prepare('delete from lyric_manual where track_id = ?').run(String(trackId));
      return Number(info.changes) > 0;
    },

    getLyricDraft(trackId) {
      if (!hasDraftTable()) return null;
      const row = db.prepare('select draft, title_key, updated_at from lyric_draft where track_id = ?').get(String(trackId));
      if (!row) return null;
      try {
        return {
          draft: JSON.parse(row.draft),
          titleKey: row.title_key || '',
          updatedAt: Number(row.updated_at) || 0,
        };
      } catch {
        return null;
      }
    },

    putLyricDraft(trackId, draftObj, titleKey = '') {
      ensureDraftTable();
      const updatedAt = Date.now();
      db.prepare('insert into lyric_draft(track_id, title_key, draft, updated_at) values(?, ?, ?, ?) '
               + 'on conflict(track_id) do update set title_key = excluded.title_key, '
               + 'draft = excluded.draft, updated_at = excluded.updated_at')
        .run(String(trackId), String(titleKey || ''), JSON.stringify(draftObj), updatedAt);
      return updatedAt;
    },

    deleteLyricDraft(trackId) {
      if (!hasDraftTable()) return false;
      const info = db.prepare('delete from lyric_draft where track_id = ?').run(String(trackId));
      return Number(info.changes) > 0;
    },

    close() {
      try { db.close(); } catch { /* already closed */ }
    },

    // ---------------------------------------------------------------- 歌单 / 喜欢

    /** 存过的歌单，新的在前（面板上那排 chips 就是它）。 */
    savedPlaylists() {
      return db.prepare('select id, name, source, source_id as sourceId, added_at as addedAt '
                      + 'from saved_playlist order by added_at desc').all()
        .map((row) => ({ ...row, count: countTracksCell(db, row.id) }));
    },

    savedPlaylist(id) {
      const row = db.prepare('select * from saved_playlist where id = ?').get(String(id || ''));
      if (!row) return null;
      let tracks = [];
      try { tracks = JSON.parse(row.tracks); } catch { tracks = []; }
      return { id: row.id, name: row.name, source: row.source, sourceId: row.source_id,
        addedAt: row.added_at, tracks, count: tracks.length };
    },

    putPlaylist(row) {
      db.prepare('insert into saved_playlist(id, name, source, source_id, tracks, added_at) '
               + 'values(?, ?, ?, ?, ?, ?) on conflict(id) do update set name = excluded.name, '
               + 'source = excluded.source, source_id = excluded.source_id, '
               + 'tracks = excluded.tracks, added_at = excluded.added_at')
        .run(String(row.id), String(row.name || ''), String(row.source || ''),
          String(row.sourceId || ''), JSON.stringify(row.tracks || []), row.addedAt || Date.now());
    },

    removePlaylist(id) {
      const info = db.prepare('delete from saved_playlist where id = ?').run(String(id || ''));
      return Number(info.changes) > 0;
    },

    /** 改名只动 name：id 是「从哪来的」那个键（tx:xxx、lx:文件:时间），改了就找不回原来的歌单了。 */
    renamePlaylist(id, name) {
      const info = db.prepare('update saved_playlist set name = ? where id = ?')
        .run(String(name || ''), String(id || ''));
      return Number(info.changes) > 0;
    },

    // `id` returns the platform id, not the table key: the panel plays straight from this list,
    // and every play path wants source + platform id (the key is source:id, rebuilt on the way in).
    favorites() {
      return db.prepare('select source, source_id as id, source_id as sourceId, name, singer, album, '
                      + 'duration_ms as durationMs, added_at as addedAt from favorite '
                      + 'order by added_at desc').all();
    },

    putFavorite(track) {
      db.prepare('insert into favorite(id, source, source_id, name, singer, album, duration_ms, added_at) '
               + 'values(?, ?, ?, ?, ?, ?, ?, ?) on conflict(id) do update set name = excluded.name, '
               + 'singer = excluded.singer, album = excluded.album, duration_ms = excluded.duration_ms')
        .run(String(track.id), String(track.source || ''), String(track.sourceId || ''),
          String(track.name || ''), String(track.singer || ''), String(track.album || ''),
          Number(track.durationMs) || 0, Date.now());
    },

    removeFavorite(id) {
      const info = db.prepare('delete from favorite where id = ?').run(String(id || ''));
      return Number(info.changes) > 0;
    },

    // ---------------------------------------------------------------- 影视懒建表 CRUD

    listVideoHistory(limit = 100) {
      if (!hasVideoTables()) return [];
      return db.prepare('select key, source_id as sourceId, detail_id as detailId, name, cover, '
                      + 'line_index as lineIndex, ep_index as epIndex, ep_name as epName, '
                      + 'position_sec as positionSec, duration_sec as durationSec, updated_at as updatedAt '
                      + 'from video_history order by updated_at desc limit ?').all(limit);
    },

    getVideoHistory(key) {
      if (!hasVideoTables()) return null;
      return db.prepare('select key, source_id as sourceId, detail_id as detailId, name, cover, '
                      + 'line_index as lineIndex, ep_index as epIndex, ep_name as epName, '
                      + 'position_sec as positionSec, duration_sec as durationSec, updated_at as updatedAt '
                      + 'from video_history where key = ?').get(String(key || '')) || null;
    },

    putVideoHistory(entry) {
      ensureVideoTables();
      const key = String(entry.key || `${entry.sourceId || ''}:${entry.detailId || ''}`);
      const now = Number(entry.updatedAt) || Date.now();
      db.prepare('insert into video_history(key, source_id, detail_id, name, cover, line_index, ep_index, ep_name, position_sec, duration_sec, updated_at) '
               + 'values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict(key) do update set '
               + 'name = excluded.name, cover = excluded.cover, line_index = excluded.line_index, '
               + 'ep_index = excluded.ep_index, ep_name = excluded.ep_name, position_sec = excluded.position_sec, '
               + 'duration_sec = excluded.duration_sec, updated_at = excluded.updated_at')
        .run(
          key,
          String(entry.sourceId || ''),
          String(entry.detailId || ''),
          String(entry.name || ''),
          String(entry.cover || ''),
          Number(entry.lineIndex) || 0,
          Number(entry.epIndex) || 0,
          String(entry.epName || ''),
          Number(entry.positionSec) || 0,
          Number(entry.durationSec) || 0,
          now
        );
      return key;
    },

    removeVideoHistory(key) {
      if (!hasVideoTables()) return false;
      const info = db.prepare('delete from video_history where key = ?').run(String(key || ''));
      return Number(info.changes) > 0;
    },

    clearVideoHistory() {
      if (!hasVideoTables()) return 0;
      const info = db.prepare('delete from video_history').run();
      return Number(info.changes) || 0;
    },

    listVideoFavorites() {
      if (!hasVideoTables()) return [];
      return db.prepare('select key, source_id as sourceId, detail_id as detailId, name, cover, remark, added_at as addedAt '
                      + 'from video_favorite order by added_at desc').all();
    },

    isVideoFavorite(key) {
      if (!hasVideoTables()) return false;
      return !!db.prepare('select 1 from video_favorite where key = ?').get(String(key || ''));
    },

    putVideoFavorite(item) {
      ensureVideoTables();
      const key = String(item.key || `${item.sourceId || ''}:${item.detailId || ''}`);
      db.prepare('insert into video_favorite(key, source_id, detail_id, name, cover, remark, added_at) '
               + 'values(?, ?, ?, ?, ?, ?, ?) on conflict(key) do update set '
               + 'name = excluded.name, cover = excluded.cover, remark = excluded.remark')
        .run(
          key,
          String(item.sourceId || ''),
          String(item.detailId || ''),
          String(item.name || ''),
          String(item.cover || ''),
          String(item.remark || ''),
          Number(item.addedAt) || Date.now()
        );
      return key;
    },

    removeVideoFavorite(key) {
      if (!hasVideoTables()) return false;
      const info = db.prepare('delete from video_favorite where key = ?').run(String(key || ''));
      return Number(info.changes) > 0;
    },

    listVideoSubscriptions() {
      if (!hasVideoTables()) return [];
      return db.prepare('select id, url, name, source_ids as sourceIds, updated_at as updatedAt, last_error as lastError '
                      + 'from video_subscription order by updated_at desc').all()
        .map((row) => {
          let ids = [];
          try { ids = JSON.parse(row.sourceIds); } catch { ids = []; }
          return { ...row, sourceIds: Array.isArray(ids) ? ids : [] };
        });
    },

    putVideoSubscription(sub) {
      ensureVideoTables();
      db.prepare('insert into video_subscription(id, url, name, source_ids, updated_at, last_error) '
               + 'values(?, ?, ?, ?, ?, ?) on conflict(id) do update set '
               + 'url = excluded.url, name = excluded.name, source_ids = excluded.source_ids, '
               + 'updated_at = excluded.updated_at, last_error = excluded.last_error')
        .run(
          String(sub.id),
          String(sub.url || ''),
          String(sub.name || ''),
          JSON.stringify(sub.sourceIds || []),
          Number(sub.updatedAt) || Date.now(),
          String(sub.lastError || '')
        );
    },

    removeVideoSubscription(id) {
      if (!hasVideoTables()) return false;
      const info = db.prepare('delete from video_subscription where id = ?').run(String(id || ''));
      return Number(info.changes) > 0;
    },

    getVideoSkip(key) {
      if (!hasVideoTables()) return null;
      return db.prepare('select key, intro_sec as introSec, outro_sec as outroSec, updated_at as updatedAt '
                      + 'from video_skip where key = ?').get(String(key || '')) || null;
    },

    putVideoSkip(key, introSec = 0, outroSec = 0) {
      ensureVideoTables();
      db.prepare('insert into video_skip(key, intro_sec, outro_sec, updated_at) values(?, ?, ?, ?) '
               + 'on conflict(key) do update set intro_sec = excluded.intro_sec, '
               + 'outro_sec = excluded.outro_sec, updated_at = excluded.updated_at')
        .run(String(key), Number(introSec) || 0, Number(outroSec) || 0, Date.now());
    },

    // ---------------------------------------------------------------- 阅读懒建表 CRUD

    hasReaderTables,

    listBookShelf() {
      if (!hasReaderTables()) return [];
      return db.prepare('select id, kind, book_type as bookType, format, source_id as sourceId, '
                      + 'detail_url as detailUrl, toc_url as tocUrl, local_path as localPath, '
                      + 'name, author, cover, intro, group_name as groupName, '
                      + 'chapter_count as chapterCount, latest_chapter as latestChapter, '
                      + 'added_at as addedAt, updated_at as updatedAt '
                      + 'from book_shelf order by updated_at desc').all();
    },

    getBookShelf(id) {
      if (!hasReaderTables()) return null;
      return db.prepare('select id, kind, book_type as bookType, format, source_id as sourceId, '
                      + 'detail_url as detailUrl, toc_url as tocUrl, local_path as localPath, '
                      + 'name, author, cover, intro, group_name as groupName, '
                      + 'chapter_count as chapterCount, latest_chapter as latestChapter, '
                      + 'added_at as addedAt, updated_at as updatedAt '
                      + 'from book_shelf where id = ?').get(String(id || '')) || null;
    },

    putBookShelf(book) {
      ensureReaderTables();
      const now = Number(book.updatedAt) || Date.now();
      const addedAt = Number(book.addedAt) || now;
      db.prepare('insert into book_shelf(id, kind, book_type, format, source_id, detail_url, toc_url, '
               + 'local_path, name, author, cover, intro, group_name, chapter_count, latest_chapter, added_at, updated_at) '
               + 'values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict(id) do update set '
               + 'kind = excluded.kind, book_type = excluded.book_type, format = excluded.format, '
               + 'source_id = excluded.source_id, detail_url = excluded.detail_url, toc_url = excluded.toc_url, '
               + 'local_path = excluded.local_path, name = excluded.name, author = excluded.author, '
               + 'cover = excluded.cover, intro = excluded.intro, group_name = excluded.group_name, '
               + 'chapter_count = excluded.chapter_count, latest_chapter = excluded.latest_chapter, '
               + 'updated_at = excluded.updated_at')
        .run(
          String(book.id),
          String(book.kind || 'online'),
          String(book.bookType || 'text'),
          String(book.format || ''),
          String(book.sourceId || ''),
          String(book.detailUrl || ''),
          String(book.tocUrl || ''),
          String(book.localPath || ''),
          String(book.name || ''),
          String(book.author || ''),
          String(book.cover || ''),
          String(book.intro || ''),
          String(book.groupName || '默认') || '默认',
          Number(book.chapterCount) || 0,
          String(book.latestChapter || ''),
          addedAt,
          now
        );
      return String(book.id);
    },

    updateBookShelf(id, fields = {}) {
      if (!hasReaderTables()) return false;
      const existing = db.prepare('select * from book_shelf where id = ?').get(String(id || ''));
      if (!existing) return false;
      const next = {
        id: existing.id,
        kind: fields.kind !== undefined ? fields.kind : existing.kind,
        bookType: fields.bookType !== undefined ? fields.bookType : existing.book_type,
        format: fields.format !== undefined ? fields.format : existing.format,
        sourceId: fields.sourceId !== undefined ? fields.sourceId : existing.source_id,
        detailUrl: fields.detailUrl !== undefined ? fields.detailUrl : existing.detail_url,
        tocUrl: fields.tocUrl !== undefined ? fields.tocUrl : existing.toc_url,
        localPath: fields.localPath !== undefined ? fields.localPath : existing.local_path,
        name: fields.name !== undefined ? fields.name : existing.name,
        author: fields.author !== undefined ? fields.author : existing.author,
        cover: fields.cover !== undefined ? fields.cover : existing.cover,
        intro: fields.intro !== undefined ? fields.intro : existing.intro,
        groupName: fields.groupName !== undefined ? fields.groupName : existing.group_name,
        chapterCount: fields.chapterCount !== undefined ? fields.chapterCount : existing.chapter_count,
        latestChapter: fields.latestChapter !== undefined ? fields.latestChapter : existing.latest_chapter,
        addedAt: existing.added_at,
        updatedAt: fields.updatedAt !== undefined ? fields.updatedAt : Date.now(),
      };
      db.prepare('update book_shelf set kind = ?, book_type = ?, format = ?, source_id = ?, '
               + 'detail_url = ?, toc_url = ?, local_path = ?, name = ?, author = ?, cover = ?, '
               + 'intro = ?, group_name = ?, chapter_count = ?, latest_chapter = ?, updated_at = ? where id = ?')
        .run(
          String(next.kind), String(next.bookType), String(next.format), String(next.sourceId),
          String(next.detailUrl), String(next.tocUrl), String(next.localPath), String(next.name),
          String(next.author), String(next.cover), String(next.intro), String(next.groupName || '默认'),
          Number(next.chapterCount) || 0, String(next.latestChapter || ''), Number(next.updatedAt) || Date.now(),
          String(id)
        );
      return true;
    },

    removeBookShelf(id) {
      if (!hasReaderTables()) return false;
      const key = String(id || '');
      const info = db.prepare('delete from book_shelf where id = ?').run(key);
      db.prepare('delete from book_progress where book_id = ?').run(key);
      db.prepare('delete from book_chapter_cache where book_id = ?').run(key);
      return Number(info.changes) > 0;
    },

    getBookProgress(bookId) {
      if (!hasReaderTables()) return null;
      return db.prepare('select book_id as bookId, chapter_index as chapterIndex, chapter_title as chapterTitle, '
                      + 'chapter_url as chapterUrl, char_offset as charOffset, scroll_ratio as scrollRatio, '
                      + 'updated_at as updatedAt from book_progress where book_id = ?').get(String(bookId || '')) || null;
    },

    listBookProgress() {
      if (!hasReaderTables()) return [];
      return db.prepare('select book_id as bookId, chapter_index as chapterIndex, chapter_title as chapterTitle, '
                      + 'chapter_url as chapterUrl, char_offset as charOffset, scroll_ratio as scrollRatio, '
                      + 'updated_at as updatedAt from book_progress order by updated_at desc').all();
    },

    putBookProgress(prog) {
      ensureReaderTables();
      const now = Number(prog.updatedAt) || Date.now();
      const bookId = String(prog.bookId || '');
      db.prepare('insert into book_progress(book_id, chapter_index, chapter_title, chapter_url, char_offset, scroll_ratio, updated_at) '
               + 'values(?, ?, ?, ?, ?, ?, ?) on conflict(book_id) do update set '
               + 'chapter_index = excluded.chapter_index, chapter_title = excluded.chapter_title, '
               + 'chapter_url = excluded.chapter_url, char_offset = excluded.char_offset, '
               + 'scroll_ratio = excluded.scroll_ratio, updated_at = excluded.updated_at')
        .run(
          bookId,
          Math.max(0, Number(prog.chapterIndex) || 0),
          String(prog.chapterTitle || ''),
          String(prog.chapterUrl || ''),
          Math.max(0, Number(prog.charOffset) || 0),
          Math.max(0, Math.min(1, Number(prog.scrollRatio) || 0)),
          now
        );
      db.prepare('update book_shelf set updated_at = ? where id = ?').run(now, bookId);
    },

    listBookSubscriptions() {
      if (!hasReaderTables()) return [];
      return db.prepare('select id, url, name, source_ids as sourceIds, updated_at as updatedAt, last_error as lastError '
                      + 'from book_source_sub order by updated_at desc').all()
        .map((row) => {
          let ids = [];
          try { ids = JSON.parse(row.sourceIds); } catch { ids = []; }
          return { ...row, sourceIds: Array.isArray(ids) ? ids : [] };
        });
    },

    putBookSubscription(sub) {
      ensureReaderTables();
      db.prepare('insert into book_source_sub(id, url, name, source_ids, updated_at, last_error) '
               + 'values(?, ?, ?, ?, ?, ?) on conflict(id) do update set '
               + 'url = excluded.url, name = excluded.name, source_ids = excluded.source_ids, '
               + 'updated_at = excluded.updated_at, last_error = excluded.last_error')
        .run(
          String(sub.id),
          String(sub.url || ''),
          String(sub.name || ''),
          JSON.stringify(sub.sourceIds || []),
          Number(sub.updatedAt) || Date.now(),
          String(sub.lastError || '')
        );
    },

    removeBookSubscription(id) {
      if (!hasReaderTables()) return false;
      const info = db.prepare('delete from book_source_sub where id = ?').run(String(id || ''));
      return Number(info.changes) > 0;
    },

    listBookReplaceRules(scope = null) {
      if (!hasReaderTables()) return [];
      const rows = scope
        ? db.prepare('select id, name, pattern, replacement, is_regex as isRegex, scope, enabled, order_num as orderNum, updated_at as updatedAt '
                     + 'from book_replace_rule where scope = ? or scope = ? order by order_num asc, updated_at asc').all('global', String(scope))
        : db.prepare('select id, name, pattern, replacement, is_regex as isRegex, scope, enabled, order_num as orderNum, updated_at as updatedAt '
                     + 'from book_replace_rule order by order_num asc, updated_at asc').all();
      return rows.map((r) => ({ ...r, isRegex: !!r.isRegex, enabled: !!r.enabled }));
    },

    putBookReplaceRule(rule) {
      ensureReaderTables();
      const now = Number(rule.updatedAt) || Date.now();
      db.prepare('insert into book_replace_rule(id, name, pattern, replacement, is_regex, scope, enabled, order_num, updated_at) '
               + 'values(?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict(id) do update set '
               + 'name = excluded.name, pattern = excluded.pattern, replacement = excluded.replacement, '
               + 'is_regex = excluded.is_regex, scope = excluded.scope, enabled = excluded.enabled, '
               + 'order_num = excluded.order_num, updated_at = excluded.updated_at')
        .run(
          String(rule.id),
          String(rule.name || ''),
          String(rule.pattern || ''),
          String(rule.replacement || ''),
          rule.isRegex === false ? 0 : 1,
          String(rule.scope || 'global') || 'global',
          rule.enabled === false ? 0 : 1,
          Number(rule.orderNum) || 0,
          now
        );
      return String(rule.id);
    },

    toggleBookReplaceRule(id, enabled) {
      if (!hasReaderTables()) return false;
      const row = db.prepare('select enabled from book_replace_rule where id = ?').get(String(id || ''));
      if (!row) return false;
      const next = enabled === undefined ? (row.enabled ? 0 : 1) : (enabled ? 1 : 0);
      db.prepare('update book_replace_rule set enabled = ?, updated_at = ? where id = ?').run(next, Date.now(), String(id));
      return true;
    },

    removeBookReplaceRule(id) {
      if (!hasReaderTables()) return false;
      const info = db.prepare('delete from book_replace_rule where id = ?').run(String(id || ''));
      return Number(info.changes) > 0;
    },

    getBookChapterCache(bookId, chapterIndex) {
      if (!hasReaderTables()) return null;
      return db.prepare('select book_id as bookId, chapter_index as chapterIndex, chapter_url as chapterUrl, '
                      + 'title, content, updated_at as updatedAt from book_chapter_cache '
                      + 'where book_id = ? and chapter_index = ?').get(String(bookId || ''), Number(chapterIndex) || 0) || null;
    },

    listBookChapterCacheIndices(bookId) {
      if (!hasReaderTables()) return [];
      return db.prepare('select chapter_index as chapterIndex from book_chapter_cache where book_id = ? order by chapter_index asc')
        .all(String(bookId || '')).map((r) => r.chapterIndex);
    },

    listBookChapterCacheMeta(bookId) {
      if (!hasReaderTables()) return [];
      return db.prepare('select chapter_index as chapterIndex, chapter_url as url, title '
                      + 'from book_chapter_cache where book_id = ? order by chapter_index asc')
        .all(String(bookId || ''))
        .map((r) => ({
          index: Number(r.chapterIndex) || 0,
          title: r.title || ('第' + ((Number(r.chapterIndex) || 0) + 1) + '章'),
          url: r.url || '',
          cached: true,
        }));
    },

    putBookChapterCache(entry) {
      ensureReaderTables();
      db.prepare('insert into book_chapter_cache(book_id, chapter_index, chapter_url, title, content, updated_at) '
               + 'values(?, ?, ?, ?, ?, ?) on conflict(book_id, chapter_index) do update set '
               + 'chapter_url = excluded.chapter_url, title = excluded.title, content = excluded.content, '
               + 'updated_at = excluded.updated_at')
        .run(
          String(entry.bookId),
          Math.max(0, Number(entry.chapterIndex) || 0),
          String(entry.chapterUrl || ''),
          String(entry.title || ''),
          String(entry.content || ''),
          Number(entry.updatedAt) || Date.now()
        );
    },

    clearBookChapterCache(bookId) {
      if (!hasReaderTables()) return 0;
      const info = db.prepare('delete from book_chapter_cache where book_id = ?').run(String(bookId || ''));
      return Number(info.changes) || 0;
    },
  };
}

/** 歌单里有多少首：整份 JSON 读出来数，比多存一列不容易对不上。 */
function countTracksCell(db, id) {
  const row = db.prepare('select tracks from saved_playlist where id = ?').get(id);
  if (!row) return 0;
  try { return JSON.parse(row.tracks).length; } catch { return 0; }
}

function stampSchema(db) {
  const row = db.prepare('select value from meta where key = ?').get('schema_version');
  const version = row ? Number(row.value) : 0;
  if (version === SCHEMA_VERSION) return;
  db.prepare('insert into meta(key, value) values(?, ?) '
           + 'on conflict(key) do update set value = excluded.value')
    .run('schema_version', String(SCHEMA_VERSION));
}
