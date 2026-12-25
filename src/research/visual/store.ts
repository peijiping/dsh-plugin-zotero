/**
 * P1-03 独立视觉存储：`visual.sqlite` + 私有 `visual-blobs/` PNG 目录。
 *
 * 与 `research.sqlite` 放在同一数据源隔离目录下，避免二进制原图与可重建的
 * 分页 OCR 缓存撑大核心知识库备份。确认入库的视觉证据通过 `pin_count` 锁定
 * 对应原图，防止后台 GC 误删。
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

import { currentLibrary } from '../../zotero/config.js'
import { invalid, researchRootDir, string } from '../store.js'
import type {
  FigureCatalogEntry,
  OcrPageRecord,
  VisualAnchor,
  VisualContextInput,
  VisualDraft,
  VisualDraftStatus,
  VisualMode,
  VisualStructuredResult,
} from './types.js'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
export const MAX_VISUAL_PNG_BYTES = 6 * 1024 * 1024
const SHA256_RE = /^[0-9a-f]{64}$/u
const DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000

const visualSchemaV1 = `
CREATE TABLE visual_blob (
  library TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK(byte_size > 0),
  width INTEGER NOT NULL CHECK(width > 0),
  height INTEGER NOT NULL CHECK(height > 0),
  mime TEXT NOT NULL DEFAULT 'image/png',
  pin_count INTEGER NOT NULL DEFAULT 0 CHECK(pin_count >= 0),
  created INTEGER NOT NULL,
  last_accessed INTEGER NOT NULL,
  PRIMARY KEY(library, sha256)
) STRICT;

CREATE TABLE visual_draft (
  library TEXT NOT NULL,
  id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  paper_key TEXT NOT NULL,
  attachment_key TEXT NOT NULL,
  attachment_version INTEGER NOT NULL,
  mode TEXT CHECK(mode IN ('chart','table','formula','ocr','manual')) NOT NULL,
  engine TEXT NOT NULL,
  image_sha256 TEXT NOT NULL,
  anchor TEXT CHECK(json_valid(anchor)) NOT NULL,
  context_sent TEXT CHECK(json_valid(context_sent)) NOT NULL,
  raw_result TEXT CHECK(json_valid(raw_result)) NOT NULL,
  edited_result TEXT CHECK(edited_result IS NULL OR json_valid(edited_result)),
  status TEXT CHECK(status IN ('draft','committed','discarded')) NOT NULL,
  evidence_id TEXT,
  evidence_rev INTEGER,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  PRIMARY KEY(library, id),
  FOREIGN KEY(library, image_sha256) REFERENCES visual_blob(library, sha256)
) STRICT;

CREATE TABLE figure_catalog (
  library TEXT NOT NULL,
  attachment_key TEXT NOT NULL,
  attachment_version INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  kind TEXT CHECK(kind IN ('figure','table','equation')) NOT NULL,
  label TEXT NOT NULL,
  caption TEXT NOT NULL,
  page_number INTEGER NOT NULL,
  page_label TEXT NOT NULL,
  pdf_rect TEXT CHECK(json_valid(pdf_rect)) NOT NULL,
  PRIMARY KEY(library, attachment_key, attachment_version, ordinal)
) STRICT;

CREATE TABLE ocr_page (
  library TEXT NOT NULL,
  attachment_key TEXT NOT NULL,
  attachment_version INTEGER NOT NULL,
  page_number INTEGER NOT NULL,
  page_label TEXT NOT NULL,
  engine TEXT NOT NULL,
  text TEXT NOT NULL,
  blocks TEXT CHECK(json_valid(blocks)) NOT NULL,
  has_uncertain INTEGER CHECK(has_uncertain IN (0,1)) NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(library, attachment_key, attachment_version, page_number)
) STRICT;

CREATE TABLE ocr_job (
  library TEXT NOT NULL,
  id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  attachment_key TEXT NOT NULL,
  attachment_version INTEGER NOT NULL,
  pages TEXT CHECK(json_valid(pages)) NOT NULL,
  done_pages INTEGER NOT NULL DEFAULT 0,
  failed_pages TEXT CHECK(json_valid(failed_pages)) NOT NULL DEFAULT '[]',
  state TEXT CHECK(state IN ('queued','running','paused','partial','done','cancelled','failed')) NOT NULL,
  engine TEXT NOT NULL,
  updated INTEGER NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(library, id)
) STRICT;

CREATE INDEX visual_draft_paper ON visual_draft(library, paper_key, updated DESC);
CREATE INDEX visual_draft_evidence ON visual_draft(library, evidence_id, evidence_rev);
CREATE INDEX ocr_page_lookup ON ocr_page(library, attachment_key, page_number);
PRAGMA user_version=1;
`

export function validatePngBuffer(png: Buffer): { width: number; height: number; sha256: string } {
  if (!Buffer.isBuffer(png) || png.length < 24) invalid('原图 PNG 数据无效')
  if (png.length > MAX_VISUAL_PNG_BYTES) invalid(`原图超过大小上限（最大 ${Math.round(MAX_VISUAL_PNG_BYTES / 1024 / 1024)} MB）`)
  if (!png.subarray(0, 8).equals(PNG_MAGIC)) invalid('仅支持有效的 PNG 图像')
  // PNG IHDR chunk starts at byte 16: width (4 bytes BE), height (4 bytes BE).
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  if (width <= 0 || height <= 0 || width > 4096 || height > 4096) {
    invalid(`原图分辨率超限（${width}×${height}，单边上限 4096px）`)
  }
  const sha256 = createHash('sha256').update(png).digest('hex')
  return { width, height, sha256 }
}

export function decodeBase64Png(input: unknown): Buffer {
  if (typeof input !== 'string' || input.trim() === '') invalid('缺少图片数据')
  const trimmed = input.trim()
  const base64 = trimmed.startsWith('data:image/png;base64,')
    ? trimmed.slice('data:image/png;base64,'.length)
    : trimmed
  if (base64.length > Math.ceil(MAX_VISUAL_PNG_BYTES * 1.4)) {
    invalid(`原图超过大小上限（最大 ${Math.round(MAX_VISUAL_PNG_BYTES / 1024 / 1024)} MB）`)
  }
  return Buffer.from(base64, 'base64')
}

export function assertSha256(value: unknown): string {
  const s = string(value, 64)
  if (!SHA256_RE.test(s)) invalid('原图摘要格式无效')
  return s
}

export async function openVisualStore(): Promise<VisualStore> {
  const root = await researchRootDir()
  const blobsDir = join(root, 'visual-blobs')
  await mkdir(blobsDir, { recursive: true, mode: 0o700 })
  const { DatabaseSync } = await import('node:sqlite')
  const file = join(root, 'visual.sqlite')
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON')
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (version !== 1) {
      db.exec('PRAGMA busy_timeout=15000; BEGIN IMMEDIATE')
      const locked = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      if (locked < 0 || locked > 1) invalid('视觉数据库版本较新，请升级插件后再打开')
      if (locked === 0) db.exec(visualSchemaV1)
      if (db.prepare('PRAGMA foreign_key_check').get()) invalid('视觉库关联检查失败，已取消升级')
      db.exec('COMMIT; PRAGMA busy_timeout=1500')
    }
    return new VisualStore(db, currentLibrary(), blobsDir)
  } catch (error) {
    db.close()
    throw error
  }
}

function parseDraft(row: Record<string, unknown>): VisualDraft {
  return {
    id: String(row.id),
    library: String(row.library),
    sessionId: String(row.session_id),
    paperKey: String(row.paper_key),
    attachmentKey: String(row.attachment_key),
    attachmentVersion: Number(row.attachment_version),
    mode: String(row.mode) as VisualMode,
    engine: String(row.engine),
    imageSha256: String(row.image_sha256),
    anchor: JSON.parse(String(row.anchor)) as VisualAnchor,
    contextSent: JSON.parse(String(row.context_sent)) as VisualContextInput,
    rawResult: JSON.parse(String(row.raw_result)) as VisualStructuredResult,
    editedResult: row.edited_result ? (JSON.parse(String(row.edited_result)) as VisualStructuredResult) : undefined,
    status: String(row.status) as VisualDraftStatus,
    evidenceId: row.evidence_id ? String(row.evidence_id) : undefined,
    evidenceRev: row.evidence_rev !== null && row.evidence_rev !== undefined ? Number(row.evidence_rev) : undefined,
    created: Number(row.created),
    updated: Number(row.updated),
  }
}

export class VisualStore {
  constructor(
    readonly db: DatabaseSync,
    readonly library: string,
    readonly blobsDir: string,
  ) {}

  close(): void {
    this.db.close()
  }

  private blobPath(sha256: string): string {
    const safe = assertSha256(sha256)
    return join(this.blobsDir, `${safe}.png`)
  }

  /** 按 sha256 去重保存 PNG 原图（0600 权限）。 */
  saveBlob(png: Buffer): { sha256: string; width: number; height: number; byteSize: number } {
    const { width, height, sha256 } = validatePngBuffer(png)
    const file = this.blobPath(sha256)
    mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 })
    if (!existsSync(file)) {
      writeFileSync(file, png, { mode: 0o600 })
    }
    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO visual_blob(library,sha256,byte_size,width,height,mime,pin_count,created,last_accessed)
         VALUES(?,?,?,?,?,'image/png',0,?,?)
         ON CONFLICT(library,sha256) DO UPDATE SET last_accessed=excluded.last_accessed`,
      )
      .run(this.library, sha256, png.length, width, height, now, now)
    return { sha256, width, height, byteSize: png.length }
  }

  /** 读取属于当前文库的原图 PNG 二进制。 */
  readBlob(sha256: string): { buffer: Buffer; width: number; height: number; pinCount: number } {
    const safe = assertSha256(sha256)
    const row = this.db
      .prepare('SELECT width, height, pin_count FROM visual_blob WHERE library=? AND sha256=?')
      .get(this.library, safe)
    if (!row) invalid('当前文库中找不到该原图资产')
    const file = this.blobPath(safe)
    if (!existsSync(file)) invalid('原图文件已缺失')
    this.db
      .prepare('UPDATE visual_blob SET last_accessed=? WHERE library=? AND sha256=?')
      .run(Date.now(), this.library, safe)
    return {
      buffer: readFileSync(file),
      width: Number(row.width),
      height: Number(row.height),
      pinCount: Number(row.pin_count),
    }
  }

  /** 锁定原图引用计数（确认入库后调用，阻止 GC 删除）。 */
  pinBlob(sha256: string): number {
    const safe = assertSha256(sha256)
    const row = this.db
      .prepare('UPDATE visual_blob SET pin_count = pin_count + 1, last_accessed = ? WHERE library=? AND sha256=? RETURNING pin_count')
      .get(Date.now(), this.library, safe)
    if (!row) invalid('无法锁定不存在的原图资产')
    return Number(row.pin_count)
  }

  createDraft(input: {
    sessionId: string
    paperKey: string
    attachmentKey: string
    attachmentVersion: number
    mode: VisualMode
    engine: string
    imageSha256: string
    anchor: VisualAnchor
    contextSent: VisualContextInput
    rawResult: VisualStructuredResult
  }): VisualDraft {
    const id = `vis-${randomUUID().replace(/-/gu, '').slice(0, 16)}`
    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO visual_draft(
          library,id,session_id,paper_key,attachment_key,attachment_version,
          mode,engine,image_sha256,anchor,context_sent,raw_result,edited_result,
          status,evidence_id,evidence_rev,created,updated
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,'draft',NULL,NULL,?,?)`,
      )
      .run(
        this.library,
        id,
        string(input.sessionId, 120) || 'panel',
        string(input.paperKey, 32),
        string(input.attachmentKey, 32),
        input.attachmentVersion,
        input.mode,
        string(input.engine, 120),
        assertSha256(input.imageSha256),
        JSON.stringify(input.anchor),
        JSON.stringify(input.contextSent),
        JSON.stringify(input.rawResult),
        now,
        now,
      )
    return this.getDraft(id)
  }

  getDraft(id: unknown): VisualDraft {
    const row = this.db
      .prepare('SELECT * FROM visual_draft WHERE library=? AND id=?')
      .get(this.library, string(id, 64))
    if (!row) invalid('当前文库中找不到该视觉识别草稿')
    return parseDraft(row)
  }

  listDrafts(paperKey?: string, limit = 20): VisualDraft[] {
    const capped = Math.max(1, Math.min(50, limit))
    const rows = paperKey
      ? this.db
          .prepare('SELECT * FROM visual_draft WHERE library=? AND paper_key=? ORDER BY updated DESC LIMIT ?')
          .all(this.library, string(paperKey, 32), capped)
      : this.db
          .prepare('SELECT * FROM visual_draft WHERE library=? ORDER BY updated DESC LIMIT ?')
          .all(this.library, capped)
    return rows.map(parseDraft)
  }

  updateDraftEdit(
    id: unknown,
    editedResult: VisualStructuredResult,
    anchor?: VisualAnchor,
  ): VisualDraft {
    const current = this.getDraft(id)
    if (current.status === 'discarded') invalid('草稿已废弃，无法修改')
    const now = Date.now()
    this.db
      .prepare(
        'UPDATE visual_draft SET edited_result=?, anchor=?, updated=? WHERE library=? AND id=?',
      )
      .run(
        JSON.stringify(editedResult),
        JSON.stringify(anchor ?? current.anchor),
        now,
        this.library,
        current.id,
      )
    return this.getDraft(current.id)
  }

  markCommitted(id: string, evidenceId: string, evidenceRev: number): VisualDraft {
    const current = this.getDraft(id)
    const now = Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.pinBlob(current.imageSha256)
      this.db
        .prepare(
          `UPDATE visual_draft
           SET status='committed', evidence_id=?, evidence_rev=?, updated=?
           WHERE library=? AND id=?`,
        )
        .run(evidenceId, evidenceRev, now, this.library, current.id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return this.getDraft(current.id)
  }

  /** 清理超过 TTL 的未确认草稿及零引用的孤立原图，永不触碰已 pin 资产。 */
  cleanupExpired(now = Date.now(), ttlMs = DRAFT_TTL_MS): { draftsRemoved: number; blobsRemoved: number } {
    const cutoff = now - ttlMs
    this.db.exec('BEGIN IMMEDIATE')
    let draftsRemoved = 0
    let orphanShas: string[] = []
    try {
      const del = this.db
        .prepare("DELETE FROM visual_draft WHERE library=? AND status!='committed' AND updated < ?")
        .run(this.library, cutoff)
      draftsRemoved = Number(del.changes ?? 0)
      const orphans = this.db
        .prepare(
          `SELECT b.sha256 FROM visual_blob b
           WHERE b.library=? AND b.pin_count=0
             AND NOT EXISTS(SELECT 1 FROM visual_draft d WHERE d.library=b.library AND d.image_sha256=b.sha256)`,
        )
        .all(this.library)
      orphanShas = orphans.map((row) => String(row.sha256))
      for (const sha of orphanShas) {
        this.db.prepare('DELETE FROM visual_blob WHERE library=? AND sha256=? AND pin_count=0').run(this.library, sha)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }

    let blobsRemoved = 0
    for (const sha of orphanShas) {
      const stillUsed = this.db
        .prepare('SELECT 1 FROM visual_blob WHERE sha256=? LIMIT 1')
        .get(sha)
      if (!stillUsed) {
        const file = this.blobPath(sha)
        if (existsSync(file)) {
          try {
            unlinkSync(file)
            blobsRemoved++
          } catch {
            // Best-effort file unlink
          }
        }
      }
    }
    return { draftsRemoved, blobsRemoved }
  }

  // ---- 独立 OCR 分页缓存（不覆盖 Zotero 原索引） ----------------------------

  saveOcrPage(record: Omit<OcrPageRecord, 'library' | 'created'>): OcrPageRecord {
    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO ocr_page(library,attachment_key,attachment_version,page_number,page_label,engine,text,blocks,has_uncertain,created)
         VALUES(?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(library,attachment_key,attachment_version,page_number) DO UPDATE SET
           page_label=excluded.page_label,
           engine=excluded.engine,
           text=excluded.text,
           blocks=excluded.blocks,
           has_uncertain=excluded.has_uncertain,
           created=excluded.created`,
      )
      .run(
        this.library,
        string(record.attachmentKey, 32),
        record.attachmentVersion,
        record.pageNumber,
        string(record.pageLabel, 60),
        string(record.engine, 120),
        record.text,
        JSON.stringify(record.blocks),
        record.hasUncertain ? 1 : 0,
        now,
      )
    return { ...record, library: this.library, created: now }
  }

  getOcrPages(attachmentKey: string, attachmentVersion?: number): OcrPageRecord[] {
    const rows = attachmentVersion !== undefined
      ? this.db
          .prepare(
            `SELECT * FROM ocr_page WHERE library=? AND attachment_key=? AND attachment_version=?
             ORDER BY page_number ASC`,
          )
          .all(this.library, string(attachmentKey, 32), attachmentVersion)
      : this.db
          .prepare(
            `SELECT * FROM ocr_page WHERE library=? AND attachment_key=?
             ORDER BY attachment_version DESC, page_number ASC`,
          )
          .all(this.library, string(attachmentKey, 32))
    return rows.map((row) => ({
      library: String(row.library),
      attachmentKey: String(row.attachment_key),
      attachmentVersion: Number(row.attachment_version),
      pageNumber: Number(row.page_number),
      pageLabel: String(row.page_label),
      engine: String(row.engine),
      text: String(row.text),
      blocks: JSON.parse(String(row.blocks)),
      hasUncertain: Number(row.has_uncertain) === 1,
      created: Number(row.created),
    }))
  }

  // ---- 图表目录缓存 ---------------------------------------------------------

  saveCatalog(attachmentKey: string, attachmentVersion: number, entries: FigureCatalogEntry[]): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare('DELETE FROM figure_catalog WHERE library=? AND attachment_key=? AND attachment_version=?')
        .run(this.library, string(attachmentKey, 32), attachmentVersion)
      const ins = this.db.prepare(
        `INSERT INTO figure_catalog(library,attachment_key,attachment_version,ordinal,kind,label,caption,page_number,page_label,pdf_rect)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      for (const e of entries) {
        ins.run(
          this.library,
          string(attachmentKey, 32),
          attachmentVersion,
          e.ordinal,
          e.kind,
          string(e.label, 80),
          string(e.caption, 1000),
          e.pageNumber,
          string(e.pageLabel, 60),
          JSON.stringify(e.pdfRect),
        )
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  getCatalog(attachmentKey: string, attachmentVersion?: number): FigureCatalogEntry[] {
    const rows = attachmentVersion !== undefined
      ? this.db
          .prepare(
            `SELECT * FROM figure_catalog WHERE library=? AND attachment_key=? AND attachment_version=?
             ORDER BY ordinal ASC`,
          )
          .all(this.library, string(attachmentKey, 32), attachmentVersion)
      : this.db
          .prepare(
            `SELECT * FROM figure_catalog WHERE library=? AND attachment_key=?
             ORDER BY attachment_version DESC, ordinal ASC`,
          )
          .all(this.library, string(attachmentKey, 32))
    return rows.map((row) => ({
      ordinal: Number(row.ordinal),
      kind: String(row.kind) as FigureCatalogEntry['kind'],
      label: String(row.label),
      caption: String(row.caption),
      pageNumber: Number(row.page_number),
      pageLabel: String(row.page_label),
      pdfRect: JSON.parse(String(row.pdf_rect)) as [number, number, number, number],
    }))
  }
}
