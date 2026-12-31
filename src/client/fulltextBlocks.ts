/**
 * 无书签文档的兜底：段落块与摘要。
 *
 * 中文期刊 PDF 普遍不带书签，`planChapters` 的「标题逐行匹配」就没有输入了。
 * - **PDF 的段落块**不走本文件的文本切分：`/fulltext` 是按视觉行抽取的，没有
 *   段落空行，按空行/行长切会把切点落在分页和半句上。PDF 由 `fulltextLayout.ts`
 *   用版面几何（缩进 / 字号 / 行距）分段并对齐回全文偏移，`viewer/pdfLayout.ts`
 *   负责读 pdf.js 的版面行；对齐失败时不提供段落块。
 * - **纯文本 / 网页快照**（非 PDF）仍按空行与行长硬边界切块（{@link splitTextBlocks}），
 *   切分只用换行/字符偏移，不猜标题，不会错位。
 * - **摘要**（{@link findAbstractRange}）：在正文前部找「摘要 / Abstract」行，
 *   截到「关键词 / 引言」之前。中文期刊这一段格式最稳定，误判率低，配合综述对比
 *   做对齐口径。
 *
 * 两者的结果都落成 `o:<start>:<end>` / `m:<start>-<end>,…` 字符偏移表达式，
 * 由 `sliceFulltext` 原样切回——和章节范围是同一条消费链路。
 */

import type { ChapterPlan } from './fulltextPlan'
import { tidyHeading } from './fulltextRange'
import type { Translate } from './locales'
import { tpl } from './locales'

/** 一个段落块：字符区间与用段首文字取的块名。 */
export interface TextBlock {
  start: number
  end: number
  chars: number
  title: string
}

/** 一段字符区间。 */
export interface TextSpan {
  start: number
  end: number
}

/** 块的期望下限：少于这个字数的段落先并进当前块，不急着封块。 */
const BLOCK_MIN_CHARS = 320
/** 单块上限：超过就另起一块（约一两屏中文）。 */
const BLOCK_MAX_CHARS = 1600
/** 超长单行（整段无换行）切成小块时的目标长度。 */
const BLOCK_TARGET_CHARS = 1000
/** 块数上限：再长也只保留这么多块（尾部并入最后一块）。 */
const BLOCK_MAX_COUNT = 200
/** 块名长度上限（含省略号）。 */
const BLOCK_TITLE_MAX = 34
/** 相邻块之间只隔空行时合并成一个区间，避免 `m:` 里排一串碎片。 */
const BLOCK_MERGE_GAP = 6

const SENTENCE_END = new Set(['。', '！', '？', '.', '!', '?', '；', ';', '\n'])

/** 摘要只在前部找：期刊首屏之后出现的「摘要」几乎都是参考文献里的转述。 */
const ABSTRACT_HEAD_LIMIT = 5000
/** 摘要区间上限：超过就截断到句末。 */
const ABSTRACT_MAX_CHARS = 4000
/** 找不到结束标记（关键词 / 引言）时最多取这么多字。 */
const ABSTRACT_FALLBACK_CHARS = 1200

/**
 * 摘要段起始：`【摘要】`、`摘要：`、`摘 要`（中文期刊常排成字间空格）、
 * `Abstract:`。必须落在行首，正文段落里转述的「摘要」不算。
 */
const ABSTRACT_START = /(?:^|\n)[ \t\u3000]*(?:#{1,6}[ \t]*)?(?:【[ \t\u3000]*摘[ \t\u3000]*要[ \t\u3000]*】|摘[ \t\u3000]*要(?=[ \t\u3000:：\n])|Abstract(?=[ \t\u3000:：.\n]))/iu

/**
 * 摘要段结束（行首）：关键词 / Key words / 中图分类号 / 引言（带可选编号）。
 * 「引言」限定后面是空白或标点，避免把正文段落开头的「引言中提到…」当边界。
 */
const ABSTRACT_END_LINE = /(?:^|\n)[ \t\u3000]*(?:#{1,6}[ \t]*)?(?:【?[ \t\u3000]*关[ \t\u3000]*键[ \t\u3000]*词[ \t\u3000]*】?|关[ \t\u3000]*键[ \t\u3000]*字|Key[ \t]*words?|中图分类号|中图法分类号|文献标[志识]码|(?:DOI|doi)[ \t\u3000:：]|(?:(?:一|1)[ \t\u3000.、]{0,3})?引[ \t\u3000]*言(?=[ \t\u3000\n：:，,。])|前[ \t\u3000]*言(?=[ \t\u3000\n：:，,。])|绪[ \t\u3000]*论(?=[ \t\u3000\n：:，,。])|Introduction\b)/iu

/** 摘要段结束（同行）：句末标点后直接跟「关键词 / Key words」。 */
const ABSTRACT_END_INLINE = /[。.；;][ \t\u3000]*(?:【?[ \t\u3000]*关[ \t\u3000]*键[ \t\u3000]*词|关[ \t\u3000]*键[ \t\u3000]*字|Key[ \t]*words?\b)/iu

function isBlankChar(value: string | undefined): boolean {
  return value !== undefined && /[\s\u3000]/u.test(value)
}

/** 块名：段首文字，首行太短（像小标题）就接上第二行；超长截断。 */
function blockTitle(text: string): string {
  const lines: string[] = []
  for (const raw of text.split('\n')) {
    const clean = tidyHeading(raw)
    if (clean !== '') lines.push(clean)
    if (lines.length >= 2) break
  }
  const first = lines[0] ?? ''
  if (first === '') return ''
  let title = first
  if (first.length <= 16 && lines[1] !== undefined) title = `${first} · ${lines[1]}`
  return title.length > BLOCK_TITLE_MAX ? `${title.slice(0, BLOCK_TITLE_MAX)}…` : title
}

/** 超长单行的切点：目标长度附近优先落在句末标点，找不到就硬切。 */
function splitPoint(content: string, start: number, lineEnd: number): number {
  const max = Math.min(lineEnd, start + BLOCK_MAX_CHARS)
  const floor = Math.min(max, start + Math.floor(BLOCK_TARGET_CHARS * 0.5))
  for (let at = max - 1; at >= floor; at -= 1) {
    if (SENTENCE_END.has(content[at] ?? '')) return at + 1
  }
  return max
}

/**
 * 把正文切成段落块（只看换行与长度，不识别标题）。
 *
 * 规则：空行且当前块已够长才封块；累计超过上限就另起一块；单行超长就按句末
 * 切成更小的块。偏移始终是原始 `content` 的下标，块与块之间不重叠、递增。
 */
export function splitTextBlocks(content: string): TextBlock[] {
  if (content.trim() === '') return []
  const spans: [number, number][] = []
  let blockStart = -1
  let blockEnd = -1

  const close = (): void => {
    // 块首尾去掉空白：切出来的区间不把行首缩进 / 行尾空格算进去。
    let start = blockStart
    let end = blockEnd
    while (start >= 0 && start < end && isBlankChar(content[start])) start += 1
    while (end > start && isBlankChar(content[end - 1])) end -= 1
    if (start >= 0 && end > start) spans.push([start, end])
    blockStart = -1
    blockEnd = -1
  }

  let cursor = 0
  for (const line of content.split('\n')) {
    const lineStart = cursor
    const lineEnd = cursor + line.length
    cursor = lineEnd + 1

    if (line.trim() === '') {
      if (blockStart >= 0 && blockEnd - blockStart >= BLOCK_MIN_CHARS) close()
      continue
    }

    if (line.length > BLOCK_MAX_CHARS) {
      // 整段没换行的超长行：先封当前块，再按句末切成小段。
      close()
      let chunkStart = lineStart
      while (lineEnd - chunkStart > BLOCK_MAX_CHARS) {
        const chunkEnd = splitPoint(content, chunkStart, lineEnd)
        spans.push([chunkStart, chunkEnd])
        chunkStart = chunkEnd
        while (chunkStart < lineEnd && isBlankChar(content[chunkStart])) chunkStart += 1
      }
      if (lineEnd > chunkStart) spans.push([chunkStart, lineEnd])
      continue
    }

    if (blockStart < 0) {
      blockStart = lineStart
      blockEnd = lineEnd
      continue
    }
    if (lineEnd - blockStart > BLOCK_MAX_CHARS) {
      close()
      blockStart = lineStart
      blockEnd = lineEnd
      continue
    }
    blockEnd = lineEnd
  }
  close()

  if (spans.length === 0) {
    const trimmedStart = content.search(/\S/u)
    const trimmedEnd = content.trimEnd().length
    if (trimmedStart < 0 || trimmedEnd <= trimmedStart) return []
    spans.push([trimmedStart, trimmedEnd])
  }

  // 块数超限：尾部整体并入最后一块，不丢正文。
  if (spans.length > BLOCK_MAX_COUNT) {
    const tail = spans.slice(BLOCK_MAX_COUNT - 1)
    spans.splice(BLOCK_MAX_COUNT - 1, tail.length, [tail[0][0], tail[tail.length - 1][1]])
  }

  return spans.map(([start, end]) => ({
    start,
    end,
    chars: end - start,
    title: blockTitle(content.slice(start, end)),
  }))
}

/** 从 `limit` 往回找最近的换行 / 句末标点，作为摘要截断点。 */
function lastBreak(content: string, start: number, limit: number): number {
  const floor = start + Math.floor((limit - start) * 0.5)
  for (let at = limit - 1; at >= floor; at -= 1) {
    if (SENTENCE_END.has(content[at] ?? '')) return at + 1
  }
  return limit
}

/**
 * 在正文前部找「摘要 / Abstract」那一段的字符区间。
 *
 * 起点是摘要标记所在行（含「摘要」二字）；终点取最先出现的结束标记
 * （关键词 / 中图分类号 / 引言）之前。找不到结束标记时按段落边界截到
 * {@link ABSTRACT_FALLBACK_CHARS} 以内，不会一直吃到正文。识别不到返回 `null`。
 */
export function findAbstractRange(content: string): TextSpan | null {
  const head = content.slice(0, Math.min(content.length, ABSTRACT_HEAD_LIMIT))
  const startMatch = ABSTRACT_START.exec(head)
  if (startMatch === null) return null
  let start = startMatch.index
  // 跳过行首空白与 Markdown 的 `#` 标题标记，让区间从「摘要 / Abstract」本身起。
  while (start < head.length && (isBlankChar(head[start]) || head[start] === '#')) start += 1
  if (start >= content.length) return null

  const windowEnd = Math.min(content.length, start + ABSTRACT_MAX_CHARS + 2000)
  const windowText = content.slice(start, windowEnd)
  let end = -1

  const lineEnd = ABSTRACT_END_LINE.exec(windowText)
  if (lineEnd !== null) end = start + lineEnd.index
  const inlineEnd = ABSTRACT_END_INLINE.exec(windowText)
  if (inlineEnd !== null) {
    const inlinePos = start + inlineEnd.index + 1
    if (end < 0 || inlinePos < end) end = inlinePos
  }
  if (end < 0) {
    const fallback = Math.min(content.length, start + ABSTRACT_FALLBACK_CHARS)
    // 优先停在空行（段落边界）；抽不出空行才退回句末，再看长度硬截。
    const blank = content.indexOf('\n\n', start)
    end = blank >= 0 && blank < fallback && blank - start >= 40
      ? blank
      : lastBreak(content, start, fallback)
  }
  end = Math.min(end, content.length)
  while (end > start && isBlankChar(content[end - 1])) end -= 1
  if (end - start < 16) return null
  return { start, end }
}

/**
 * 选中的段落块 → 与章节同形的范围表达式（`o:` 单段 / `m:` 多段）。
 *
 * 相邻块（只隔空行）合并成一段，免得连选时 `m:` 里排一串碎片。返回的
 * `chars` 与 `sliceFulltext` 切出来的文本长度一致（多段之间按 `\n\n` 拼接计算）。
 */
export function planBlocks(
  content: string,
  blocks: readonly TextBlock[],
  selected: ReadonlySet<number>,
  t: Translate,
): ChapterPlan | null {
  const picked = [...selected]
    .filter((index) => Number.isInteger(index) && index >= 0 && index < blocks.length)
    .sort((a, b) => a - b)
  if (picked.length === 0) return null

  const spans: TextSpan[] = []
  for (const index of picked) {
    const block = blocks[index] as TextBlock
    const last = spans.at(-1)
    if (last !== undefined && block.start - last.end <= BLOCK_MERGE_GAP) last.end = block.end
    else spans.push({ start: block.start, end: block.end })
  }

  const range = spans.length === 1
    ? `o:${spans[0].start}:${spans[0].end}`
    : `m:${spans.map(({ start, end }) => `${start}-${end}`).join(',')}`
  const scope = picked.length === 1
    ? tpl(t('fulltext.scope.blocks'), { value: (blocks[picked[0]] as TextBlock).title })
    : tpl(t('fulltext.scope.blockMany'), { n: picked.length })

  return {
    range,
    scope,
    chars: spans.reduce((total, { start, end }) => total + (end - start), (spans.length - 1) * 2),
    estimated: false,
    fallbackAll: false,
    // 段落块的偏移直接来自同一份 content，不存在章节那种「标题对不上」的回退。
    chapters: spans.map(({ start, end }, index) => ({ index, start, end })),
  }
}
