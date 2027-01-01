import { getItemFulltext, readResearchItem } from '../zotero/client.js'
import { currentLibrary } from '../zotero/config.js'
import { normalizeIndexedText } from '../zotero/indexedText.js'
import { getReviewEvidence, requireReviewEvidenceId, requireReviewRun } from '../zotero/review-evidence.js'
import { hash, invalid, openStore, string, type Args } from './store.js'
import type { Entry, Preview, Snapshot, Source } from './types.js'

function key(value: unknown) {
  if (typeof value !== 'string' || !/^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/u.test(value)) invalid('条目键无效')
  return value
}

async function resolveSource(input: unknown): Promise<Source & { start?: number; revision?: string }> {
  const s = input as Source
  if (s?.kind === 'review') {
    const run = requireReviewRun(s.run)
    const record = await getReviewEvidence(run, requireReviewEvidenceId(s.citation))
    if (!record) invalid('综述记录已失效，请重新选取原文')
    if ((record.library ?? '') !== currentLibrary()) invalid('综述来源不属于当前文库')
    return { kind: 'review', sourceKey: record.attachmentKey, paperKey: record.key, run,
      citation: record.id, quote: record.excerpt, start: record.start, revision: record.revision }
  }
  if (!s || !['note', 'annotation', 'selection', 'abstract'].includes(s.kind)) invalid('证据类型无效')
  return { kind: s.kind, sourceKey: key(s.sourceKey), paperKey: s.paperKey && key(s.paperKey),
    attachmentKey: s.attachmentKey && key(s.attachmentKey), version: s.version,
    quote: s.quote === undefined ? undefined : string(s.quote, 32000) }
}

// Map normalized UTF-16 offsets back to the exact indexed substring, including line breaks.
export function positions(content: string, quote: string) {
  // 与出口归一化同一套折叠：归一化删掉的字间空格、修正过的数字形近字，
  // 在复核时两边一致，所以展示用的干净 quote 仍能在原始索引上定位。
  const clean = (s: string) => normalizeIndexedText(s.normalize('NFKC')).replace(/[\s\u00ad\u200b-\u200d\ufeff]/gu, '')
  const needle = clean(quote)
  if (!needle) return []
  const offsets: number[] = []
  let normalized = ''
  // 逐字符折叠看不到邻字：数字形近字（0.O1 的 O）在这里用相邻原文补上下文，
  // 与整段 normalizeIndexedText 的规则保持一致。
  const chars = Array.from(content)
  const starts: number[] = []
  let cursor = 0
  for (const char of chars) { starts.push(cursor); cursor += char.length }
  const near = (value: string | undefined) => (value ?? '').normalize('NFKC')
  for (let k = 0; k < chars.length; k++) {
    const char = chars[k]!
    let part = clean(char)
    if (part.length === 1 && 'OolI'.includes(part)) {
      const prev = near(chars[k - 1]).slice(-1)
      const next = near(chars[k + 1]).slice(0, 1)
      if (/[0-9.]/u.test(prev) && /[0-9]/u.test(next)) part = part === 'O' || part === 'o' ? '0' : '1'
    }
    const start = starts[k]!
    normalized += part
    for (let i = 0; i < part.length; i++) offsets.push(start)
  }
  const ranges: [number,number][] = []
  for (let i = normalized.indexOf(needle); i >= 0 && ranges.length < 10; i = normalized.indexOf(needle, i + 1)) {
    const last = offsets[i + needle.length - 1]
    const end = last + (content.codePointAt(last)! > 65535 ? 2 : 1)
    if (clean(content.slice(offsets[i], end)) === needle) ranges.push([offsets[i], end])
  }
  return ranges
}

export async function preview(input: unknown, old?: Entry, replacement?: unknown, partialAnnotation = false): Promise<Preview> {
  const source = old ?? await resolveSource(input)
  const { sourceKey, kind, run, citation } = source
  const item = await readResearchItem(sourceKey)
  if (old?.uri && item.uri !== old.uri) invalid('来源文库身份已变化，已停止定位')
  if (old && (kind === 'visual' || kind === 'ocr')) {
    if (item.type !== 'attachment') invalid('原条目类型已变化')
    const paperKey = item.parent || item.key
    if (old.paperKey && old.paperKey !== paperKey && old.paperKey !== item.key) invalid('来源所属文献已变化')
    const paper = paperKey === item.key ? item : await readResearchItem(key(paperKey))
    const visual = old.visual
      ? {
          ...old.visual,
          anchor: {
            ...old.visual.anchor,
            attachmentVersion: item.version,
          },
        }
      : undefined
    const snapshot: Snapshot = {
      kind,
      sourceKey,
      paperKey,
      library: currentLibrary(),
      uri: item.uri,
      title: paper.title || old.title || item.title || paperKey,
      version: item.version,
      revision: old.revision,
      attachmentKey: item.key,
      attachmentVersion: item.version,
      quote: old.quote,
      hash: old.hash,
      before: old.before,
      after: old.after,
      start: old.start,
      end: old.end,
      page: old.page,
      rects: old.rects,
      ...(visual ? { visual } : {}),
    }
    const changed = old.attachmentVersion !== undefined && old.attachmentVersion > 0 && item.version !== old.attachmentVersion
    return {
      reason: changed ? '附件版本已变化，请核对后重新绑定' : '',
      matches: [snapshot],
    }
  }
  const annotation = item.annotation
  const isText = kind === 'review' || kind === 'selection'
  const abstract = kind === 'abstract'
  if (abstract && (!item.type || item.parent || source.attachmentKey || ['note', 'annotation', 'attachment'].includes(item.type)))
    invalid('摘要必须来自文献主条目')
  if ((kind === 'note' && item.type !== 'note') || (kind === 'annotation' && !annotation) ||
      (isText && item.type !== 'attachment')) invalid('原条目类型已变化')
  const attachment = annotation ? await readResearchItem(key(item.parent)) : isText ? item : undefined
  if (attachment && (attachment.type !== 'attachment' || (source.attachmentKey && source.attachmentKey !== attachment.key))) {
    invalid('标注所属附件已变化')
  }
  const paperKey = (attachment ?? item).parent || (attachment ?? item).key
  if (source.paperKey && source.paperKey !== paperKey && source.paperKey !== attachment?.key) invalid('来源所属文献已变化')
  const paper = paperKey === item.key ? item : await readResearchItem(key(paperKey))
  const full = isText ? await getItemFulltext(sourceKey) : null
  if (isText && !full) invalid('附件没有可核验的全文索引，请先在 Zotero 建立索引')
  const content = abstract ? item.abstract : full?.content ?? annotation?.text ?? item.note
  const annotationComment = annotation?.comment || undefined
  if (!content.trim() && !annotationComment) invalid('来源没有可保存的文本')
  const partialNote = kind === 'note' && (old ? old.before !== '' || old.after !== '' : !!source.quote)
  const excerpt = isText || abstract || partialNote || (kind === 'annotation' && (partialAnnotation || (old && old.end - old.start < content.length)))
  if (!excerpt && content.length > 64000) invalid('原文超过 64000 字，请选取需要的片段')
  const revision = abstract ? hash(content) : full?.revision ?? hash(JSON.stringify([item.version, content, annotationComment, annotation?.position]))
  const quote = replacement === undefined ? source.quote : string(replacement, 32000)
  let ranges: [number, number][] = [[0, content.length]]
  if (excerpt) {
    if (!quote) invalid('请选取原文')
    if (old && old.revision === revision && replacement === undefined &&
        content.slice(old.start, old.end) === old.quote) {
      ranges = [[old.start, old.end]]
    } else if (!old && source.kind === 'review' && source.revision === revision && source.start !== undefined
        && content.slice(source.start, source.start + quote.length) === quote) {
      ranges = [[source.start, source.start + quote.length]]
    } else ranges = positions(content, quote)
  }
  // Do not treat a reader comment as a quotation. Context is optional when the PDF is unindexed.
  let context: {before: string; after: string} | undefined
  if (annotation && attachment && content.trim()) {
    const indexed = await getItemFulltext(attachment.key).catch(() => null)
    if (indexed) {
      const occurrences = positions(indexed.content, content)
      if (occurrences.length === 1) {
        const [start, end] = occurrences[0]
        context = { before: indexed.content.slice(Math.max(0, start - 160), start), after: indexed.content.slice(end, end + 160) }
      }
    }
  }
  const matches = ranges.map(([start, end]): Snapshot => ({
    kind, sourceKey, paperKey, run, citation, library: currentLibrary(), uri: item.uri,
    title: paper.title || item.title || item.note.slice(0, 60) || paperKey,
    version: item.version, revision, attachmentKey: attachment?.key, attachmentVersion: attachment?.version,
    quote: content.slice(start, end), hash: hash(content.slice(start, end)), start, end,
    before: content.slice(Math.max(0, start - 160), start), after: content.slice(end, end + 160),
    ...context, annotationComment, page: annotation?.position ? annotation.position.pageIndex + 1 : undefined,
    rects: annotation?.position?.rects,
  }))
  const changed = (!abstract && source.version !== undefined && item.version !== source.version) ||
    ('revision' in source && source.revision !== undefined && revision !== source.revision) ||
    (old && old.attachmentVersion !== attachment?.version) || replacement !== undefined ||
    (kind === 'annotation' && source.quote && !content.includes(source.quote))
  const reason = !matches.length ? '原文未匹配，可能已修改或超出全文上限'
    : matches.length > 1 ? '存在重复段落，请根据上下文选择位置'
    : changed ? old ? '来源版本或摘录已变化，请核对后重新绑定' : '来源版本已变化，请核对当前原文后保存' : ''
  return { reason, matches }
}

export function fingerprint(s: Snapshot) { return hash(JSON.stringify(s)) }
export async function evidenceAction(args: Args) {
  const store = await openStore()
  try {
    switch (args.action) {
      case 'tags': return store.catalog()
      case 'changeTag': return store.changeTag(args)
      case 'list': return store.list(args)
      case 'detail': return { history: store.history(store.get(args.id).id), usages: store.usages(args.id) }
      case 'remove': return store.remove(args.id, args.expectedVersion)
      case 'edit':
        store.get(args.id)
        return store.write(args)
      case 'preview':
      case 'save': {
        const old = args.id === undefined ? undefined : store.get(args.id)
        if (old && args.expectedVersion !== undefined && old.versionNumber !== args.expectedVersion) {
          invalid('证据已更新，请重新打开')
        }
        if (!old && args.replacement !== undefined) invalid('仅已保存证据可重新绑定')
        const result = await preview(args.source, old, args.replacement)
        if (args.action === 'preview') return { ...result, matches: result.matches.map(s => ({ ...s, token: fingerprint(s) })) }
        const selected = result.matches.find(s => fingerprint(s) === args.token)
        if (!selected) invalid('来源已变化，请重新核对原文')
        return store.write(args, selected)
      }
      default: invalid('未知证据操作')
    }
  } finally { store.close() }
}
