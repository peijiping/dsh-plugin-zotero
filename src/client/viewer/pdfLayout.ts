/**
 * 无书签 PDF 的版面提取与段落块加载。
 *
 * 把 pdf.js 的文本项按基线聚成视觉行（x0/x1/字号/页码），交给
 * `fulltextLayout.ts` 做纯几何分段与全文对齐——本文件只负责「读 PDF + 缓存」。
 */

import { getDocument, type PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'

import type { ZoteroAttachment } from '../../zotero/types'
import { fileUrl } from '../api'
import { splitTextBlocks, type TextBlock } from '../fulltextBlocks'
import { splitLayoutBlocks, type LayoutLine } from '../fulltextLayout'
import { PDF_ASSET_BASE } from './pdfjs'
import { extensionOf, isPdf } from './types'

/** pdf.js 文本项里用得到的字段。 */
interface RawItem {
  str: string
  x: number
  y: number
  width: number
  height: number
}

interface RawGroup {
  page: number
  y: number
  maxHeight: number
  items: RawItem[]
}

/** 同一页的文本项按基线聚成视觉行，再拼成一行文字与几何信息。 */
function buildLayoutLines(items: readonly RawItem[], page: number): LayoutLine[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x)
  const groups: RawGroup[] = []
  for (const item of sorted) {
    let line: RawGroup | undefined
    for (let k = groups.length - 1; k >= 0 && k >= groups.length - 4; k -= 1) {
      const candidate = groups[k] as RawGroup
      const tolerance = Math.max(1.5, Math.min(candidate.maxHeight, item.height) * 0.35)
      if (Math.abs(candidate.y - item.y) <= tolerance) {
        line = candidate
        break
      }
    }
    if (line === undefined) {
      line = { page, y: item.y, maxHeight: item.height, items: [] }
      groups.push(line)
    }
    if (item.height > line.maxHeight) line.maxHeight = item.height
    line.items.push(item)
  }

  return groups.map((group) => {
    const parts = [...group.items].sort((a, b) => a.x - b.x)
    let text = ''
    let prevEnd: number | null = null
    let sizeWeight = 0
    let sizeSum = 0
    let x0 = Infinity
    let x1 = -Infinity
    for (const item of parts) {
      if (text !== '' && prevEnd !== null && item.x - prevEnd > Math.max(1, item.height * 0.2)) text += ' '
      text += item.str
      prevEnd = item.x + item.width
      sizeWeight += item.str.length
      sizeSum += item.height * item.str.length
      if (item.x < x0) x0 = item.x
      if (item.x + item.width > x1) x1 = item.x + item.width
    }
    return {
      page: group.page,
      y: group.y,
      x0,
      x1,
      size: sizeWeight > 0 ? sizeSum / sizeWeight : group.maxHeight,
      text: text.trim(),
    }
  })
}

/** 读整份 PDF 的版面行（逐页 `getTextContent()`）。 */
export async function readPdfLayout(pdf: PDFDocumentProxy): Promise<LayoutLine[]> {
  const lines: LayoutLine[] = []
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber)
    const content = await page.getTextContent()
    const items: RawItem[] = []
    for (const item of content.items) {
      if (!('str' in item)) continue
      const str = item.str
      if (str.trim() === '') continue
      const height = item.height || Math.abs(item.transform[3]) || 0
      if (!(height > 0)) continue
      items.push({ str, x: item.transform[4], y: item.transform[5], width: item.width, height })
    }
    lines.push(...buildLayoutLines(items, pageNumber))
  }
  return lines
}

/** 对齐 + 解析结果的进程内缓存：InfoPanel 菜单与浮层、ReviewDialog 共用同一份。 */
const blockCache = new Map<string, Promise<TextBlock[]>>()
const BLOCK_CACHE_MAX = 16

function withSignal<T>(task: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return task
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    task.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

async function computeBlocks(attachment: ZoteroAttachment | undefined, content: string): Promise<TextBlock[]> {
  if (content.trim() === '') return []
  if (attachment !== undefined) {
    const source = {
      contentType: attachment.contentType,
      ext: extensionOf(attachment.filename || attachment.title),
    }
    if (isPdf(source)) {
      const task = getDocument({
        url: fileUrl(attachment.key),
        cMapUrl: `${PDF_ASSET_BASE}cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${PDF_ASSET_BASE}standard_fonts/`,
        wasmUrl: `${PDF_ASSET_BASE}wasm/`,
      })
      try {
        const pdf = await task.promise
        const lines = await readPdfLayout(pdf)
        return splitLayoutBlocks(content, lines)
      } catch {
        // 解析或对齐失败不提供段落块：宁可用整篇/摘要/字符区间，也不给错位的块。
        return []
      } finally {
        await task.destroy()
      }
    }
  }
  // 非 PDF（纯文本 / 网页快照等）：仍按空行等文本边界切块。
  return splitTextBlocks(content)
}

/**
 * 取当前附件的段落块（无书签 PDF 走版面几何；其它格式走文本切分）。
 *
 * 结果按「附件 key + 全文 revision + 正文长度」缓存；`signal` 只影响本次调用者，
 * 不会中断共享的解析任务。失败/内容对不上时返回空数组。
 */
export function readAttachmentBlocks(
  attachment: ZoteroAttachment | undefined,
  content: string,
  revision: string | undefined,
  signal?: AbortSignal,
): Promise<TextBlock[]> {
  const key = `${attachment?.key ?? ''}|${revision ?? ''}|${content.length}`
  let task = blockCache.get(key)
  if (task === undefined) {
    task = computeBlocks(attachment, content).catch((error: unknown) => {
      blockCache.delete(key)
      throw error
    })
    blockCache.set(key, task)
    if (blockCache.size > BLOCK_CACHE_MAX) {
      const oldest = blockCache.keys().next().value
      if (oldest !== undefined) blockCache.delete(oldest)
    }
  }
  return withSignal(task, signal)
}
