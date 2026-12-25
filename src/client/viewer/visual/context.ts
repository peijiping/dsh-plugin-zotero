/**
 * P1-03 客户端视觉上下文采集：
 * 1. 复用 geometry.ts / pdf.js 页面尺寸换算 PDF 用户空间坐标（含旋转）；
 * 2. 双栏阅读顺序矫正；
 * 3. 图注（Table/Fig./图/表）与邻近正文自动探测；
 * 4. 扫描页 / 乱码文本层质量探针；
 * 5. 无水印纯净选区裁切为 PNG + Base64（避免水印干扰 OCR / 视觉模型）。
 */

import type { ZoteroItemDetail } from '../../../zotero/types'
import type { VisualAnchor, VisualContextInput, VisualRegion } from '../../../research/visual/types'
import { tidyAnnotation } from '../../compose'
import { roundPosition } from '../geometry'
import type { DocumentSource } from '../types'
import type { CaptureFrame, ClientRect, TextBox } from '../shot/types'

const CAPTION_RE = /^(?:Table|Tab\.|Figure|Fig\.|Scheme|Algorithm|Equation|Eq\.|表|图)\s*[A-Za-z0-9.\-()]+/iu
const GARBLED_RE = /[\uFFFD\uE000-\uF8FF]/gu

export type TextLayerQuality = 'normal' | 'sparse_or_image' | 'garbled'

function intersects(a: ClientRect, b: ClientRect): boolean {
  return a.left < b.left + b.width
    && a.left + a.width > b.left
    && a.top < b.top + b.height
    && a.top + a.height > b.top
}

function overlapRect(a: ClientRect, b: ClientRect): ClientRect | null {
  const left = Math.max(a.left, b.left)
  const top = Math.max(a.top, b.top)
  const right = Math.min(a.left + a.width, b.left + b.width)
  const bottom = Math.min(a.top + a.height, b.top + b.height)
  if (right <= left || bottom <= top) return null
  return { left, top, width: right - left, height: bottom - top }
}

/** 探测单页或选区内的文本层质量，用于自动识别无文本扫描页和 CID 乱码页。 */
export function probeTextQuality(text: string): TextLayerQuality {
  const compact = text.replace(/\s+/gu, '')
  if (compact.length < 24) return 'sparse_or_image'
  const garbled = (compact.match(GARBLED_RE) ?? []).length
  if (garbled / compact.length >= 0.15) return 'garbled'
  return 'normal'
}

/** 探测指定 PDF 页 DOM 的文本层状态（零网络请求）。 */
export function probePdfPageQuality(root: HTMLElement | null, pageNumber: number): TextLayerQuality {
  if (!root) return 'normal'
  const page = root.querySelector<HTMLElement>(`.page[data-page-number="${pageNumber}"]`)
  if (!page) return 'normal'
  const layer = page.querySelector<HTMLElement>('.textLayer')
  if (!layer) return 'sparse_or_image'
  const text = layer.textContent ?? ''
  return probeTextQuality(text)
}

/**
 * 双栏阅读顺序矫正：检测页面中部是否存在明显空白分栏带。
 * 若为双栏，按「左栏自上而下 → 右栏自上而下」排序，防止跨栏文本横拼。
 */
export function sortReadingOrder(boxes: readonly TextBox[], containerWidth: number): TextBox[] {
  if (boxes.length < 6 || containerWidth <= 0) {
    return [...boxes].sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left)
  }
  const mid = containerWidth / 2
  const gutterHalf = containerWidth * 0.04
  let leftCount = 0
  let rightCount = 0
  let crossCount = 0
  for (const box of boxes) {
    const start = box.rect.left
    const end = box.rect.left + box.rect.width
    if (end <= mid + gutterHalf) leftCount++
    else if (start >= mid - gutterHalf) rightCount++
    else crossCount++
  }
  const isTwoCol = leftCount >= 3 && rightCount >= 3 && crossCount < Math.min(leftCount, rightCount) * 0.5
  if (!isTwoCol) {
    return [...boxes].sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left)
  }
  const left = boxes.filter((b) => b.rect.left + b.rect.width / 2 <= mid)
    .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left)
  const right = boxes.filter((b) => b.rect.left + b.rect.width / 2 > mid)
    .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left)
  return [...left, ...right]
}

function joinBoxes(boxes: readonly TextBox[], maxChars: number): string {
  const lines: string[] = []
  let prevTop = -999
  let line = ''
  for (const b of boxes) {
    const text = b.text.trim()
    if (!text) continue
    if (Math.abs(b.rect.top - prevTop) > Math.max(8, b.rect.height * 0.7)) {
      if (line) lines.push(line)
      line = text
      prevTop = b.rect.top
    } else {
      line += (line ? ' ' : '') + text
    }
    if (lines.join('\n').length > maxChars * 1.4) break
  }
  if (line) lines.push(line)
  return tidyAnnotation(lines.join('\n')).slice(0, maxChars)
}

/** 自动探测选区上下 160px 内的图注（Table / Fig. / 图 / 表）；先按行合并 span，避免中文 PDF 拆字漏检。 */
export function detectCaption(frame: CaptureFrame, rect: ClientRect): string {
  const expanded: ClientRect = {
    left: Math.max(0, rect.left - 40),
    top: Math.max(0, rect.top - 160),
    width: rect.width + 80,
    height: rect.height + 320,
  }
  const candidates = frame.boxes.filter((b) => intersects(b.rect, expanded))
  const ordered = sortReadingOrder(candidates, frame.cssWidth)
  const lines = joinBoxes(ordered, 4000)
    .split(/\n+/u)
    .map((line) => line.trim())
    .filter(Boolean)
  for (let i = 0; i < lines.length; i++) {
    if (!CAPTION_RE.test(lines[i])) continue
    const block = [lines[i]]
    if (lines[i].length < 48 && i + 1 < lines.length && lines[i + 1].length < 120 && !CAPTION_RE.test(lines[i + 1])) {
      block.push(lines[i + 1])
    }
    const caption = block.join(' ').slice(0, 500)
    if (caption.length >= 4) return caption
  }
  return ''
}

/** 提取选区外的邻近正文（优先含图注编号的引用段，否则取上下邻近正文）。 */
export function extractNearbyText(frame: CaptureFrame, rect: ClientRect, caption: string): string {
  const outside = frame.boxes.filter((b) => !intersects(b.rect, rect))
  const ordered = sortReadingOrder(outside, frame.cssWidth)
  if (ordered.length === 0) return ''

  const refMatch = caption.match(/^(Table|Tab\.|Figure|Fig\.|表|图)\s*([A-Za-z0-9.\-]+)/iu)
  if (refMatch) {
    const needle = `${refMatch[1]} ${refMatch[2]}`.toLowerCase()
    const compactNeedle = `${refMatch[1]}${refMatch[2]}`.toLowerCase()
    const full = joinBoxes(ordered, 3000)
    const paras = full.split(/\n+/u)
    const matching = paras.filter((p) => {
      const lower = p.toLowerCase()
      return lower.includes(needle) || lower.includes(compactNeedle)
    })
    if (matching.length > 0) return matching.join('\n').slice(0, 1500)
  }

  const nearBand: ClientRect = {
    left: 0,
    top: Math.max(0, rect.top - 220),
    width: frame.cssWidth,
    height: rect.height + 440,
  }
  const nearBoxes = ordered.filter((b) => intersects(b.rect, nearBand))
  return joinBoxes(nearBoxes, 1500)
}

/** 裁切无水印的纯净选区 PNG（专供视觉识别/OCR，避免水印字迹混入表格或公式）。 */
export async function cropCleanSelectionPng(
  frame: CaptureFrame,
  selection: ClientRect,
): Promise<{ blob: Blob; base64: string; width: number; height: number }> {
  const bitmap = await createImageBitmap(frame.png)
  try {
    const sx = Math.max(0, Math.round((selection.left - frame.origin.left) * frame.dpr))
    const sy = Math.max(0, Math.round((selection.top - frame.origin.top) * frame.dpr))
    const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(selection.width * frame.dpr)))
    const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(selection.height * frame.dpr)))

    // Upscale low-DPI small regions up to 1.5x (clamped at 2400px) for crisp subscript/decimal OCR.
    const targetScale = sw < 600 && sh < 600 ? 1.5 : 1
    const outW = Math.min(2400, Math.max(1, Math.round(sw * targetScale)))
    const outH = Math.min(2400, Math.max(1, Math.round(sh * targetScale)))

    const canvas = document.createElement('canvas')
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('canvas context unavailable')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, outW, outH)
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH)

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('png encode failed'))), 'image/png')
    })
    const buffer = await blob.arrayBuffer()
    const bytes = new Uint8Array(buffer)
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    }
    return { blob, base64: btoa(binary), width: outW, height: outH }
  } finally {
    bitmap.close()
  }
}

/**
 * 根据采集帧与选区矩形生成分辨率无关的 PDF 区域锚点。
 *
 * 将屏幕矩形按相交页归一化至标准 PDF 坐标系（左下原点，支持自定义页尺寸与旋转角），
 * 当页面缩放或旋转时仍能通过 `viewportBox` 精确重绘。
 */
export function buildVisualAnchor(
  frame: CaptureFrame,
  rect: ClientRect,
  detail: ZoteroItemDetail,
  source: DocumentSource | null,
  library: string,
  root: HTMLElement | null,
  imageWidth: number,
  imageHeight: number,
): Omit<VisualAnchor, 'imageSha256'> & { imageSha256: string } {
  const regions: VisualRegion[] = []
  for (const page of frame.pages) {
    const hit = overlapRect(rect, page.rect)
    if (!hit) continue
    const pageEl = root?.querySelector<HTMLElement>(`.page[data-page-number="${page.pageNumber}"]`)
    const pdfOffsetX = Number(pageEl?.dataset.zpPdfOffsetX) || 0
    const pdfOffsetY = Number(pageEl?.dataset.zpPdfOffsetY) || 0
    const pdfWidth = Number(pageEl?.dataset.zpPdfWidth) || 595.28
    const pdfHeight = Number(pageEl?.dataset.zpPdfHeight) || 841.89
    const rotRaw = ((Number(pageEl?.dataset.zpRotation) || 0) % 360 + 360) % 360
    const rotation = ([0, 90, 180, 270].includes(rotRaw) ? rotRaw : 0) as 0 | 90 | 180 | 270

    // Convert relative CSS coordinates on the page to PDF user-space coordinates (origin bottom-left).
    const relLeft = Math.max(0, Math.min(1, (hit.left - page.rect.left) / Math.max(1, page.rect.width)))
    const relRight = Math.max(0, Math.min(1, (hit.left + hit.width - page.rect.left) / Math.max(1, page.rect.width)))
    const relTop = Math.max(0, Math.min(1, (hit.top - page.rect.top) / Math.max(1, page.rect.height)))
    const relBottom = Math.max(0, Math.min(1, (hit.top + hit.height - page.rect.top) / Math.max(1, page.rect.height)))

    // Map normalized screen rect back to unrotated PDF user space accounting for 90° multiples.
    let nx1 = relLeft
    let nx2 = relRight
    let nyTop = relTop
    let nyBot = relBottom
    if (rotation === 90) {
      nx1 = relTop
      nx2 = relBottom
      nyTop = 1 - relRight
      nyBot = 1 - relLeft
    } else if (rotation === 180) {
      nx1 = 1 - relRight
      nx2 = 1 - relLeft
      nyTop = 1 - relBottom
      nyBot = 1 - relTop
    } else if (rotation === 270) {
      nx1 = 1 - relBottom
      nx2 = 1 - relTop
      nyTop = relLeft
      nyBot = relRight
    }

    const x1 = roundPosition(pdfOffsetX + Math.min(nx1, nx2) * pdfWidth)
    const x2 = roundPosition(pdfOffsetX + Math.max(nx1, nx2) * pdfWidth)
    // PDF Y axis grows upward from bottom-left.
    const y1 = roundPosition(pdfOffsetY + (1 - Math.max(nyTop, nyBot)) * pdfHeight)
    const y2 = roundPosition(pdfOffsetY + (1 - Math.min(nyTop, nyBot)) * pdfHeight)

    regions.push({
      pageNumber: page.pageNumber,
      pageLabel: page.label,
      rotation,
      pdfRect: [x1, y1, x2, y2],
      pageSize: [roundPosition(pdfWidth), roundPosition(pdfHeight)],
    })
  }

  if (regions.length === 0) {
    regions.push({
      pageNumber: 1,
      pageLabel: '1',
      rotation: 0,
      pdfRect: [
        roundPosition(rect.left),
        roundPosition(rect.top),
        roundPosition(rect.left + rect.width),
        roundPosition(rect.top + rect.height),
      ],
      pageSize: [roundPosition(frame.cssWidth || 595.28), roundPosition(frame.cssHeight || 841.89)],
    })
  }

  const attachmentKey = source?.attachmentKey ?? detail.key
  const attachmentVersion = 0
  return {
    library,
    paperKey: detail.key,
    attachmentKey,
    attachmentVersion,
    imageSha256: '',
    imageWidth,
    imageHeight,
    regions,
  }
}

/** 从一次定格帧与选区中打包完整的视觉上下文（图注、邻近正文、选区文本与文本质量）。 */
export function buildVisualContext(frame: CaptureFrame, rect: ClientRect): VisualContextInput {
  const inside = frame.boxes.filter((b) => intersects(b.rect, rect))
  const regionText = joinBoxes(sortReadingOrder(inside, frame.cssWidth), 3500)
  const caption = detectCaption(frame, rect)
  const nearbyText = extractNearbyText(frame, rect, caption)
  const textLayerStatus = probeTextQuality(regionText)
  return {
    ...(regionText ? { regionText } : {}),
    ...(caption ? { caption } : {}),
    ...(nearbyText ? { nearbyText } : {}),
    textLayerStatus,
  }
}
