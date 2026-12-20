import { checkRetrievalAccess } from '../../zotero/client.js'
import { invalid, string, type Args, type Store } from '../store.js'
import type { Runtime } from '../tasks.js'
import { names } from '../knowledge.js'
import { Cache } from './store.js'
import { scope, collect, type Document } from './sources.js'
import { search, citation } from './search.js'
import { job, rows, subset, surveyEvidence } from './jobs.js'

export function handles(action: string, a: Args) {
  return (
    (action === 'search' && ['scope', 'passage'].includes(String(a.kind))) ||
    (action === 'read' && ['passage', 'survey'].includes(String(a.kind))) ||
    (action === 'plan' && ['survey', 'index'].includes(String(a.operation))) ||
    (['run', 'task'].includes(action) && String(a.task).startsWith('retrieval-'))
  )
}

export async function retrieval(store: Store, action: string, a: Args, r: Runtime) {
  await checkRetrievalAccess()
  const c = new Cache(store, r.session)
  try {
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
          ? ['operation', 'scopeId', 'question', 'criterion', 'model', 'provider']
          : action === 'read'
            ? a.kind === 'survey'
              ? ['kind', 'resultSetId', 'bucket', 'offset', 'limit']
              : ['kind', 'runId', 'citationIds']
            : undefined
    if (allowed && Object.keys(a).some((k) => k !== 'library' && !allowed.includes(k)))
      invalid('参数与检索操作不匹配，禁止混用不同范围')
    if (action === 'search' && a.kind === 'scope') {
      if (a.resultSetId && Object.keys(a).some((k) => !['library', 'kind', 'resultSetId', 'bucket'].includes(k)))
        invalid('追问分组不能混用其他范围')
      const s = a.resultSetId ? subset(c, a) : await scope(a, r.session, r.signal)
      return {
        scopeId: c.put('scope', s),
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
