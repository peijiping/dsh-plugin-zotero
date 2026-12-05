import { nativeNoteEvidenceHref, nativeNoteEvidenceTarget, type NoteEvidenceLinkTarget } from '../zotero/note-evidence-link.js'
import { getNoteAnnotationData, ZoteroError } from '../zotero/client.js'
import { runInLibrary } from '../zotero/config.js'

const ID = 'E[1-9]\\d{0,5}\\.[1-9]\\d{0,5}|E-[0-9a-f]{12}|N-[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}'
const CITATION = new RegExp(`\\[(${ID}|Z[1-9]\\d{0,5}\\.[1-9]\\d{0,5})\\]`, 'gu')
const SOURCE = new RegExp(`\\[(${ID})\\]\\((https://zotero-evidence\\.invalid/[A-Za-z0-9_-]{1,2400})\\)`, 'gu')
const PREFIX = 'https://zotero-evidence.invalid/'

function escapeAttribute(value: string): string {
  return value.replace(/&/gu, '&amp;').replace(/"/gu, '&quot;').replace(/</gu, '&lt;')
}

function sourceTarget(href: string, id: string): NoteEvidenceLinkTarget | null {
  try {
    const target = JSON.parse(Buffer.from(href.slice(PREFIX.length), 'base64url').toString('utf8'))
    if (target?.id !== id || (id.startsWith('N-') && id !== `N-${target.key}`)) return null
    return nativeNoteEvidenceHref(target) ? target : null
  } catch { return null }
}

/** Read only the calling session's submitted references, never assistant guesses or other chats. */
export function noteEvidenceSources(messages: readonly unknown[]): Map<string, string | null> {
  const sources = new Map<string, string | null>()
  const add = (id: string, href: string) => {
    const previous = sources.get(id)
    sources.set(id, previous === undefined || previous === href ? href : null)
  }
  for (const message of messages) {
    const entry = message as { role?: string; content?: unknown }
    if (entry?.role !== 'user' || !Array.isArray(entry.content)) continue
    const text = entry.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
    for (const ref of text.matchAll(/<zotero-ref>\s*([\s\S]*?)<\/zotero-ref>/gu)) {
      const body = ref[1]
      // The first batch starts a new numbering scope; later batches extend that same scope.
      if (/^(?:【笔记与标注汇总】\s*第\s*1\/|\[Notes & annotations\] Batch 1\/)/mu.test(body)) sources.clear()
      const explicit = new Set<string>()
      for (const match of body.matchAll(SOURCE)) {
        const target = sourceTarget(match[2], match[1])
        const href = target && nativeNoteEvidenceHref(target)
        if (href) { add(match[1], href); explicit.add(match[1]) }
      }
      // Notes in a digest have item keys rather than PDF annotation links.
      for (const match of body.matchAll(new RegExp(`(?:笔记 key |note key )([23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8})[ \\t　]+\\[(${ID})\\]`, 'gu'))) {
        const href = nativeNoteEvidenceHref({key: match[1]})
        if (href && !explicit.has(match[2])) add(match[2], href)
      }
    }
  }
  return sources
}

/** Change text nodes only. Existing citations, annotations, code and unrelated links round-trip. */
export function linkNoteEvidence(html: string, messages: readonly unknown[], annotations?: Map<string, string | null>): { html: string; linked: number; unresolved: string[] } {
  const sources = noteEvidenceSources(messages)
  const unresolved = new Set<string>()
  let linked = 0
  const link = (label: string, id: string): string => {
    if (annotations?.has(id)) {
      const encoded = annotations.get(id)
      if (!encoded) { unresolved.add(id); return label }
      linked++
      return `<span class="highlight" data-annotation="${encoded}">${label}</span>`
    }
    const href = sources.get(id)
    if (!href) { unresolved.add(id); return label }
    linked++
    return `<a href="${escapeAttribute(href)}">${label}</a>`
  }
  // Quoted attributes may contain '>'; splitting on /<[^>]*>/ would corrupt native payloads.
  const tokens = html.split(/(<!--[\s\S]*?-->|<(?:[^>"']|"[^"]*"|'[^']*')*>)/gu)
  const stack: { tag: string; skip: boolean }[] = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.startsWith('<')) {
      // Convert a copied plugin-only anchor into a durable native link as well.
      if (!stack.at(-1)?.skip && /^<a\s/iu.test(token)) {
        const attr = /\bhref\s*=\s*(["'])(.*?)\1/iu.exec(token)
        const label = new RegExp(`^\\[(${ID})\\]$`, 'u').exec(tokens[i + 1] ?? '')
        const convertible = attr && label && (attr[2].startsWith(PREFIX)
          || (annotations?.has(label[1]) && attr[2].replace(/&amp;/gu, '&') === sources.get(label[1])))
        if (convertible && label && /^<\/a\s*>$/iu.test(tokens[i + 2] ?? '')) {
          tokens[i] = ''
          tokens[i + 1] = link(`[${label[1]}]`, label[1])
          tokens[i + 2] = ''
          i += 2
          continue
        }
      }
      const end = /^<\/([a-z][\w-]*)\s*>$/iu.exec(token)
      if (end) {
        const index = stack.map(node => node.tag).lastIndexOf(end[1].toLowerCase())
        if (index >= 0) stack.length = index
        continue
      }
      const start = /^<([a-z][\w-]*)\b/iu.exec(token)
      if (start && !/\/\s*>$/u.test(token) && !/^(?:br|hr|img|input|wbr|source|area|col|embed|link|meta)$/iu.test(start[1])) {
        const tag = start[1].toLowerCase()
        const skip = stack.at(-1)?.skip === true || /^(?:a|pre|code|script|style)$/u.test(tag) || /\sdata-(?:annotation|citation)\s*=/iu.test(token)
        stack.push({tag, skip})
      }
      continue
    }
    if (stack.at(-1)?.skip) continue
    // A model may copy the original Markdown link into its HTML. Resolve it as one citation.
    const parts = token.split(new RegExp(`(\\[(?:${ID})\\]\\(${PREFIX.replaceAll('.', '\\.')}[A-Za-z0-9_-]{1,2400}\\))`, 'gu'))
    tokens[i] = parts.map((part, index) => {
      if (index % 2) {
        const match = [...part.matchAll(SOURCE)][0]
        return match ? link(`[${match[1]}]`, match[1]) : part
      }
      return part.replace(CITATION, (label, id: string) => link(label, id))
    }).join('')
  }
  let output = tokens.join('')
  if (linked && output.includes('data-annotation=')) {
    if (!/^\s*<div\b[^>]*data-schema-version=/iu.test(output)) output = `<div data-schema-version="10">${output}</div>`
    else output = output.replace(/^(\s*<div\b[^>]*data-schema-version=["'])(\d+)/iu, (_match, prefix: string, version: string) => prefix + Math.max(10, Number(version)))
  }
  return {html: output, linked, unresolved: [...unresolved]}
}

/** Resolve each referenced PDF annotation once, in its original library. */
export async function prepareNoteEvidence(html: string, messages: readonly unknown[]) {
  const annotations = new Map<string, string | null>()
  const cache = new Map<string, Promise<Awaited<ReturnType<typeof getNoteAnnotationData>>>>()
  const ids = new Set([...html.matchAll(CITATION)].map(match => match[1]))
  for (const [id, href] of noteEvidenceSources(messages)) {
    if (!ids.has(id) || !href) continue
    const target = nativeNoteEvidenceTarget(href)
    if (!target?.attachmentKey) continue // A note source remains a normal item link.
    annotations.set(id, null)
    if (!target.annotationKey) continue
    const cacheKey = `${target.library}:${target.annotationKey}`
    if (!cache.has(cacheKey)) cache.set(cacheKey, runInLibrary(target.library ?? '', () => getNoteAnnotationData(target.annotationKey!)).catch(error => {
      if (error instanceof ZoteroError) return null
      throw error
    }))
    const data = await cache.get(cacheKey)!
    if (!data || data.attachmentKey !== target.attachmentKey) continue
    const {attachmentKey, ...payload} = data
    annotations.set(id, escapeAttribute(encodeURIComponent(JSON.stringify(payload))))
  }
  return linkNoteEvidence(html, messages, annotations)
}

export function noteEvidenceReport(result: {linked: number; unresolved: string[]}): string {
  const linked = result.linked ? ` 已补齐 ${result.linked} 处 Zotero 原生证据链接。` : ''
  return linked + (result.unresolved.length ? ` 以下证据未找到唯一的原生定位，保留为文字：${result.unresolved.join('、')}。请告知用户，不要猜测链接。` : '')
}
