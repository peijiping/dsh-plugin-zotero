import { normalizeResearchAccess } from './access.js'
import { randomUUID } from 'node:crypto'
import { getItemDetail, listCollections, listItems, listSavedSearchItems } from '../zotero/client.js'
import { getSettings } from '../zotero/config.js'
import { normalizeIndexedText } from '../zotero/indexedText.js'
import { itemKey, loadWork } from './artifacts.js'
import { templates,noteReceipt } from './preferences.js'
import { comparisonAction, researchList, findingUses } from './comparison.js'
import { invalid, string, type Args, type Store } from './store.js'
import { builtins, paperTitle, proofsOf, type Paper, type Work } from './work.js'
import type { MatrixReport } from './matrix.js'

export function names(value: unknown, max = 1000): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.length || value.length > max) invalid('请选择 1–' + max + ' 项')
  const result = value.map((v) => string(v))
  if (result.some((x) => !x) || new Set(result).size !== result.length) invalid('选择为空或重复')
  return result
}
export function numberOf(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    invalid('版本或范围参数无效')
  return value
}
export function page<T>(items: T[], a: Args) {
  const offset = numberOf(a.offset ?? 0),
    limit = numberOf(a.limit ?? 20, 1, 50)
  return {
    total: items.length,
    items: items.slice(offset, offset + limit),
    next: offset + limit < items.length ? offset + limit : null,
  }
}
export function selected(w: Work, a: Args) {
  const ids = names(a.rows),
    fields = names(a.fields, 30)
  const rows = ids.length ? w.rows.filter((r) => ids.includes(r.id)) : w.rows
  if ((ids.length && rows.length !== ids.length) || fields.some((f) => !w.fields.includes(f)))
    invalid('行或字段与版本不匹配')
  return { rows, fields: fields.length ? fields : w.fields }
}

const views = new Map<string, Map<string, { at: number; data: Args }>>()
export function reportView(library: string, a: Args) {
  const session = string(a.session),
    panel = string(a.panel)
  if (!session || !panel) invalid('缺少会话或面板')
  const now = Date.now()
  for (const [key, entries] of views) {
    for (const [id, view] of entries) if (now - view.at > 35000) entries.delete(id)
    if (!entries.size) views.delete(key)
  }
  const panels = views.get(session) ?? new Map()
  if (a.data) panels.set(panel, { at: now, data: { ...(a.data as Args), library } })
  else panels.delete(panel)
  views.set(session, panels)
  return true
}
function context(session: string) {
  return Array.from(views.get(session)?.values() ?? [])
    .filter((v) => Date.now() - v.at < 35000)
    .map((v) => v.data)
}
export function currentView(session: string, library: string, type: string) {
  const matches = context(session).filter((v) => v.library === library && v.type === type)
  if (matches.length !== 1) invalid('无法唯一确定当前面板，请加入对话或指定文献键')
  return matches[0]
}
async function collections() {
  const all = await listCollections()
  return all.map((c) => {
    let path = c.name,
      parent = c.parentKey
    const seen = new Set([c.key])
    while (parent && !seen.has(parent)) {
      seen.add(parent)
      const p = all.find((v) => v.key === parent)
      if (!p) break
      path = p.name + ' / ' + path
      parent = p.parentKey
    }
    return { ...c, path }
  })
}
export async function resolvePapers(a: Args, session: string, signal: AbortSignal) {
  const view = a.current ? currentView(session, string(a.library ?? ''), string(a.current)) : undefined
  if (view && (!Array.isArray(view.keys) || !view.keys.length))
    invalid('当前没有选中文献：请询问用户是先勾选条目，还是改查整个文库；不要用当前分类代替选中，也不要擅自改为整库')
  const keys = names(view?.keys ?? a.paperKeys).map(itemKey)
  const papers = new Map<string, Paper>()
  const tags = names(a.tags, 50)
  const q = string(a.query ?? '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
  const from = numberOf(a.fromYear ?? 0),
    to = numberOf(a.toYear ?? 9999)
  if (from > to) invalid('年份范围无效')
  let unknownYear = 0
  function add(p: Paper) {
    const year = Number(p.year.match(/\d{4}/)?.[0])
    if (!year && (from || to !== 9999)) {
      unknownYear++
      return
    }
    if (year < from || year > to) return
    papers.set(p.key, { ...p, title: paperTitle(p.title) || p.key })
  }
  const collection = a.collection ? itemKey(a.collection) : undefined
  const search = a.savedSearch ? itemKey(a.savedSearch) : undefined
  if (
    (keys.length && (collection || search || q || tags.length)) ||
    (collection && search) ||
    (a.current && a.paperKeys)
  )
    invalid('请指定一组明确的范围，勿混用文献键、当前选择与检索条件')
  if (keys.length) {
    for (const key of keys) {
      signal.throwIfAborted()
      const d = await getItemDetail(key, 'apa')
      if (d.key !== key || ['note', 'annotation', 'attachment'].includes(d.itemType))
        invalid('请选择文献主条目')
      const attachment = a.attachment ?? view?.attachment
      if (attachment && (keys.length !== 1 || !d.attachments.some((v) => v.key === attachment)))
        invalid('指定附件不属于唯一目标文献')
      add({
        key,
        title: d.title,
        year: d.year,
        creators: d.creators.join(', '),
        attachment: attachment ? itemKey(attachment) : undefined,
      })
    }
  } else {
    if (a.attachment) invalid('指定附件需同时指定文献键')
    const scopes = [collection]
    if (collection && a.recursive === true) {
      const all = await collections()
      for (const id of scopes)
        for (const c of all) if (c.parentKey === id && !scopes.includes(c.key)) scopes.push(c.key)
    }
    for (const collectionKey of scopes) {
      let offset = 0
      while (true) {
        signal.throwIfAborted()
        const params = { collectionKey, q, qmode: 'fields' as const, tags, tagMode:a.tagMode==='any'?'any' as const:'all' as const, limit: 100, offset }
        if (search && tags.length) invalid('已保存搜索请单独选择，不叠加标签')
        const batch = search ? await listSavedSearchItems(search, params) : await listItems(params)
        for (const { key, title, year, creators, itemType } of batch.items)
          if (!['attachment', 'annotation', 'note'].includes(itemType)) add({ key, title, year, creators })
        offset += batch.items.length
        if (offset >= batch.total) break
        if (!batch.items.length) invalid('文献列表已变化，请重新检索')
      }
    }
  }
  return { papers: [...papers.values()], unknownYear }
}
export function link(library: string, id: string, extra: Args = {}) {
  const params = new URLSearchParams({ library, id })
  for (const [k, v] of Object.entries(extra)) if (typeof v === 'string') params.set(k, v)
  return 'https://zotero.local/research?' + params
}
export async function searchKnowledge(s: Store, a: Args, session: string, signal: AbortSignal) {
  const query = string(a.query ?? '').toLowerCase()
  const match = (v: string) => v.toLowerCase().includes(query)
  if (a.kind==='template') return page([...builtins.filter(t=>t.columns),...templates(s)]
    .filter(v=>match(v.name)).map(v=>({...v,fields:v.columns.split('\n').map(f=>f.trim()).filter(Boolean)})),a)
  if (a.kind==='tag') return page(s.catalog().filter(v=>match(v.name)),a)
  if (a.kind === 'context')
    return {
      panels: context(session)
        .filter((v) => v.library === s.library)
        .map(({ templates, ...panel }) => {
          const keys = Array.isArray(panel.keys) ? panel.keys : []
          return {
            ...panel,
            ...(panel.type === 'selection'
              ? {
                  selectedCount: keys.length,
                  selectionHint:
                    'selectedCount 与 keys 只统计右侧文献列表中逐条勾选的条目；collection 只是当前浏览分类的键，不代表已选文献。用户明确说“选中的文献”且 selectedCount=0 时，先问一句：请先勾选条目，还是改查整个文库；不得擅自改用 collection 或整库。未提到选中范围时直接按默认整库检索，不要追问范围。',
                }
              : {}),
            templates: Array.isArray(templates) ? templates.map((t) => t.name) : undefined,
          }
        }),
      personalTemplates: templates(s).map(t=>t.name),
      builtins: builtins.filter((t) => t.columns).map((t) => t.name),
      access: normalizeResearchAccess(getSettings().researchAccess),
    }
  if (a.kind === 'collection')
    return page(
      (await collections()).filter((c) => match(c.path)),
      a,
    )
  if (a.kind === 'paper') {
    const { papers, unknownYear } = await resolvePapers(a, session, signal)
    return { ...page(papers, a), unknownYear }
  }
  if (a.kind === 'evidence') {
    // 已保存证据的唯一检索实现：evidenceKind 对应证据类型，field 是旧版 tag 别名。
    const tag = a.tag ?? a.field
    const result = s.list({ ...a, tag, kind: a.evidenceKind })
    return {
      ...result,
      library: s.library,
      total: tag ? (result.counts.find((v) => v.name === tag)?.count ?? 0) : result.total,
      items: result.items.map(({ id, title, versionNumber: rev, kind, status, quote, paperKey, tags, field, visual }) => ({
        id,
        rev,
        versionNumber: rev,
        title,
        kind,
        status,
        excerpt: normalizeIndexedText(quote).slice(0, 160),
        paperKey,
        tags,
        field,
        ...(visual ? { visualMode: visual.mode, imageSha256: visual.imageSha256 } : {}),
        url: link(s.library, id, { kind: 'evidence' }),
      })),
    }
  }
  const list = researchList(s).filter(
    (w) =>
      !!w.archived === (a.archived === true) &&
      (!a.paperKey || w.papers.some((p) => p.key === a.paperKey)) &&
      (!a.kind || a.kind === 'record' || w.kind === a.kind) &&
      (match(w.name) || w.papers.some((p) => match(p.title + ' ' + p.creators))),
  )
  if (a.kind === 'record')
    return page(
      list
        .filter((w) => w.rule && w.records)
        .flatMap((w) =>
          report(s, w).records.map(({ id, rev, created, stale }) => ({
            id: w.id,
            name: w.name,
            record: id,
            rev,
            created,
            stale,
            url: link(s.library, w.id, { record: id }),
          })),
        ),
      a,
    )
  return page(
    list.map(({ id, rev, name, kind, template, fields, papers, waiting, missing, records, issues, archived }) => ({
      id,
      rev,
      name,
      kind,
      template,
      fields,
      papers: papers.length,
      waiting,
      missing,
      records,
      issues,
      archived,
      url: link(s.library, id, { kind }),
    })),
    a,
  )
}
export function report(s: Store, w: Pick<Work, 'id' | 'rev'>) {
  return comparisonAction(s, { action: 'matrix-preview', id: w.id, rev: w.rev }) as MatrixReport
}
export function matrixLog(store:Store,id:string){
        return store.db
          .prepare(
            `SELECT r.rev,a.created,json_extract(r.body,'$.changes') AS changes
          FROM matrix_rule r JOIN artifact a ON a.library=r.library AND a.id=r.artifact_id AND a.rev=r.rev
          WHERE r.library=? AND r.artifact_id=? ORDER BY r.rev DESC`,
          )
          .all(store.library, id)
          .map((x) => ({ ...x, changes: JSON.parse(String(x.changes)) ?? [] }))
}
type ReadCache = { latest?: Work; work?: Work; checks?: MatrixReport }
export function readKnowledge(s: Store, a: Args, cache: ReadCache = {}) {
  const id = string(a.id)
  const rev = a.rev === undefined ? undefined : numberOf(a.rev, 1)
  if (a.kind === 'evidence') {
    const e = s.get(id, rev)
    return {
      id,
      rev: e.versionNumber,
      current: s.get(id).versionNumber,
      title: e.title,
      paperKey: e.paperKey,
      kind: e.kind,
      sourceKey: e.sourceKey,
      attachment: e.attachmentKey,
      quote: e.quote,
      page: e.page,
      tags: e.tags,
      status: e.status,
      archived: e.archived,
      ...(a.comments
        ? { personalJudgment: e.judgment, comment: e.annotationComment, purpose: e.purpose }
        : {}),
      ...(a.history ? { usages: s.usages(id), versions: s.history(id).map((x) => x.versionNumber) } : {}),
      ...(e.visual
        ? {
            visual: {
              visualId: e.visual.visualId,
              mode: e.visual.mode,
              imageSha256: e.visual.imageSha256,
              caption: e.visual.caption,
              anchor: e.visual.anchor,
              structured: e.visual.structured,
              ...(e.visual.structured.kind === 'chart' && e.visual.structured.estimatedValues.length > 0
                ? { estimateWarning: '包含由图形目测估读的数值（estimatedValues），禁止作为已报告精确数值引用或写入数值列' }
                : {}),
            },
          }
        : {}),
      url: link(s.library, id, { kind: 'evidence' }),
    }
  }
  if(a.kind==='log') return page(matrixLog(s,id),a)
  if(a.kind==='uses') {
    const rows=names(a.rows), fields=names(a.fields,30)
    return page(findingUses(s,{id}).filter(v=>(!rows.length||rows.includes(String(v.sourceRow))) &&
      (!fields.length||fields.includes(String(v.sourceField)))).map(v=>({...v,url:link(s.library,String(v.id),{
        kind:'matrix',row:v.row,field:v.field,record:v.record
      })})),a)
  }
  const latest = (cache.latest ??= loadWork(s, id))
  if (a.record) {
    const { record, work } = comparisonAction(s, { action: 'comparison-open', id, record: a.record }) as {
      record: MatrixReport['records'][number]
      work: Work
    }
    return {
      id,
      name: work.name,
      rule: work.rule,
      record,
      stale: report(s, latest).records.find((x) => x.id === a.record)?.stale,
      url: link(s.library, id, { record: a.record }),
    }
  }
  const w = (cache.work ??= rev && rev !== latest.rev ? loadWork(s, id, rev) : latest)
  const { rows, fields } = selected(w, a)
  const checks = w.rule && w.rev === latest.rev ? (cache.checks ??= report(s, w)) : undefined
  const batch = page(rows, a)
  return {
    id,
    rev: w.rev,
    current: latest.rev,
    name: w.name,
    kind: w.kind,
    template: w.template,
    noteReceipt:w.kind==='card' && a.history ? noteReceipt(s,w.id):undefined,
    rule: w.rule,
    archived: w.archived,
    fields,
    url: link(s.library, id, { kind: w.kind }),
    ...(a.history
      ? {
          versions: s.db
            .prepare('SELECT rev,created FROM artifact WHERE library=? AND id=? ORDER BY rev DESC')
            .all(s.library, id),
          records: checks?.records.map(({ id, rev, stale }) => ({ id, rev, stale })),
        }
      : {}),
    ...batch,
    items: batch.items.map((r) => {
      const result = checks?.results.find((v) => v.id === r.id)
      return {
        row: r.id,
        subject: r.subject,
        paper: r.paper,
        status: result?.state,
        reason: result?.reason,
        study: result?.study ?? r.decision?.study,
        rationale:r.decision?.rationale,
        excluded:r.decision?.excluded,
        checked:r.decision?.checked,
        delta:result?.delta,
        cells: fields.map((field) => {
          const j = w.fields.indexOf(field),
            c = r.cells[j],
            issue = result?.issues.find((v) => v.col === j)
          return {
            field,
            value: c.value,
            state: c.state,
            reason: c.reason,
            locked: c.locked,
            warning: c.warning,
            issue: issue?.reason,
            binding: r.decision?.links[j],
            proofs: proofsOf(c).map(
              ({ kind, key, revision, label, quote, evidenceId, evidenceRev, attachment }) => ({
                kind,
                key,
                revision,
                label,
                quote: a.quotes === false ? undefined : quote,
                evidenceId,
                evidenceRev,
                attachment,
              }),
            ),
            history: a.history ? c.history : undefined,
            url: link(s.library, id, { kind: w.kind, row: r.id, field }),
          }
        }),
      }
    }),
  }
}

export function referenceTargets(s: Store, reference: unknown): Args[] {
  const row = s.db
    .prepare('SELECT body FROM research_reference WHERE library=? AND id=?')
    .get(s.library, string(reference))
  if (!row) invalid('知识库引用已失效，请重新选择')
  return JSON.parse(String(row.body))
}

// Immutable manifests keep drafts short and preserve exact revisions across restarts.
export function referenceAction(s: Store, a: Args) {
  s.db.exec(
    'CREATE TABLE IF NOT EXISTS research_reference(library TEXT,id TEXT,body TEXT NOT NULL,PRIMARY KEY(library,id))',
  )
  if (a.action === 'reference-create') {
    if (!Array.isArray(a.refs) || !a.refs.length || a.refs.length > 1000) invalid('请选择 1–1000 项')
    const refs = a.refs.map((ref: Args) => {
      const id = string(ref.id),
        rev = numberOf(ref.rev, 1)
      if (ref.kind === 'evidence') s.get(id, rev)
      else selected(loadWork(s, id, rev), ref)
      return {
        id,
        rev,
        kind: ref.kind,
        rows: ref.rows,
        fields: ref.fields,
        record: ref.record,
        comments: ref.comments === true,
      }
    })
    const id = randomUUID()
    s.db.prepare('INSERT INTO research_reference VALUES(?,?,?)').run(s.library, id, JSON.stringify(refs))
    return id
  }
  const refs = referenceTargets(s, a.reference)
  let index = numberOf(a.index ?? 0),
    offset = numberOf(a.offset ?? 0)
  if (index >= refs.length) invalid('引用序号越界')
  const changed =
    a.action === 'reference-get' && !index && !offset
      ? refs.filter((v) => {
          if (v.record) return false
          const sql =
            v.kind === 'evidence'
              ? 'SELECT max(version) AS rev FROM evidence WHERE library=? AND id=?'
              : 'SELECT max(rev) AS rev FROM artifact WHERE library=? AND id=?'
          return s.db.prepare(sql).get(s.library, string(v.id))?.rev !== v.rev
        }).length
      : 0
  const items: unknown[] = []
  let size = 0,
    cache: ReadCache = {}
  while (index < refs.length && size < 12000 && items.length < 20) {
    const ref = refs[index]
    const result = readKnowledge(s, { ...ref, offset, limit: 1, quotes: a.quotes === true }, cache)
    if ('items' in result && !result.items.length) invalid('引用范围为空，请重新选择')
    items.push(result)
    size += JSON.stringify(result).length
    if ('next' in result && result.next) {
      offset = result.next
      continue
    }
    index++
    offset = 0
    cache = {}
  }
  return {
    reference: a.reference,
    library: s.library,
    count: refs.length,
    changed,
    items,
    next: index < refs.length ? { index, offset } : null,
  }
}
