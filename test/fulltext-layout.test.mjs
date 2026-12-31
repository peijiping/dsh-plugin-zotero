import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import vm from 'node:vm'
import { test } from 'node:test'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const cache = new Map()
function load(path) {
  if (cache.has(path)) return cache.get(path).exports
  const mod = { exports: {} }
  cache.set(path, mod)
  const compiled = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText
  const localRequire = name => {
    if (!name.startsWith('.')) return require(name)
    const base = resolve(dirname(path), name)
    return load(['.ts', '.tsx'].map(ext => base + ext).find(existsSync))
  }
  vm.runInThisContext(`(function(require,module,exports){${compiled}\n})`, { filename: path })(localRequire, mod, mod.exports)
  return mod.exports
}

const { splitLayoutBlocks } = load(resolve('src/client/fulltextLayout.ts'))
const strip = (value) => value.replace(/\s+/gu, '')

function line(page, y, x0, size, text) {
  return { page, y, x0, x1: x0 + text.length * size, size, text }
}

/** 用重复短句生成指定字数的中文段落（不含换行）。 */
function prose(chars, seed = '结论') {
  const sentence = `${seed}：益生菌含片可降低口臭患者的挥发性硫化物浓度，且耐受性良好。`
  let out = ''
  while (out.length < chars) out += sentence
  return out.slice(0, chars)
}

/**
 * 把一个段落拆成若干视觉行：第一行缩进（x0=95），续行顶左边距（x0=74）。
 * 返回 { lines, startY }，行距 27pt。
 */
function paragraphLines(page, startY, text, seed = '段') {
  const lines = []
  const perLine = 80
  let y = startY
  for (let offset = 0; offset < text.length; offset += perLine) {
    const chunk = text.slice(offset, offset + perLine)
    const x0 = offset === 0 ? 95 : 74
    lines.push(line(page, y, x0, 10.5, chunk))
    y -= 27
  }
  return { lines, nextY: y + 27 }
}

function contentOf(lines) {
  return lines.map((item) => item.text).join('\n')
}

test('版面段落：标题并入紧随正文段，缩进分出新段', () => {
  const p1 = prose(420, '第一段')
  const p2 = prose(420, '第二段')
  const first = paragraphLines(1, 700, p1)
  const second = paragraphLines(1, first.nextY - 31, p2)
  const lines = [line(1, 760, 74, 13.5, '1. 引言'), ...first.lines, ...second.lines]
  const content = contentOf(lines)
  const blocks = splitLayoutBlocks(content, lines)
  assert.equal(blocks.length, 2)
  assert.ok(blocks[0].title.startsWith('1. 引言 · '), `块名：${blocks[0].title}`)
  assert.ok(blocks[0].title.includes('第一段'), `块名：${blocks[0].title}`)
  assert.equal(
    strip(content.slice(blocks[0].start, blocks[0].end)),
    strip(content.slice(content.indexOf('1. 引言'), content.indexOf(second.lines[0].text))),
  )
  assert.equal(strip(content.slice(blocks[1].start, blocks[1].end)), p2)
})

test('版面段落：跨页续段不被页码标记切开，页码留在块区间内', () => {
  const p1 = prose(380, '跨页段')
  const p2 = prose(380, '次段')
  const p1Lines = []
  let y = 300
  for (let offset = 0; offset < 240; offset += 80) {
    p1Lines.push(line(1, y, offset === 0 ? 95 : 74, 10.5, p1.slice(offset, offset + 80)))
    y -= 27
  }
  const page2 = [line(2, 790, 290, 9, '—2—')]
  let py = 750
  for (let offset = 240; offset < p1.length; offset += 80) {
    page2.push(line(2, py, 74, 10.5, p1.slice(offset, offset + 80)))
    py -= 27
  }
  const p2Lines = []
  let offset = 0
  let ty = py - 31
  while (offset < p2.length) {
    p2Lines.push(line(2, ty, offset === 0 ? 95 : 74, 10.5, p2.slice(offset, offset + 80)))
    ty -= 27
    offset += 80
  }
  const lines = [...p1Lines, ...page2, ...p2Lines]
  const content = contentOf(lines)
  const blocks = splitLayoutBlocks(content, lines)
  assert.equal(blocks.length, 2)
  const firstSlice = content.slice(blocks[0].start, blocks[0].end)
  assert.ok(strip(firstSlice).startsWith(p1.slice(0, 80)), `块首：${firstSlice.slice(0, 20)}`)
  assert.ok(firstSlice.includes('—2—'), '跨页块应包含中间的页码标记')
  assert.ok(strip(firstSlice).endsWith(p1.slice(p1.length - 40)), '跨页段必须连到段尾')
  assert.equal(strip(content.slice(blocks[1].start, blocks[1].end)), p2)
})

test('版面段落：无缩进时用段间行距切分（block 段落）', () => {
  const p1 = prose(400, '甲')
  const p2 = prose(400, '乙')
  const lines = []
  let y = 700
  for (let offset = 0; offset < p1.length; offset += 80) {
    lines.push(line(1, y, 74, 10.5, p1.slice(offset, offset + 80)))
    y -= 27
  }
  y -= 5 // 段间多 5pt（总间距 32pt）
  for (let offset = 0; offset < p2.length; offset += 80) {
    lines.push(line(1, y, 74, 10.5, p2.slice(offset, offset + 80)))
    y -= 27
  }
  const content = contentOf(lines)
  const blocks = splitLayoutBlocks(content, lines)
  assert.equal(blocks.length, 2)
  assert.equal(strip(content.slice(blocks[0].start, blocks[0].end)), p1)
  assert.equal(strip(content.slice(blocks[1].start, blocks[1].end)), p2)
})

test('版面段落：非正文连续块（表题+表格）整组为一块，标题取首行', () => {
  const p1 = prose(400, '前文')
  const p2 = prose(400, '后文')
  const first = paragraphLines(1, 700, p1)
  const tableY = first.nextY - 35
  const table = [
    line(1, tableY, 74, 10, '表 1 两组患者的基线特征'),
    line(1, tableY - 18, 90, 8.5, '组别 例数 年龄'),
    line(1, tableY - 32, 90, 8.5, '试验组 30 45.2'),
    line(1, tableY - 46, 90, 8.5, '对照组 30 44.8'),
  ]
  const second = paragraphLines(1, tableY - 80, p2)
  const lines = [...first.lines, ...table, ...second.lines]
  const content = contentOf(lines)
  const blocks = splitLayoutBlocks(content, lines)
  assert.equal(blocks.length, 3)
  assert.equal(blocks[1].title, '表 1 两组患者的基线特征')
  const auxSlice = content.slice(blocks[1].start, blocks[1].end)
  assert.ok(auxSlice.startsWith('表 1 两组患者的基线特征'))
  assert.ok(auxSlice.includes('试验组 30 45.2'))
  assert.ok(!auxSlice.includes('前文'))
  assert.equal(strip(content.slice(blocks[0].start, blocks[0].end)), p1)
  assert.equal(strip(content.slice(blocks[2].start, blocks[2].end)), p2)
})

test('版面段落：超长段按句末标点拆块，每块不超过上限且首块保留标题', () => {
  const sentence = '益生菌含片可降低口臭患者的挥发性硫化物浓度且耐受性良好。'
  const body = Array.from({ length: 60 }, () => sentence).join('')
  const first = paragraphLines(1, 700, body)
  const lines = [line(1, 760, 74, 13.5, '2. 结果'), ...first.lines]
  const content = contentOf(lines)
  const blocks = splitLayoutBlocks(content, lines)
  assert.ok(blocks.length >= 2, `应拆成多块，实际 ${blocks.length}`)
  for (const block of blocks) assert.ok(block.chars <= 1600, `块过长：${block.chars}`)
  assert.ok(blocks[0].title.startsWith('2. 结果 · '), `块名：${blocks[0].title}`)
  const joined = blocks.map((block) => content.slice(block.start, block.end)).join('')
  assert.equal(joined.replace(/\s+/gu, ''), content.replace(/\s+/gu, ''))
  assert.ok(blocks[0].end < content.length)
  assert.ok(content[blocks[0].end - 1] === '。', '切点应落在句末')
})

test('版面段落：对齐忽略连字符/空白差异，对齐失败返回空数组', () => {
  const p = prose(360, '比对')
  const first = paragraphLines(1, 700, p)
  const lines = first.lines
  // 全文里少了连字符、多了空格，依然能对齐
  const content = contentOf(lines).replace(/(\S)(\S)/u, '$1 $2').replace(/。/u, '。')
  const blocks = splitLayoutBlocks(`pseudo-halitosis ${content}`, [
    line(1, 800, 74, 10.5, 'pseudo-halitosis'),
    ...lines,
  ])
  // 第一行作为正文段太短会与后面的段合并，但整体必须对齐成功且块覆盖全文
  assert.ok(blocks.length >= 1)
  assert.equal(blocks[0].start, 0)
  assert.equal(blocks.at(-1).end, `pseudo-halitosis ${content}`.trimEnd().length)
  // 内容完全对不上 → 不给段落块
  assert.deepEqual(splitLayoutBlocks('这是另一篇完全不同的文章内容。'.repeat(20), lines), [])
  assert.deepEqual(splitLayoutBlocks('', lines), [])
  assert.deepEqual(splitLayoutBlocks('正文', []), [])
})

test('版面段落：块数超过 200 时两两合并，仍保持有序且不越界', () => {
  const lines = []
  const paragraphs = []
  let y = 760
  for (let index = 0; index < 210; index += 1) {
    const text = prose(400, `第${index}段`)
    paragraphs.push(text)
    lines.push(line(1, y, 95, 10.5, text.slice(0, 80)))
    y -= 27
    let offset = 80
    while (offset < text.length) {
      lines.push(line(1, y, 74, 10.5, text.slice(offset, offset + 80)))
      y -= 27
      offset += 80
    }
    y -= 5 // 段间多 5pt，确保每段分开
  }
  const content = contentOf(lines)
  const blocks = splitLayoutBlocks(content, lines)
  assert.equal(blocks.length, 200)
  let previousEnd = 0
  for (const block of blocks) {
    assert.ok(block.start >= previousEnd, '块必须有序且不重叠')
    assert.ok(block.end > block.start)
    assert.ok(block.title.length > 0 && block.title.length <= 40)
    previousEnd = block.end
  }
  assert.equal(blocks.at(-1).end, content.trimEnd().length)
})

test('版面段落：段内有上下标顺序差异时用首尾锚点对齐', () => {
  const varied = Array.from({ length: 12 }, (_, i) => `第${i}项指标在试验后下降${i * 3}个百分点，受试者耐受良好。`).join('')
  const para = `${varied.slice(0, 140)}H2S${varied.slice(140)}`
  const { lines } = paragraphLines(1, 700, para)
  const content = contentOf(lines).replace('H2S', 'HS2')
  const blocks = splitLayoutBlocks(content, lines)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].start, 0)
  assert.equal(blocks[0].end, content.trimEnd().length)
  assert.ok(content.slice(blocks[0].start, blocks[0].end).includes('HS2'))
})
