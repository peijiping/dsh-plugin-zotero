import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { currentLibrary, getSettings } from '../zotero/config.js'
import { readZoteroPaths } from '../zotero/prefs.js'
import { ZoteroError } from '../zotero/client.js'
import type { Entry, Snapshot, Usage, TagCount, EvidenceList } from './types.js'

export function invalid(message: string): never { throw new ZoteroError('bad_request', message) }
export function string(value: unknown, max = 200) {
  if (typeof value !== 'string' || value.length > max) invalid(`参数应为不超过 ${max} 字的文本`)
  return value.trim()
}
export function hash(value: string) { return createHash('sha256').update(value).digest('hex') }
export type Args = Record<string, unknown>

export async function openStore() {
  const { dataDir } = await readZoteroPaths()
  const root = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', 'dsh-plugin-zotero',
    'research', hash(JSON.stringify([getSettings().zoteroBaseUrl, dataDir || join(homedir(), 'Zotero')])).slice(0, 24))
  await mkdir(root, { recursive: true, mode: 0o700 })
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(root, 'research.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON')
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    if (version === 0) db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS evidence(
        library TEXT, id TEXT, version INTEGER, body TEXT NOT NULL,
        PRIMARY KEY(library,id,version));
      CREATE TABLE IF NOT EXISTS evidence_links(
        library TEXT, id TEXT, version INTEGER, kind TEXT, key TEXT, label TEXT,
        PRIMARY KEY(library,id,version,kind,key),
        FOREIGN KEY(library,id,version) REFERENCES evidence(library,id,version));
      PRAGMA user_version=1;
      COMMIT;`)
    else if (version !== 1) invalid('数据库版本较新，请升级插件后再打开')
    return new Store(db, currentLibrary())
  } catch (error) { db.close(); throw error }
}

// Legacy subjects are free text. Keep each intact, including punctuation.
const tagArray = "coalesce(json_extract(body,'$.tags'),json_array(json_extract(body,'$.field')))"
const latest = 'library=? AND version=(SELECT max(version) FROM evidence e WHERE e.library=s.library AND e.id=s.id)'
function parse(row: Record<string, unknown>): Entry {
  const entry: Entry = JSON.parse(String(row.body))
  entry.tags ??= entry.field ? [entry.field] : []
  return entry
}
function normalizeTags(value: unknown) {
  if (!Array.isArray(value) || value.length > 50) invalid('每条证据最多添加 50 个标签')
  return [...new Set(value.map(v => string(v)).filter(Boolean))]
}

export class Store {
  constructor(private db: DatabaseSync, readonly library: string) {}
  close() { this.db.close() }
  get(id: unknown, version?: number) {
    const row = this.db.prepare('SELECT body FROM evidence WHERE library=? AND id=? AND (? IS NULL OR version=?) ORDER BY version DESC LIMIT 1')
      .get(this.library, string(id), version ?? null, version ?? null)
    if (!row) invalid('当前文库中找不到该证据或版本')
    return parse(row)
  }
  history(id: unknown) {
    return this.db.prepare('SELECT body FROM evidence WHERE library=? AND id=? ORDER BY version DESC')
      .all(this.library, string(id)).map(parse)
  }
  usages(id: unknown) {
    return this.db.prepare('SELECT kind,key,label,version FROM evidence_links WHERE library=? AND id=?')
      .all(this.library, string(id)) as unknown as Usage[]
  }
  /** Pin a specific immutable revision before publishing a dependent research result. */
  pin(id: string, usage: Usage) {
    const entry = this.get(id, usage.version)
    this.db.prepare('INSERT OR IGNORE INTO evidence_links(library,id,version,kind,key,label) VALUES(?,?,?,?,?,?)')
      .run(this.library, entry.id, entry.versionNumber, usage.kind, usage.key, usage.label)
    return entry
  }
  private counts(where: string, values: (string | number)[]) {
    return this.db.prepare(`SELECT t.value AS name, count(*) AS count FROM
      (SELECT ${tagArray} AS labels FROM evidence s WHERE ${where}) records
      LEFT JOIN json_each(records.labels) t ON t.value <> ''
      GROUP BY t.value ORDER BY count DESC, name`).all(...values) as unknown as {name: string | null; count: number}[]
  }
  catalog() {
    return this.counts(latest, [this.library]).filter((t): t is TagCount => !!t.name)
  }
  changeTag(args: Args) {
    const from = string(args.from)
    const to = args.to === null ? '' : string(args.to)
    if (!from || from === to || (!to && args.to !== null)) invalid('请检查标签名称')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const rows = this.db.prepare(`SELECT body FROM evidence s WHERE ${latest}
        AND EXISTS(SELECT 1 FROM json_each(${tagArray}) WHERE value=?)`).all(this.library, from)
      if (!rows.length || rows.length !== args.count) invalid('标签使用情况已变化，请刷新后重试')
      const insert = this.db.prepare('INSERT INTO evidence VALUES(?,?,?,?)')
      const updated = new Date().toISOString()
      for (const row of rows) {
        const entry = parse(row)
        const tags = normalizeTags(entry.tags.map(t => t === from ? to : t))
        entry.versionNumber++
        insert.run(this.library, entry.id, entry.versionNumber,
          JSON.stringify({ ...entry, updated, tags, field: tags[0] ?? '' }))
      }
      this.db.exec('COMMIT')
      return rows.length
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  list(args: Args): EvidenceList {
    const limit = args.limit ?? 20
    const offset = args.offset ?? 0
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
        typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) invalid('分页参数无效')
    const filters = [latest,
      "json_extract(body,'$.archived')=?"]
    const values: (string | number)[] = [this.library, args.archived === true ? 1 : 0]
    for (const name of ['paperKey', 'status', 'kind']) {
      if (!args[name]) continue
      filters.push(`json_extract(body,'$.${name}')=?`)
      values.push(string(args[name]))
    }
    if (args.query) {
      const names = ['title', 'quote', 'purpose', 'judgment', 'paperKey', 'sourceKey', 'annotationComment']
      filters.push('(' + names.map(name => `instr(lower(json_extract(body,'$.${name}')),lower(?))>0`).join(' OR ') +
        ` OR EXISTS(SELECT 1 FROM json_each(${tagArray}) WHERE instr(lower(value),lower(?))>0))`)
      values.push(string(args.query))
      values.push(...names.map(() => string(args.query)))
    }
    const groups = this.counts(filters.join(' AND '), values)
    const counts = groups.filter((t): t is TagCount => !!t.name)
    const untagged = groups.find(t => !t.name)?.count ?? 0
    const total = Number(this.db.prepare(`SELECT count(*) AS n FROM evidence s WHERE ${filters.join(' AND ')}`).get(...values)?.n)
    const tag = args.tag ?? args.field
    if (args.untagged === true) filters.push(`NOT EXISTS(SELECT 1 FROM json_each(${tagArray}) WHERE value <> '')`)
    else if (tag) {
      filters.push(`EXISTS(SELECT 1 FROM json_each(${tagArray}) WHERE value=?)`)
      values.push(string(tag))
    }
    const rows = this.db.prepare(`SELECT body FROM evidence s WHERE ${filters.join(' AND ')}
      ORDER BY json_extract(body,'$.updated') DESC,id LIMIT ? OFFSET ?`).all(...values, limit + 1, offset)
    return { counts, total, untagged, items: rows.slice(0, limit).map(parse), next: rows.length > limit ? offset + limit : null }
  }
  write(args: Args, snapshot?: Snapshot) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const previous = args.id === undefined ? undefined : this.get(args.id)
      if (previous && previous.versionNumber !== args.expectedVersion) invalid('证据已更新，请重新打开后再操作')
      if (!previous && !snapshot) invalid('缺少原文')
      if (snapshot && snapshot.library !== this.library) invalid('无法跨库绑定')
      const status = snapshot ? 'pending' : args.status ?? previous?.status
      if (status !== 'pending' && status !== 'confirmed' && status !== 'rejected') invalid('复核状态无效')
      const now = new Date().toISOString()
      const tags = normalizeTags(args.tags !== undefined ? args.tags :
        args.field !== undefined ? [args.field] : previous?.tags ?? [])
      const entry: Entry = {
        ...(snapshot ?? previous!), id: previous?.id ?? randomUUID(), versionNumber: (previous?.versionNumber ?? 0) + 1,
        created: previous?.created ?? now, updated: now, status,
        purpose: string(args.purpose ?? previous?.purpose ?? '', 2000),
        tags, field: tags[0] ?? '',
        judgment: string(args.judgment ?? previous?.judgment ?? '', 8000),
        archived: typeof args.archived === 'boolean' ? args.archived : previous?.archived ?? false,
      }
      this.db.prepare('INSERT INTO evidence VALUES(?,?,?,?)').run(this.library, entry.id, entry.versionNumber, JSON.stringify(entry))
      this.db.exec('COMMIT')
      return entry
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  remove(id: unknown, expected: unknown) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const entry = this.get(id)
      if (entry.versionNumber !== expected) invalid('证据已更新，请刷新')
      if (this.usages(id).length) invalid('证据已被引用，请改为归档')
      this.db.prepare('DELETE FROM evidence WHERE library=? AND id=?').run(this.library, entry.id)
      this.db.exec('COMMIT')
      return true
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
}
