/**
 * 中文 PDF 的 Zotero 全文索引常把字拆成带间距的文本块（「口 腔 菌 群」），
 * 还有紧邻数字的形近字母（「P<0.O1」）。
 *
 * 索引本身是所有偏移、版本与校验的锚（start/end、revision、hash、标注高亮、
 * TextViewer 的 textContent ≡ content），**不能改也不能回写**。这里只提供
 * 在「出口」使用的展示归一化：给模型、界面、剪贴板。纯函数、幂等、不依赖环境。
 */

/** 汉字、中文标点、全角符号与数字：它们之间的水平空白是排版噪声。 */
const DENSE = '\\p{Script=Han}\\u3000-\\u303f\\uff01-\\uff5e0-9'
const HAN_GAP = `(?<=[${DENSE}])[ \\t\\u00a0\\u3000]+(?=[${DENSE}])`
/** 紧邻数字的形近字母：0.O1 → 0.01、1l0 → 110。只在两侧有数字/小数点时改，不碰正常英文。 */
const NUM_ZERO = /(?<=[0-9.])[Oo](?=[0-9])/g
const NUM_ONE = /(?<=[0-9.])[lI](?=[0-9])/g

/**
 * 去掉 CJK 字间空格、修正数字形近字。
 *
 * 规则故意保守：拉丁字母两侧的空格（in vitro、SPSS 26）、换行、全角标点一概保留；
 * 缺字与乱码无法从字符串还原，不做猜测式改写。结果只用于展示与送模型，
 * 绝不能被当作定位、哈希或校验的依据。
 */
export function normalizeIndexedText(text: string): string {
  if (text === '') return text
  return text
    .replace(new RegExp(HAN_GAP, 'gu'), '')
    .replace(NUM_ZERO, '0')
    .replace(NUM_ONE, '1')
}

export interface IndexedTextQuality {
  /** 抽取质量低到需要在引用前提示「请核对原页」。 */
  low: boolean
  /** 被判定为排版噪声、归一化时会删掉的汉字间空白处数。 */
  spaces: number
}

/**
 * 评估一份原始索引文本的抽取质量（只读，不改字）。
 *
 * 判「低」的两条依据：字间空格密度高（每千字 10 处以上，抽样里 13/14 篇会命中），
 * 或含替换字符/控制符。缺字无法从这里检出，仅作文案提醒。
 */
export function indexedTextQuality(raw: string): IndexedTextQuality {
  let spaces = 0
  if (raw !== '') {
    const gap = new RegExp(HAN_GAP, 'gu')
    for (const _ of raw.matchAll(gap)) spaces++
  }
  const corrupt = /[\uFFFD\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(raw)
  const low = corrupt || (spaces >= 20 && spaces / Math.max(raw.length, 1) >= 0.01)
  return { low, spaces }
}

/** 模型读取结果里承载「原文摘录」的字段名；只对这些字段做展示归一化。 */
const QUOTE_KEYS = new Set(['quote', 'excerpt', 'before', 'after', 'contextQuote', 'snippet'])

/**
 * 模型侧读取结果的深拷贝归一化：只改写摘录类字段，其余（判断、评论、id、
 * 版本、偏移、哈希）原样保留。只用于 MCP 工具输出这类单向消费路径，
 * 不要用在会被客户端回写的数据上。
 */
export function normalizeQuoteFields<T>(value: T, key?: string): T {
  if (typeof value === 'string') {
    return (key !== undefined && QUOTE_KEYS.has(key) ? normalizeIndexedText(value) : value) as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeQuoteFields(item)) as T
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeQuoteFields(v, k)
    }
    return out as T
  }
  return value
}
