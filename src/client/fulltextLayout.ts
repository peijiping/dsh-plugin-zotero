/**
 * 无书签 PDF 的版面段落切分（纯几何 + 全文对齐，不依赖 pdf.js）。
 *
 * 中文期刊 PDF 的 `/fulltext` 是逐视觉行抽取的：段落之间没有空行，只有分页符。
 * 按空行/行长硬切会把切点全落在分页和半句上。真正可靠的段落边界在 PDF 版面里：
 *
 * - 段首首行缩进（x0 比左边距大 1–2 个字）、段间行距比段内大（~4pt）、
 * - 标题字号比正文大、图表/表格/页眉等字号或位置不同，
 * - 分页处续行与上一页同字体、左边距对齐 → 视为同一段。
 *
 * 这里先用上述信号把行切成段落/标题/非正文块，再用「NFKC + 去空白 + 去连字符」
 * 的归一化把版面行按顺序对齐回 `/fulltext` 的原字符偏移（对齐失败的行按相邻
 * 已对齐块之间的区间补齐）。整体对齐率过低时返回空数组——宁可不给段落块，
 * 也不给错位的块。
 */

import type { TextBlock } from './fulltextBlocks'
import { tidyHeading } from './fulltextRange'

/** 版面提取出的一行文字及其几何信息（坐标单位是 PDF 用户空间，y 向上）。 */
export interface LayoutLine {
  /** 1 基页码。 */
  page: number
  y: number
  x0: number
  x1: number
  /** 该行主字号（按字符数加权）。 */
  size: number
  text: string
}

/** 块的期望下限：少于这个字数的正文段先并进当前块，不急着封块。 */
const BLOCK_MIN_CHARS = 320
/** 单块上限：超过就按句末拆成更小的块（约一两屏中文）。 */
const BLOCK_MAX_CHARS = 1600
/** 超长段拆块时的目标长度。 */
const BLOCK_TARGET_CHARS = 1000
/** 块数上限：再长也不超过这么多块，超出的相邻块两两合并。 */
const BLOCK_MAX_COUNT = 200
/** 块名长度上限（含省略号）。 */
const BLOCK_TITLE_MAX = 40
/** 对齐覆盖率下限：低于它说明版面文本和全文不是同一份内容，不提供段落块。 */
const ALIGN_MIN_COVERAGE = 0.85
/** 两边的归一化总长允许的漂移（抽取工具偶尔漏/多几个字符）。 */
const ALIGN_MAX_LENGTH_DRIFT = 0.15
/** 短标题（非正文连续块）并入紧随正文段的最大字数。 */
const HEADING_AUX_MAX_CHARS = 120

const SENTENCE_END = new Set(['。', '！', '？', '.', '!', '?', '；', ';'])

/**
 * 对齐时忽略的字符：所有空白、零宽、软连字符，以及连字符类（PDF 断行连字符
 * 在不同抽取器里时有时无）。页码标记（`—3—` / `- 3 -`）在两边都整体忽略，
 * 免得跨页续段因为中间插了一行页码而整段对不上。
 */
const ALIGN_STRIP = /[\s\u3000\u200b-\u200d\ufeff\u00ad\u2010-\u2015\u2212-]+/gu
const PAGE_MARKER = /[\u2014\u2013\u2015\u2012\u2212-]\s*\d{1,4}\s*[\u2014\u2013\u2015\u2012\u2212-]/gu
const ALIGN_STRIP_TEST = /[\s\u3000\u200b-\u200d\ufeff\u00ad\u2010-\u2015\u2212-]/u

function isBlankChar(value: string | undefined): boolean {
  return value !== undefined && /\s/u.test(value)
}

/** 对齐用的归一化文本。 */
function normalizeText(text: string): string {
  return text.normalize('NFKC').replace(PAGE_MARKER, '').replace(ALIGN_STRIP, '')
}

interface NormalizedContent {
  text: string
  /** 每个归一化字符对应的原文起始下标。 */
  starts: number[]
  /** 每个归一化字符对应的原文结束下标（不含）。 */
  ends: number[]
}

function indexContent(content: string): NormalizedContent {
  // 先逐码点做 NFKC（保留连字符/页码），再整体剔除页码标记与连字符/空白。
  const raw: string[] = []
  const rawStarts: number[] = []
  const rawEnds: number[] = []
  let pos = 0
  for (const ch of content) {
    const length = ch.length
    const norm = ch.normalize('NFKC').replace(/[\s\u3000\u200b-\u200d\ufeff\u00ad]+/gu, '')
    for (let k = 0; k < norm.length; k += 1) {
      raw.push(norm[k] as string)
      rawStarts.push(pos)
      rawEnds.push(pos + length)
    }
    pos += length
  }
  const joined = raw.join('')
  const drop = new Uint8Array(joined.length)
  PAGE_MARKER.lastIndex = 0
  for (let match = PAGE_MARKER.exec(joined); match !== null; match = PAGE_MARKER.exec(joined)) {
    for (let k = match.index; k < match.index + match[0].length; k += 1) drop[k] = 1
  }
  let text = ''
  const starts: number[] = []
  const ends: number[] = []
  for (let k = 0; k < joined.length; k += 1) {
    if (drop[k] === 1 || ALIGN_STRIP_TEST.test(joined[k] as string)) continue
    text += joined[k]
    starts.push(rawStarts[k] as number)
    ends.push(rawEnds[k] as number)
  }
  return { text, starts, ends }
}

type LineKind = 'body' | 'heading' | 'small'

interface RawSegment {
  aux: boolean
  lines: LayoutLine[]
}

interface RawUnit {
  lines: LayoutLine[]
  /** 非正文块（文前信息、图表、表格等），整组作为一个块。 */
  aux: boolean
  /** 块前部是标题行：块名拼「标题 · 段首句」。 */
  hasHeading: boolean
  /** 前多少行是标题。 */
  headingCount: number
}

interface ResolvedBlock {
  start: number
  end: number
  unit: RawUnit
}

function charWeight(lines: readonly LayoutLine[]): number {
  let total = 0
  for (const line of lines) total += line.text.length
  return total
}

/** 按权重取众数（先按 step 取整）。 */
function weightedMode(values: readonly { value: number; weight: number }[], step: number): number {
  const histogram = new Map<number, number>()
  for (const { value, weight } of values) {
    if (!(value > 0) || !(weight > 0)) continue
    const key = Math.round(value / step) * step
    histogram.set(key, (histogram.get(key) ?? 0) + weight)
  }
  let best = 0
  let bestWeight = -1
  for (const [key, weight] of histogram) {
    if (weight > bestWeight || (weight === bestWeight && key < best)) {
      best = key
      bestWeight = weight
    }
  }
  return best
}

function kindOf(line: LayoutLine, bodySize: number): LineKind {
  const diff = line.size - bodySize
  if (diff >= Math.max(0.75, bodySize * 0.065)) return 'heading'
  if (diff <= -Math.max(0.45, bodySize * 0.045)) return 'small'
  return 'body'
}

/** 正文段首句：到第一个句末标点；超长截断加省略号。 */
function firstSentence(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean === '') return ''
  const match = /^(.*?[。！？!?；;])/u.exec(clean)
  const sentence = match !== null && match[1].length > 0 ? match[1] : clean
  if (sentence.length <= max) return sentence
  return `${sentence.slice(0, Math.max(1, max - 1))}…`
}

function clampTitle(value: string): string {
  return value.length > BLOCK_TITLE_MAX ? `${value.slice(0, BLOCK_TITLE_MAX - 1)}…` : value
}

function buildTitle(
  content: string,
  start: number,
  end: number,
  headingEnd: number | null,
  aux: boolean,
): string {
  if (aux) {
    const slice = content.slice(start, end)
    const firstLine = tidyHeading(slice.split('\n', 1)[0] ?? '').replace(/^[—–―‒-]\s*\d{1,4}\s*[—–―‒-]\s*/u, '')
    if (firstLine.length >= 6) return clampTitle(firstLine)
    return firstSentence(tidyHeading(slice).replace(/^[—–―‒-]\s*\d{1,4}\s*[—–―‒-]\s*/u, ''), BLOCK_TITLE_MAX)
  }
  if (headingEnd !== null && headingEnd > start && headingEnd < end) {
    const heading = tidyHeading(content.slice(start, headingEnd))
    const body = tidyHeading(content.slice(headingEnd, end))
    if (heading !== '') {
      const head = heading.length > 20 ? `${heading.slice(0, 19)}…` : heading
      const remain = BLOCK_TITLE_MAX - head.length - 3
      if (body !== '' && remain > 4) return `${head} · ${firstSentence(body, remain)}`
      return head
    }
  }
  return firstSentence(tidyHeading(content.slice(start, end)), BLOCK_TITLE_MAX)
}

/** 从 `start` 起消费 `normChars` 个归一化字符后，在原文里的结束下标。 */
function normalizedEndOffset(content: string, start: number, normChars: number): number {
  if (normChars <= 0) return start
  let consumed = 0
  let pos = start
  while (pos < content.length && consumed < normChars) {
    const code = content.codePointAt(pos)
    if (code === undefined) break
    const ch = String.fromCodePoint(code)
    consumed += ch.normalize('NFKC').replace(ALIGN_STRIP_TEST, '').length
    pos += ch.length
  }
  return pos
}

/** 把超长区间按句末标点切成多块（英文句点后紧跟数字不算句末）。 */
function splitRange(content: string, start: number, end: number): [number, number][] {
  const chunks: [number, number][] = []
  let pos = start
  const push = (from: number, to: number): void => {
    let s = from
    let e = to
    while (s < e && isBlankChar(content[s])) s += 1
    while (e > s && isBlankChar(content[e - 1])) e -= 1
    if (e > s) chunks.push([s, e])
  }
  while (end - pos > BLOCK_MAX_CHARS) {
    const hi = Math.min(end, pos + BLOCK_MAX_CHARS)
    const lo = Math.min(hi, pos + Math.floor(BLOCK_TARGET_CHARS * 0.6))
    let cut = -1
    for (let at = hi - 1; at >= lo; at -= 1) {
      const ch = content[at] ?? ''
      if (!SENTENCE_END.has(ch)) continue
      if (ch === '.' && at + 1 < end && /\d/u.test(content[at + 1] ?? '')) continue
      cut = at + 1
      break
    }
    if (cut <= pos) cut = hi
    push(pos, cut)
    pos = cut
    while (pos < end && isBlankChar(content[pos])) pos += 1
  }
  push(pos, end)
  return chunks
}

/**
 * 主字号：取「总字数达到最大字号份额 20%」的字号里最大的那个。
 *
 * 不能按字数众数取：综述的参考文献/大表格常用更小字号（8.5），行数和字数都可能
 * 压过正文；也不能按每页投票取，表格占多页时会失真。标题字号虽然大但字数很少，
 * 用 20% 的占比门槛把它们排除，剩下的大字号就是正文。
 */
function detectBodySize(lines: readonly LayoutLine[]): number {
  const totals = new Map<number, number>()
  let maxTotal = 0
  for (const line of lines) {
    const key = Math.round(line.size * 2) / 2
    const total = (totals.get(key) ?? 0) + line.text.length
    totals.set(key, total)
    if (total > maxTotal) maxTotal = total
  }
  if (maxTotal <= 0) return 0
  let best = 0
  for (const [size, total] of totals) {
    if (total >= maxTotal * 0.2 && size > best) best = size
  }
  return best
}

interface UnitMatch {
  start: number
  end: number
  cursor: number
}

/**
 * 在归一化全文里定位一个段落单元。
 *
 * 先整段精确匹配；对不上时用首尾 48 字做锚点定边界（段落中间个别公式的上下标
 * 顺序、特殊符号在不同抽取器里可能不同，整段就匹配不上了，但首尾通常稳定）。
 * 锚点跨度与段落长度差太多时视为不可信，返回 null。
 */
function locateUnit(index: NormalizedContent, norm: string, cursor: number): UnitMatch | null {
  const text = index.text
  // 正文段之间可能隔着表格/图注（几十到几千字）——跳过的余量要能盖住它们。
  const maxJump = norm.length <= 8 ? 400 : Math.max(6000, norm.length * 4)
  const exact = text.indexOf(norm, cursor)
  if (exact >= 0 && exact - cursor <= maxJump) {
    const start = index.starts[exact]
    const end = index.ends[exact + norm.length - 1]
    if (start !== undefined && end !== undefined) return { start, end, cursor: exact + norm.length }
  }
  const anchor = Math.min(48, Math.floor(norm.length / 2))
  if (anchor < 8) return null
  const prefix = norm.slice(0, anchor)
  const suffix = norm.slice(-anchor)
  const head = text.indexOf(prefix, cursor)
  if (head < 0 || head - cursor > maxJump) return null
  const tail = text.indexOf(suffix, head + anchor)
  if (tail < 0) return null
  const span = tail + anchor - head
  if (span < norm.length * 0.6 || span > norm.length * 1.5 + 40) return null
  const start = index.starts[head]
  const end = index.ends[tail + anchor - 1]
  if (start === undefined || end === undefined) return null
  return { start, end, cursor: tail + anchor }
}

/**
 * 把 PDF 版面行切成段落块，并对齐回 `content` 的原字符偏移。
 *
 * `content` 是 `/fulltext` 正文；`lines` 是 `viewer/pdfLayout.ts` 从 pdf.js
 * `getTextContent()` 提取的视觉行。对齐失败（文本明显不是同一份内容）返回空数组。
 */
export function splitLayoutBlocks(content: string, lines: readonly LayoutLine[]): TextBlock[] {
  if (content.trim() === '') return []
  const usable = lines.filter((line) => line.text.trim() !== '' && line.size > 0)
  if (usable.length === 0) return []

  // 1. 正文统计：主字号、段内行距、左边距。
  // 主字号按「每页的主字号投票」取，不按总字数：综述类文献的参考文献/表格用
  // 更小的字号，字数和行数都可能压过正文，但它们只占少数页。
  const bodySize = detectBodySize(usable)
  if (bodySize <= 0) return []

  const kinds = usable.map((line) => kindOf(line, bodySize))
  const bodyLines = usable.filter((_, index) => kinds[index] === 'body')
  if (bodyLines.length === 0) return []

  const gapSamples: { value: number; weight: number }[] = []
  for (let i = 1; i < bodyLines.length; i += 1) {
    const prev = bodyLines[i - 1] as LayoutLine
    const cur = bodyLines[i] as LayoutLine
    if (prev.page !== cur.page) continue
    const gap = prev.y - cur.y
    if (gap > 0.5 && gap <= bodySize * 4) gapSamples.push({ value: gap, weight: 1 })
  }
  const lineGap = weightedMode(gapSamples, 0.5) || bodySize * 1.5
  const gapThreshold = lineGap + Math.max(1.2, lineGap * 0.07)

  const marginX = weightedMode(
    bodyLines.map((line) => ({ value: line.x0, weight: line.text.length })),
    1,
  )
  const indentThreshold = marginX + Math.max(1.5, bodySize * 0.6)

  // 2. 切段：非正文行连续成组；正文段首缩进 / 段间行距 / 标题边界起新段。
  const segments: RawSegment[] = []
  let paragraph: LayoutLine[] = []
  let aux: LayoutLine[] = []
  let prevBody: LayoutLine | null = null

  const flushParagraph = (): void => {
    if (paragraph.length > 0) {
      segments.push({ aux: false, lines: paragraph })
      paragraph = []
    }
    prevBody = null
  }
  const flushAux = (): void => {
    if (aux.length > 0) {
      segments.push({ aux: true, lines: aux })
      aux = []
    }
  }

  const noiseFlags = usable.map((line) => normalizeText(line.text) === '')
  for (let i = 0; i < usable.length; i += 1) {
    const line = usable[i] as LayoutLine
    if (noiseFlags[i] === true) {
      // 纯页码/页码标记：不参与分段（跨页续段从它中间穿过去），作为胶水行留在段内。
      if (paragraph.length > 0) paragraph.push(line)
      else aux.push(line)
      continue
    }
    if (kinds[i] !== 'body') {
      flushParagraph()
      aux.push(line)
      continue
    }
    flushAux()
    if (paragraph.length > 0 && prevBody !== null) {
      const gap = prevBody.page === line.page ? prevBody.y - line.y : null
      const gapBreak = gap !== null && gap > gapThreshold
      const indentBreak = line.x0 - marginX >= indentThreshold
      if (gapBreak || indentBreak) flushParagraph()
    }
    paragraph.push(line)
    prevBody = line
  }
  flushParagraph()
  flushAux()

  // 3. 短标题并入紧随正文段；相邻的短正文段合并，避免一屏几十个碎块。
  const units: RawUnit[] = []
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] as RawSegment
    if (!segment.aux) {
      units.push({ lines: segment.lines, aux: false, hasHeading: false, headingCount: 0 })
      continue
    }
    const firstKind = kindOf(segment.lines[0] as LayoutLine, bodySize)
    const next = segments[i + 1]
    const headingLike = firstKind === 'heading' && charWeight(segment.lines) <= HEADING_AUX_MAX_CHARS
    if (headingLike && next !== undefined && !next.aux) {
      units.push({
        lines: [...segment.lines, ...next.lines],
        aux: false,
        hasHeading: true,
        headingCount: segment.lines.length,
      })
      i += 1
    } else {
      units.push({
        lines: segment.lines,
        aux: true,
        hasHeading: firstKind === 'heading',
        headingCount: segment.lines.length,
      })
    }
  }

  const mergedUnits: RawUnit[] = []
  for (const unit of units) {
    const last = mergedUnits.at(-1)
    const mergeable = last !== undefined && !last.aux && !unit.aux && !unit.hasHeading
      && charWeight(last.lines) < BLOCK_MIN_CHARS
    if (mergeable && last !== undefined) {
      last.lines.push(...unit.lines)
      continue
    }
    mergedUnits.push({ ...unit, lines: [...unit.lines] })
  }

  // 4. 整段对齐回原文偏移（非正文块不参与对齐，由前后已对齐块补齐区间）。
  const index = indexContent(content)
  const unitNorms = mergedUnits.map((unit) => unit.lines.map((line) => normalizeText(line.text)).join(''))
  const unitRanges: ({ start: number; end: number } | null)[] = []
  let cursor = 0
  let totalChars = 0
  let matchedChars = 0
  let layoutNormChars = 0
  for (let u = 0; u < mergedUnits.length; u += 1) {
    const unit = mergedUnits[u] as RawUnit
    const norm = unitNorms[u] ?? ''
    layoutNormChars += norm.length
    if (unit.aux || norm === '') {
      unitRanges.push(null)
      continue
    }
    totalChars += norm.length
    const match = locateUnit(index, norm, cursor)
    if (match === null) {
      unitRanges.push(null)
      continue
    }
    unitRanges.push({ start: match.start, end: match.end })
    cursor = match.cursor
    matchedChars += norm.length
  }
  if (totalChars === 0 || matchedChars / totalChars < ALIGN_MIN_COVERAGE) return []
  const contentNormLength = index.text.length
  if (Math.abs(contentNormLength - layoutNormChars) / Math.max(contentNormLength, layoutNormChars, 1) > ALIGN_MAX_LENGTH_DRIFT) {
    return []
  }

  // 5. 对齐结果落成互不重叠的区间；未对齐的连续单元用前后已对齐区间补齐。
  const resolved: ResolvedBlock[] = []
  let prevEnd = 0
  let i = 0
  while (i < mergedUnits.length) {
    const unit = mergedUnits[i] as RawUnit
    const range = unitRanges[i] ?? null
    if (range !== null && range.start >= prevEnd) {
      let start = range.start
      let end = range.end
      while (start < end && isBlankChar(content[start])) start += 1
      while (end > start && isBlankChar(content[end - 1])) end -= 1
      if (end > start) {
        resolved.push({ start, end, unit })
        prevEnd = end
      }
      i += 1
      continue
    }
    let j = i + 1
    while (j < mergedUnits.length && (unitRanges[j] ?? null) === null) j += 1
    const nextRange = j < mergedUnits.length ? unitRanges[j] ?? null : null
    const nextStart = nextRange !== null ? nextRange.start : content.length
    let start = prevEnd
    let end = Math.min(nextStart, content.length)
    while (start < end && isBlankChar(content[start])) start += 1
    while (end > start && isBlankChar(content[end - 1])) end -= 1
    if (end > start) {
      const first = mergedUnits[i] as RawUnit
      const lines = mergedUnits.slice(i, j).flatMap((candidate) => candidate.lines)
      resolved.push({
        start,
        end,
        unit: {
          lines,
          aux: first.aux,
          hasHeading: first.hasHeading,
          headingCount: first.headingCount,
        },
      })
      prevEnd = end
    }
    i = j
  }

  // 6. 超长块按句末拆开，最后生成块名。
  let blocks: TextBlock[] = []
  for (const block of resolved) {
    const headingNorm = block.unit.hasHeading && block.unit.headingCount > 0
      ? normalizeText(block.unit.lines.slice(0, block.unit.headingCount).map((line) => line.text).join(''))
      : ''
    const headingEnd = headingNorm.length > 0
      ? normalizedEndOffset(content, block.start, headingNorm.length)
      : null
    const chunks = splitRange(content, block.start, block.end)
    chunks.forEach(([start, end], chunkIndex) => {
      const localHeadingEnd = chunkIndex === 0 && headingEnd !== null && headingEnd > start && headingEnd < end
        ? headingEnd
        : null
      const title = buildTitle(content, start, end, localHeadingEnd, block.unit.aux)
      if (title === '') return
      blocks.push({ start, end, chars: end - start, title })
    })
  }

  // 块数超限：尾部相邻块逐个并入前一块（保留完整块边界），不丢正文。
  while (blocks.length > BLOCK_MAX_COUNT) {
    const last = blocks.pop() as TextBlock
    const prev = blocks[blocks.length - 1] as TextBlock
    blocks[blocks.length - 1] = { start: prev.start, end: last.end, chars: last.end - prev.start, title: prev.title }
  }
  return blocks
}
