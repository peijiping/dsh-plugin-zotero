import { getItemFulltext, listCollections, readResearchItem, retrievalPages } from '../../zotero/client.js'
import { itemKey } from '../artifacts.js'
import { currentView, names, numberOf } from '../knowledge.js'
import { hash, invalid, string, type Args } from '../store.js'
import type { Cache } from './store.js'

export const kinds = ['title', 'abstract', 'fulltext', 'note', 'annotationText', 'annotationComment']
export type Member = { key: string; title: string; attachment?: string; standalone?: boolean }
export type Scope = { members: Member[]; sources: string[]; label: string }
export type Source = {
  kind: string
  key: string
  attachment?: string
  /** 附件标题（Zotero 标题或文件名），用于区分同一篇文献的原文与译本。 */
  attachmentTitle?: string
  pageLabel?: string
  date?: string
  revision: string
  truncated?: boolean
}
export type Chunk = { start: number; text: string; normalized: string }
export type Document = { source: Source; chunks: Chunk[] }
export type Manifest = { ids: string[]; warnings: string[] }
export function normalize(s: string) {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/-\s*\n\s*/g, '')
    .replace(/([\p{Script=Han}\d])\s+(?=[\p{Script=Han}\d])/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim()
}

export async function scope(a: Args, session: string, signal: AbortSignal): Promise<Scope> {
  const sources = a.sources === undefined ? kinds.slice(0, 3) : names(a.sources, 6)
  if (sources.some((k) => !kinds.includes(k))) invalid('材料类型无效')
  const entries = ['current', 'paperKeys', 'collection', 'savedSearch', 'tags'].filter((k) => a[k] !== undefined)
  // 不传任何范围字段即默认整个当前文库；wholeLibrary 仅保留为显式兼容标记。
  const wholeLibrary = entries.length === 0
  if (
    entries.length > 1 ||
    (!wholeLibrary && a.wholeLibrary === true) ||
    a.query !== undefined ||
    (a.recursive && !a.collection)
  )
    invalid(
      '范围无效：最多指定一个范围（collection / tags / savedSearch / paperKeys / current），不能与整库标记混用；不传范围字段默认整库，问题关键词请在 passage 中传入',
    )
  const from = numberOf(a.fromYear ?? 0, 0, 9999),
    to = numberOf(a.toYear ?? 9999, from, 9999)
  const included = (date: string) => {
    const year = Number(date.match(/\d{4}/)?.[0])
    return (!from && to === 9999) || (year >= from && year <= to)
  }
  const members = new Map<string, Member>()
  let label = '整库'
  if (a.current !== undefined || a.paperKeys !== undefined) {
    const view = a.current !== undefined ? currentView(session, string(a.library), string(a.current)) : undefined
    if (view && (!Array.isArray(view.keys) || !view.keys.length))
      invalid('当前没有选中文献：请询问用户是先勾选条目，还是改查整个文库；不要用当前分类代替选中，也不要擅自改为整库')
    const keys = names(view ? view.keys : a.paperKeys)
    label = '指定文献'
    for (const id of keys) {
      signal.throwIfAborted()
      const key = itemKey(id)
      const p = await readResearchItem(key)
      if (!p.type || ['attachment', 'annotation', 'note'].includes(p.type)) invalid('请选择文献主条目')
      if (included(p.date)) members.set(key, { key, title: p.title })
    }
    if (view?.attachment && !a.attachment) a = { ...a, attachment: view.attachment }
  } else {
    const collection = a.collection !== undefined ? itemKey(string(a.collection)) : undefined
    const savedSearch = a.savedSearch !== undefined ? itemKey(string(a.savedSearch)) : undefined
    const tags = a.tags !== undefined ? names(a.tags, 50) : undefined
    const groups = [collection]
    if (collection && a.recursive === true) {
      const all = await listCollections(true)
      for (const parent of groups)
        for (const c of all) if (c.parentKey === parent && !groups.includes(c.key)) groups.push(c.key)
    }
    label = collection
      ? '分类 ' + groups.join(',')
      : savedSearch
        ? '已保存搜索 ' + savedSearch
        : tags
          ? '标签 ' + tags.join(',')
          : '整库'
    for (const collectionKey of groups) {
      const rows = await retrievalPages(
        { collectionKey, savedSearch, tags, tagMode: a.tagMode === 'any' ? 'any' : 'all' },
        signal,
      )
      for (const p of rows) {
        // 分类/标签/已保存搜索中的独立笔记也属于范围，检索笔记时不能漏掉。
        if (p.type === 'note' && !p.parent && sources.includes('note') && !from && to === 9999)
          members.set(p.key, { key: p.key, title: '独立笔记', standalone: true })
        if (['attachment', 'annotation', 'note'].includes(p.type)) continue
        if (included(p.date)) members.set(p.key, { key: p.key, title: p.title })
      }
    }
    if (wholeLibrary && !from && to === 9999 && sources.includes('note')) {
      for (const n of await retrievalPages({ type: 'note' }, signal))
        if (!n.parent && n.type === 'note') members.set(n.key, { key: n.key, title: '独立笔记', standalone: true })
    }
  }
  if (a.attachment !== undefined) {
    if (members.size !== 1) invalid('指定附件请只选一篇')
    const p = [...members.values()][0]
    const key = itemKey(string(a.attachment))
    const f = await readResearchItem(key)
    if (f.type !== 'attachment' || f.parent !== p.key) invalid('附件归属不符')
    p.attachment = key
  }
  if (a.attachments !== undefined) {
    if (!Array.isArray(a.attachments) || a.attachment || a.attachments.length > 1000) invalid('附件映射无效')
    for (const mapping of a.attachments) {
      const member = members.get(itemKey(mapping?.paperKey))
      if (!member || member.attachment) invalid('附件映射超出范围或重复')
      member.attachment = itemKey(mapping.attachment)
    }
  }
  return { label, sources, members: [...members.values()] }
}

export async function collect(
  c: Cache,
  p: Member,
  sources: string[],
  signal: AbortSignal,
  options: { singleFulltext?: boolean } = {},
) {
  const m: Manifest = { ids: [], warnings: [] }
  function add(kind: string, key: string, text: string, extra: Partial<Source> = {}) {
    if (!sources.includes(kind) || !text.trim()) return
    const source = { kind, key, revision: hash(text), ...extra }
    const id = 'doc-' + hash(JSON.stringify([2, p.key, source]))
    m.ids.push(id)
    if (c.touch('doc', id)) return
    const chunks: Chunk[] = []
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length, start + 1100)
      if (end < text.length) {
        const split = Math.max(...['\n', '。', '. '].map((sep) => text.lastIndexOf(sep, end - 1)))
        if (split > start + 600) end = split + 1
      }
      const part = text.slice(start, end)
      chunks.push({ start, text: part, normalized: normalize(part) })
      if (end === text.length) break
      start = end - 100
    }
    c.put('doc', { source, chunks }, id)
  }
  const paper = await readResearchItem(p.key)
  if (p.standalone) {
    if (paper.type !== 'note' || paper.parent) invalid('笔记归属变化')
    add('note', p.key, paper.note, { date: paper.date || undefined })
    return m
  }
  if (!paper.type || ['attachment', 'annotation', 'note'].includes(paper.type)) invalid('条目已变化')
  add('title', p.key, paper.title)
  add('abstract', p.key, paper.abstract)
  if (!sources.some((k) => kinds.slice(2).includes(k))) return m
  const children = await retrievalPages({ parent: p.key }, signal)
  for (const n of children) if (n.type === 'note') add('note', n.key, n.note, { date: n.date || undefined })
  const files = children.filter((f) => f.type === 'attachment' && (!p.attachment || p.attachment === f.key))
  if (p.attachment && !files.length) invalid('指定附件已不可用')
  if (sources.includes('fulltext')) {
    let candidates = files.filter((f) => p.attachment || !f.mime || /pdf|epub|html|^text\//i.test(f.mime))
    // 同一篇文献可同时挂原文、中文译本等正文附件：全量（PDF/EPUB）都参与检索。
    // 网页快照与 PDF 是同一篇文章的两种抓取，仅在没有 PDF/EPUB 时兜底，避免重复命中。
    const documents = candidates.filter((f) => /pdf|epub/i.test(f.mime ?? ''))
    if (documents.length) candidates = documents
    if (!candidates.length) m.warnings.push(files.length ? '附件无全文索引' : '缺少正文附件')
    const seen = new Set<string>()
    for (const file of candidates) {
      const full = await getItemFulltext(file.key)
      if (!full) {
        m.warnings.push(`附件「${file.title || file.key}」无全文索引`)
        continue
      }
      const revision = full.revision ?? hash(full.content)
      // 两份附件抽取出的正文完全一致（如重复导入的同一份 PDF）时只建一份文档。
      if (seen.has(revision)) continue
      seen.add(revision)
      add('fulltext', file.key, full.content, {
        attachment: file.key,
        attachmentTitle: file.title || file.key,
        revision,
        truncated: full.truncated,
      })
      if (full.truncated) m.warnings.push('全文截断')
      // 深度判定任务（统计/关联）只需一份正文，避免原文与译本同时挤占字数预算。
      if (options.singleFulltext) break
    }
  }
  if (sources.some((k) => k.startsWith('annotation'))) {
    for (const f of files) {
      for (const row of await retrievalPages({ parent: f.key, type: 'annotation' }, signal)) {
        const v = row.annotation
        if (!v) {
          m.warnings.push('标注格式无法读取')
          continue
        }
        const extra = { attachment: f.key, pageLabel: v.pageLabel, date: row.date || undefined }
        add('annotationText', v.key, v.text, extra)
        add('annotationComment', v.key, v.comment, extra)
      }
    }
  }
  return m
}
