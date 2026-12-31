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

const { splitTextBlocks, findAbstractRange, planBlocks } = load(resolve('src/client/fulltextBlocks.ts'))
const { sliceFulltext } = load(resolve('src/client/fulltextRange.ts'))
const { dicts } = load(resolve('src/client/locales.ts'))
const t = key => dicts.zh[key] ?? key

/** 用重复短句拼出指定字数的中文段落，模拟 PDF 抽取文本。 */
function paragraph(chars, seed = '结论') {
  const sentence = `${seed}：益生菌含片可降低口臭患者的挥发性硫化物浓度，且耐受性良好。`
  let out = ''
  while (out.length < chars) out += sentence
  return out.slice(0, chars)
}

test('段落块：空白文档返回空数组', () => {
  assert.deepEqual(splitTextBlocks(''), [])
  assert.deepEqual(splitTextBlocks('   \n\n  '), [])
})

test('段落块：短文本只切一块，并覆盖首尾', () => {
  const content = '  一段很短的正文。\n第二行。  '
  const blocks = splitTextBlocks(content)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].start, content.search(/\S/u))
  assert.equal(blocks[0].end, content.trimEnd().length)
  assert.equal(blocks[0].chars, blocks[0].end - blocks[0].start)
  assert.equal(blocks[0].title, '一段很短的正文。 · 第二行。')
})

test('段落块：长文档切成多块，偏移有序不重叠且不丢正文', () => {
  const paras = []
  for (let index = 0; index < 8; index += 1) paras.push(`${index + 1} 第${index + 1}节标题\n${paragraph(520, `段${index + 1}`)}`)
  const content = paras.join('\n\n')
  const blocks = splitTextBlocks(content)
  assert.ok(blocks.length >= 3, `应切成多块，实际 ${blocks.length}`)
  let previousEnd = 0
  for (const block of blocks) {
    assert.ok(block.start >= previousEnd, '块必须递增且不重叠')
    assert.ok(block.end > block.start)
    assert.equal(block.chars, block.end - block.start)
    assert.ok(block.chars <= 1700, `块过长：${block.chars}`)
    assert.ok(block.title.length > 0 && block.title.length <= 35, `块名异常：${block.title}`)
    previousEnd = block.end
  }
  // 拼回内容：去掉空白后应覆盖全文（块之间只跳过了空行换行）。
  const rebuilt = blocks.map(block => content.slice(block.start, block.end)).join('').replace(/\s+/gu, '')
  assert.equal(rebuilt, content.replace(/\s+/gu, ''))
})

test('段落块：块名取自段首文字，短首行接第二行', () => {
  const content = `3 结 果\n3.1 两组口臭值比较\n${paragraph(600)}`
  const blocks = splitTextBlocks(content)
  assert.equal(blocks.length, 1)
  assert.ok(blocks[0].title.startsWith('3 结果'), `实际块名：${blocks[0].title}`)
  assert.ok(blocks[0].title.includes('·'))
  assert.ok(blocks[0].title.includes('3.1 两组口臭值比较'))
  assert.ok(blocks[0].title.length <= 35)
})

test('段落块：没有换行的超长单行按句末切分', () => {
  const content = paragraph(5200, '长段')
  const blocks = splitTextBlocks(content)
  assert.ok(blocks.length >= 4, `应切成多块，实际 ${blocks.length}`)
  for (const block of blocks) assert.ok(block.chars <= 1700)
  const rebuilt = blocks.map(block => content.slice(block.start, block.end)).join('').replace(/\s+/gu, '')
  assert.equal(rebuilt, content.replace(/\s+/gu, ''))
})

test('段落块：块数超 200 时尾部并入最后一块', () => {
  const paras = []
  for (let index = 0; index < 460; index += 1) paras.push(paragraph(400, `段${index}`))
  const content = paras.join('\n\n')
  const blocks = splitTextBlocks(content)
  assert.equal(blocks.length, 200)
  assert.equal(blocks.at(-1).end, content.length)
})

test('planBlocks：未选返回 null，越界索引被忽略', () => {
  const content = `${paragraph(600)}\n\n${paragraph(600, '二')}\n\n${paragraph(600, '三')}`
  const blocks = splitTextBlocks(content)
  assert.equal(planBlocks(content, blocks, new Set(), t), null)
  assert.equal(planBlocks(content, blocks, new Set([99, -1]), t), null)
})

test('planBlocks：单块 → o: 区间，切片与块正文一致', () => {
  const content = `${paragraph(700)}\n\n${paragraph(700, '二')}`
  const blocks = splitTextBlocks(content)
  const plan = planBlocks(content, blocks, new Set([0]), t)
  assert.ok(plan !== null)
  assert.match(plan.range, /^o:\d+:\d+$/u)
  assert.equal(plan.fallbackAll, false)
  assert.equal(plan.estimated, false)
  const slice = sliceFulltext(content, `${plan.range}|${encodeURIComponent(plan.scope)}`)
  assert.equal(slice.text, content.slice(blocks[0].start, blocks[0].end))
  assert.equal(plan.chars, slice.text.length)
  assert.ok(plan.scope.includes('段落块') && plan.scope.includes(blocks[0].title))
})

test('planBlocks：不相邻多块 → m: 区间，按顺序拼接', () => {
  const content = `${paragraph(700)}\n\n${paragraph(700, '二')}\n\n${paragraph(700, '三')}`
  const blocks = splitTextBlocks(content)
  const plan = planBlocks(content, blocks, new Set([2, 0]), t)
  assert.ok(plan !== null)
  assert.match(plan.range, /^m:\d+-\d+,\d+-\d+$/u)
  const slice = sliceFulltext(content, plan.range)
  const expected = [0, 2].map(index => content.slice(blocks[index].start, blocks[index].end)).join('\n\n')
  assert.equal(slice.text, expected)
  assert.equal(plan.chars, slice.text.length)
  assert.ok(plan.scope.includes('2'))
})

test('planBlocks：相邻块合并为一个 o: 区间', () => {
  const content = `${paragraph(700)}\n\n${paragraph(700, '二')}\n\n${paragraph(700, '三')}`
  const blocks = splitTextBlocks(content)
  const plan = planBlocks(content, blocks, new Set([0, 1]), t)
  assert.ok(plan !== null)
  assert.match(plan.range, /^o:\d+:\d+$/u)
  const slice = sliceFulltext(content, plan.range)
  assert.equal(slice.text, content.slice(blocks[0].start, blocks[1].end))
  assert.equal(plan.chars, slice.text.length)
})

test('摘要：中文【摘要】截到【关键词】之前', () => {
  const content = [
    '益生菌含片对口臭患者口腔菌群及挥发性硫化物的影响',
    '',
    '【摘要】目的 评价益生菌含片对口臭患者口腔菌群的影响。方法 选取口臭患者 60 例，随机分为两组。结果 试验组口臭值明显降低（P<0.05）。结论 益生菌含片可改善口腔微生态环境。',
    '【关键词】益生菌；口臭；口腔菌群',
    '',
    '1 引言',
    '口臭是常见的口腔疾病…',
  ].join('\n')
  const span = findAbstractRange(content)
  assert.ok(span !== null)
  const slice = sliceFulltext(content, `o:${span.start}:${span.end}`)
  assert.ok(slice.text.startsWith('【摘要】目的'), `实际开头：${slice.text.slice(0, 12)}`)
  assert.ok(slice.text.includes('结论 益生菌含片'))
  assert.ok(!slice.text.includes('关键词'))
  assert.ok(!slice.text.includes('引言'))
})

test('摘要：摘要与关键词同行时也截得掉', () => {
  const content = `标题\n摘要：目的 评价益生菌含片的效果。方法 选取 60 例患者。结果 差异显著（P<0.05）。关键词：益生菌；口臭\n1 引言\n正文`
  const span = findAbstractRange(content)
  assert.ok(span !== null)
  const text = content.slice(span.start, span.end)
  assert.ok(text.startsWith('摘要：'), `实际开头：${text.slice(0, 8)}`)
  assert.ok(text.includes('差异显著'))
  assert.ok(!text.includes('关键词'))
})

test('摘要：英文 Abstract 截到 Keywords 之前', () => {
  const content = [
    'Probiotics and oral health',
    '',
    'Abstract: This study evaluates probiotics lozenges in halitosis patients. Sixty patients were randomised into two groups. Results showed a significant reduction in VSC levels.',
    'Keywords: probiotics; halitosis; oral microbiota',
    '',
    '1. Introduction',
    'Halitosis is common...',
  ].join('\n')
  const span = findAbstractRange(content)
  assert.ok(span !== null)
  const text = content.slice(span.start, span.end)
  assert.ok(text.startsWith('Abstract:'), `实际开头：${text.slice(0, 10)}`)
  assert.ok(text.includes('significant reduction'))
  assert.ok(!text.includes('Keywords'))
  assert.ok(!text.includes('Introduction'))
})

test('摘要：截到「1 引言」行之前', () => {
  const content = `标题\n摘 要 目的 了解口臭患者的口腔菌群特征。方法 收集 60 例患者唾液样本。结果 菌群多样性明显下降。\n1 引言\n口臭影响社交…`
  const span = findAbstractRange(content)
  assert.ok(span !== null)
  const text = content.slice(span.start, span.end)
  assert.ok(text.startsWith('摘 要 目的') || text.startsWith('摘 要'), `实际开头：${text.slice(0, 10)}`)
  assert.ok(text.includes('菌群多样性'))
  assert.ok(!text.includes('引言'))
})

test('摘要：没有结束标记时按段落边界截断，不会吃到正文', () => {
  const content = `标题\n摘要：${paragraph(400)}\n\n${paragraph(1200, '正文')}`
  const span = findAbstractRange(content)
  assert.ok(span !== null)
  const text = content.slice(span.start, span.end)
  assert.ok(text.startsWith('摘要：'))
  assert.ok(text.length <= 1300, `实际长度 ${text.length}`)
  assert.ok(!text.includes('正文'))
  assert.ok(content.slice(span.end).trim().startsWith('正文'))
})

test('摘要：正文里转述的「摘要」不误判，无摘要返回 null', () => {
  assert.equal(findAbstractRange('这是一篇没有摘要的短文章。\n\n正文内容。'), null)
  const quoted = `标题\n\n正文第一段提到摘要：这里只是正文里转述的摘要二字，并非真的摘要段落。\n\n更多正文。`
  assert.equal(findAbstractRange(quoted), null)
})

test('摘要：Markdown 的 ## 摘要 也能识别', () => {
  const content = `# 论文\n\n## 摘要\n\n目的 评价益生菌含片的效果。方法 选取 60 例。结果 差异显著。结论 可改善口臭。\n\n## 关键词\n\n益生菌；口臭\n\n## 引言\n\n正文`
  const span = findAbstractRange(content)
  assert.ok(span !== null)
  const text = content.slice(span.start, span.end)
  assert.ok(text.startsWith('摘要'), `实际开头：${text.slice(0, 8)}`)
  assert.ok(!text.includes('关键词'))
})

test('摘要：距离起点太近（少于 16 字）视为无效', () => {
  assert.equal(findAbstractRange('摘要\n关键词'), null)
})

test('文案：段落块与摘要的新 key 在中英文里都存在', () => {
  for (const language of ['zh', 'en']) {
    for (const key of [
      'insert.menu.blocks', 'insert.tip.blocks', 'insert.menu.noChaptersWithBlocks',
      'fulltext.option.blocks', 'fulltext.scope.blocks', 'fulltext.scope.blockMany', 'fulltext.scope.abstract',
      'review.blocks', 'review.blocksChoose', 'review.abstractMissing',
    ]) {
      assert.ok(dicts[language][key], `缺少 ${language} 文案：${key}`)
    }
  }
})
