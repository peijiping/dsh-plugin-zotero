import { checkRetrievalAccess } from '../../zotero/client.js'
import { invalid, string, type Args, type Store } from '../store.js'
import type { Runtime } from '../tasks.js'
import { names } from '../knowledge.js'
import { Cache } from './store.js'
import { scope, collect, type Document } from './sources.js'
import { search, citation } from './search.js'
import { job, rows, subset, surveyEvidence } from './jobs.js'
import { relatedSearch } from './related.js'

export function handles(action: string, a: Args) {
  return (
    (action === 'search' && ['discover', 'scope', 'passage', 'related'].includes(String(a.kind))) ||
    (action === 'read' && ['passage', 'survey'].includes(String(a.kind))) ||
    (action === 'plan' && ['survey', 'index', 'relate'].includes(String(a.operation))) ||
    (['run', 'task'].includes(action) && String(a.task).startsWith('retrieval-'))
  )
}

export async function retrieval(store: Store, action: string, a: Args, r: Runtime): Promise<unknown> {
  await checkRetrievalAccess()
  const c = new Cache(store, r.session)
  try {
    if (action === 'search' && a.kind === 'related') {
      const allowedRelated = [
        'kind',
        'relation',
        'paperKey',
        'current',
        'claim',
        'question',
        'termGroups',
        'wholeLibrary',
        'collection',
        'recursive',
        'tags',
        'tagMode',
        'savedSearch',
        'paperKeys',
        'attachment',
        'attachments',
        'sources',
        'fromYear',
        'toYear',
        'useCache',
        'refresh',
        'expand',
        'annotate',
      ]
      const bad = Object.keys(a).filter((k) => k !== 'library' && !allowedRelated.includes(k))
      if (bad.length) invalid('kind=related 参数无效，不支持 ' + bad.join(', '))
      return await relatedSearch(c, a, r)
    }
    const discover = action === 'search' && a.kind === 'discover'
    // 模型常把“已有范围 + 问题”误写成 kind=scope。只有 scopeId 和检索条件同时存在
    // 时语义才唯一（在既有范围内检索），按 passage 处理，避免整轮反复报错。
    if (
      action === 'search' &&
      a.kind === 'scope' &&
      a.scopeId !== undefined &&
      (a.question !== undefined || a.termGroups !== undefined || a.intent !== undefined || a.mode !== undefined)
    )
      a = { ...a, kind: 'passage' }
    // 模型也常把「新建范围 + 直接检索」写成 kind=scope（没有 scopeId）。未显式给出
    // scopeId/runId 且同时带 question/termGroups 时，语义唯一：建范围后立即检索。
    const inlineScope =
      action === 'search' &&
      a.kind === 'scope' &&
      a.scopeId === undefined &&
      a.runId === undefined &&
      (a.question !== undefined || a.termGroups !== undefined)
    const { question = a.query, termGroups, mode, intent, limit, offset, ...range } = a
    if (discover || inlineScope) {
      if (range.query !== undefined) {
        if (question !== undefined && question !== range.query)
          invalid(discover ? 'discover 只传 question，不能混合题录过滤与原文检索' : '检索请传 question，不能混合 query 题录过滤')
        delete range.query
      }
      a = { ...range, kind: 'scope' }
    }
    const allowed =
      action === 'search'
        ? a.kind === 'scope'
          ? [
              'kind',
              'resultSetId',
              'bucket',
              'wholeLibrary',
              'collection',
              'recursive',
              'tags',
              'savedSearch',
              'paperKeys',
              'attachment',
              'attachments',
              'current',
              'sources',
              'fromYear',
              'toYear',
              'tagMode',
            ]
          : a.runId
            ? ['kind', 'runId', 'limit', 'offset']
            : ['kind', 'scopeId', 'question', 'intent', 'termGroups', 'sources', 'mode', 'limit', 'offset']
        : action === 'plan'
          ? a.operation === 'relate'
            ? ['operation', 'runId', 'question', 'criterion', 'model', 'provider']
            : ['operation', 'scopeId', 'question', 'criterion', 'model', 'provider']
          : action === 'read'
            ? a.kind === 'survey'
              ? ['kind', 'resultSetId', 'bucket', 'offset', 'limit']
              : ['kind', 'runId', 'citationIds']
            : undefined
    const unsupported = allowed ? Object.keys(a).filter((k) => k !== 'library' && !allowed.includes(k)) : []
    if (unsupported.length) {
      if (action === 'search' && a.kind === 'scope') {
        if (a.runId !== undefined)
          invalid('kind=scope 不接受 runId：继续翻页请用 kind=passage + runId + offset（可传 limit）')
        if (a.scopeId !== undefined)
          invalid(
            'kind=scope 不接受 scopeId / limit / offset：按问题检索请用 kind=passage(scopeId, question, termGroups)；继续翻页请用 kind=passage(runId, offset, limit)；新建范围只用 kind=scope + 范围字段（省略范围即整库）',
          )
        if (a.limit !== undefined || a.offset !== undefined)
          invalid(
            'kind=scope 只固定范围，不接受 limit/offset；按问题检索请用 kind=passage + scopeId + question（或 discover），续页请用 kind=passage + runId + offset',
          )
        invalid('kind=scope 只固定范围、不接受检索条件；按问题检索请改用 kind=passage 并传入 scopeId、question、termGroups')
      }
      invalid('参数与检索操作不匹配，禁止混用不同范围')
    }
    if (action === 'search' && a.kind === 'scope') {
      if (a.resultSetId && Object.keys(a).some((k) => !['library', 'kind', 'resultSetId', 'bucket'].includes(k)))
        invalid('追问分组不能混用其他范围')
      const s = a.resultSetId ? subset(c, a) : await scope(a, r.session, r.signal)
      const scopeId = c.put('scope', s)
      if (discover || inlineScope) {
        const hit = await search(
          c,
          {
            library: store.library,
            scopeId,
            question,
            termGroups,
            mode,
            intent: discover ? (intent ?? 'discover') : intent,
            limit,
            offset,
          },
          r,
        )
        return { ...hit, scopeId, range: s.label }
      }
      return {
        scopeId,
        label: s.label,
        sources: s.sources,
        enumeration: 'complete',
        papers: s.members.filter((p) => !p.standalone).length,
        standaloneNotes: s.members.filter((p) => p.standalone).length,
        coverage: '材料将在检索时检查',
      }
    }
    if (action === 'search') return await search(c, a, r)
    if (action === 'read') {
      if (a.kind === 'survey') return rows(c, a)
      const ids = names(a.citationIds, 10)
      if (!ids.length) invalid('请提供引用编号')
      return { items: ids.map((id) => citation(c, a.runId, id)) }
    }
    return await job(store, c, action, a, r)
  } finally {
    c.db.close()
  }
}

export async function openRetrieval(store: Store, a: Args, signal: AbortSignal) {
  await checkRetrievalAccess()
  const c = new Cache(store, string(a.session))
  try {
    if (a.kind === 'survey') return rows(c, { ...a, resultSetId: a.id })
    const d = a.kind === 'passage' ? citation(c, a.id, a.citation) : surveyEvidence(c, a.id, a.citation)
    const m = await collect(
      c,
      {
        key: d.paperKey,
        title: d.title,
        attachment: d.attachment,
        standalone: d.kind === 'note' && d.paperKey === d.key,
      },
      [d.kind],
      signal,
    )
    if (
      !m.ids.some((id) => {
        const s = c.get<Document>('doc', id).source
        return s.key === d.key && s.revision === d.revision
      })
    )
      invalid('原文已变化，请重新检索')
    return {
      abstractSource:
        d.kind === 'abstract' ? { title: d.title, quote: d.quote, before: d.before, after: d.after } : undefined,
      key: d.kind === 'note' ? d.key : d.paperKey,
      id: 'R-' + d.key,
      library: store.library,
      attachmentKey: d.attachment,
      annotationKey: d.kind.startsWith('annotation') ? d.key : undefined,
      quote: d.kind === 'note' ? d.quote : undefined,
      ...(d.kind === 'fulltext'
        ? {
            review: { id: '原文', revision: d.revision, excerpt: d.quote, start: d.start, end: d.end },
            contextQuote: d.quote,
            pdfRange: { start: d.start, end: d.end },
          }
        : {}),
    }
  } finally {
    c.db.close()
  }
}
