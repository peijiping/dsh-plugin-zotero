import { usableEvidence } from './materials.js'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, renameSync, rmSync } from 'node:fs'
import { schemaV2, schemaV3, schemaV4 } from './schema.js'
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

export async function researchRootDir() {
  const { dataDir } = await readZoteroPaths()
  // Allow an isolated research database for end-to-end tests in an authenticated DSH profile.
  const root = join(process.env.DSH_ZOTERO_RESEARCH_HOME || (process.env.DSH_HOME ?? join(homedir(), '.dsh')), 'storages', 'dsh-plugin-zotero',
    'research', hash(JSON.stringify([getSettings().zoteroBaseUrl, dataDir || join(homedir(), 'Zotero')])).slice(0, 24))
  await mkdir(root, { recursive: true, mode: 0o700 })
  return root
}

export async function openStore() {
  const root = await researchRootDir()
  const { DatabaseSync } = await import('node:sqlite')
  const file = join(root, 'research.sqlite')
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON')
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    if (version !== 4) {
      db.exec('PRAGMA busy_timeout=15000; BEGIN IMMEDIATE')
      // Serialize the backup too. Concurrent VACUUM INTO calls can corrupt a shared destination.
      const locked = Number(db.prepare('PRAGMA user_version').get()?.user_version)
      if (locked < 0 || locked > 4) invalid('数据库版本较新，请升级插件后再打开')
      if (locked > 0 && locked < 4) {
        const backup = join(root, `research-v${locked}.backup.sqlite`)
        let reusable = false
        if (existsSync(backup)) {
          const prior = new DatabaseSync(backup, { readOnly: true })
          try {
            reusable = prior.prepare('PRAGMA user_version').get()?.user_version === locked &&
              prior.prepare('PRAGMA quick_check').get()?.quick_check === 'ok'
          } catch {
            // Earlier builds could leave an unfinished VACUUM destination.
          } finally { prior.close() }
          if (!reusable) renameSync(backup, backup + '.' + randomUUID() + '.incomplete')
        }
        if (!reusable) {
          // VACUUM cannot run inside a transaction. The writer lock keeps this reader's snapshot stable.
          const temporary = backup + '.' + randomUUID() + '.tmp'
          const reader = new DatabaseSync(file, { readOnly: true })
          try {
            reader.prepare('VACUUM INTO ?').run(temporary)
            renameSync(temporary, backup)
          } finally {
            reader.close()
            rmSync(temporary, { force: true })
          }
        }
      }
      if (locked === 0) db.exec(`
      CREATE TABLE IF NOT EXISTS evidence(
        library TEXT, id TEXT, version INTEGER, body TEXT NOT NULL,
        PRIMARY KEY(library,id,version));
      CREATE TABLE IF NOT EXISTS evidence_links(
        library TEXT, id TEXT, version INTEGER, kind TEXT, key TEXT, label TEXT,
        PRIMARY KEY(library,id,version,kind,key),
        FOREIGN KEY(library,id,version) REFERENCES evidence(library,id,version));
      `)
      if (locked < 2) db.exec(schemaV2)
      if (locked < 3) db.exec(schemaV3)
      if (locked < 4) db.exec(schemaV4)
      if (db.prepare('PRAGMA foreign_key_check').get()) invalid('研究库关联检查失败，已取消升级')
      db.exec('COMMIT; PRAGMA busy_timeout=1500')
    }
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
  constructor(readonly db: DatabaseSync, readonly library: string) {}
  close() { this.db.close() }
  get(id: unknown, version?: number) {
    const row = this.db.prepare('SELECT body FROM evidence WHERE library=? AND id=? AND (? IS NULL OR version=?) ORDER BY version DESC LIMIT 1')
      .get(this.library, string(id), version ?? null, version ?? null)
    if (!row) invalid('当前文库中找不到该证据或版本')
    return parse(row)
  }
  evidenceCounts(keys: string[]) {
    const counts = Object.fromEntries(keys.map(key => [key, { total: 0, confirmed: 0 }]))
    const rows = this.db.prepare(`SELECT body FROM evidence s WHERE ${latest}
      AND json_extract(body,'$.paperKey') IN (SELECT value FROM json_each(?))`)
      .all(this.library, JSON.stringify(keys))
    for (const row of rows) {
      const entry = parse(row)
      if (!usableEvidence(entry)) continue
      const count = counts[entry.paperKey!]
      count.total++
      if (entry.status === 'confirmed') count.confirmed++
    }
    return counts
  }
  paperEvidence(key: string) {
    return this.db.prepare(`SELECT body FROM evidence s WHERE ${latest}
      AND json_extract(body,'$.paperKey')=? ORDER BY id`).all(this.library, key).map(parse)
  }
  history(id: unknown) {
    return this.db.prepare('SELECT body FROM evidence WHERE library=? AND id=? ORDER BY version DESC')
      .all(this.library, string(id)).map(parse)
  }
  usages(id: unknown) {
    // Keep historical links even after a field is removed. A single excerpt may support several cells.
    return this.db.prepare(`WITH locations AS (
      SELECT a.kind,a.id,a.name,e.evidence_rev,c.row_id,r.subject,f.name AS field,r.ordinal AS i,b.ordinal AS j
      FROM finding_evidence e JOIN cell c ON c.library=e.library AND c.finding_id=e.finding_id AND c.finding_rev=e.rev
      JOIN artifact_current a ON a.library=c.library AND a.id=c.artifact_id AND a.rev=c.rev
      JOIN axis_row r ON r.library=c.library AND r.artifact_id=c.artifact_id AND r.rev=c.rev AND r.row_id=c.row_id
      JOIN axis_col b ON b.library=c.library AND b.artifact_id=c.artifact_id AND b.rev=c.rev AND b.col_id=c.col_id
      JOIN field f ON f.library=b.library AND f.id=b.field_id AND f.rev=b.field_rev
      WHERE e.library=:library AND e.evidence_id=:id
    )
    SELECT l.kind,l.key,coalesce(p.name,l.label) AS label,l.version,c.artifact_id AS matrixId,
      p.row_id AS row,p.subject,p.field
      FROM evidence_links l LEFT JOIN comparison_record c ON l.kind='comparison' AND c.library=l.library AND c.id=l.key
      LEFT JOIN locations p ON p.kind=l.kind AND p.id=l.key AND p.evidence_rev=l.version
      WHERE l.library=:library AND l.id=:id ORDER BY l.version DESC,l.kind,l.key,p.i,p.j`)
      .all({ library: this.library, id: string(id) }) as unknown as Usage[]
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
  tagRevision(from: string, to: string | null) {
    const versions = this.db.prepare(`SELECT id,version FROM evidence s WHERE ${latest}
      AND EXISTS(SELECT 1 FROM json_each(${tagArray}) WHERE value IN (?,?)) ORDER BY id`)
      .all(this.library, from, to)
    return hash(JSON.stringify(versions))
  }
  changeTag(args: Args) {
    const from = string(args.from)
    const to = args.to === null ? '' : string(args.to)
    if (!from || from === to || (!to && args.to !== null)) invalid('请检查标签名称')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (args.revision && this.tagRevision(from, to || null) !== args.revision)
        invalid('标签使用情况已变化，请重新预览')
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
    const own = !this.db.isTransaction
    if (own) this.db.exec('BEGIN IMMEDIATE')
    try {
      const previous = args.id === undefined ? undefined : this.get(args.id)
      if (previous && previous.versionNumber !== args.expectedVersion) invalid('证据已更新，请重新打开后再操作')
      if (!previous && !snapshot) invalid('缺少原文')
      if (snapshot && snapshot.library !== this.library) invalid('无法跨库绑定')
      if (snapshot && !previous && args.reuse === true) {
        const rows = this.db.prepare(`SELECT body FROM evidence s WHERE ${latest}
          AND json_extract(body,'$.archived')=0 AND json_extract(body,'$.status')<>'rejected'
          AND json_extract(body,'$.kind')=? AND json_extract(body,'$.sourceKey')=?
          AND json_extract(body,'$.revision')=? AND json_extract(body,'$.start')=?
          AND json_extract(body,'$.end')=?`)
          .all(this.library, snapshot.kind, snapshot.sourceKey, snapshot.revision, snapshot.start, snapshot.end)
          .map(parse).filter(e => e.quote === snapshot.quote && e.paperKey === snapshot.paperKey &&
            e.uri === snapshot.uri && e.attachmentKey === snapshot.attachmentKey)
        if (rows.length > 1) invalid('已有多条相同摘录，请从长期证据中选择')
        if (rows.length) {
          if (own) this.db.exec('COMMIT')
          return rows[0]
        }
      }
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
      if (own) this.db.exec('COMMIT')
      return entry
    } catch (error) { if (own) this.db.exec('ROLLBACK'); throw error }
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
