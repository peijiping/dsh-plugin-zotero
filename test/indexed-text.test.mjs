import assert from 'node:assert/strict'
import { test } from 'node:test'
import { indexedTextQuality, normalizeIndexedText, normalizeQuoteFields } from '../lib/zotero/indexedText.js'
import { positions } from '../lib/research/evidence.js'

test('删除汉字/数字之间的水平空白，保留英文词距与换行', () => {
  assert.equal(normalizeIndexedText('口 腔 菌 群'), '口腔菌群')
  assert.equal(normalizeIndexedText('结 论 益 生 菌 含 片'), '结论益生菌含片')
  assert.equal(normalizeIndexedText('共 37 例'), '共37例')
  assert.equal(normalizeIndexedText('采用 SPSS 26.0 分析'), '采用 SPSS 26.0分析')
  assert.equal(normalizeIndexedText('in vitro study'), 'in vitro study')
  assert.equal(normalizeIndexedText('口 腔\n菌 群'), '口腔\n菌群')
  assert.equal(normalizeIndexedText('口\u3000腔'), '口腔')
  assert.equal(normalizeIndexedText(''), '')
})

test('修正紧邻数字的形近字母，幂等', () => {
  assert.equal(normalizeIndexedText('P<0.O1'), 'P<0.01')
  assert.equal(normalizeIndexedText('1l0 例'), '110例')
  assert.equal(normalizeIndexedText('Version 1O'), 'Version 1O')
  const sample = '口 腔 菌 群 P<0.O1 结 论'
  const once = normalizeIndexedText(sample)
  assert.equal(once, '口腔菌群 P<0.01结论')
  assert.equal(normalizeIndexedText(once), once)
})

test('质量判定：密集字间空格或替换字提示低质量，正常文本不误报', () => {
  const spaced = '口 腔 菌 群 与 胃 肠 道 疾 病 的 关 系 研 究 '.repeat(8)
  assert.equal(indexedTextQuality(spaced).low, true)
  assert.ok(indexedTextQuality(spaced).spaces >= 20)
  assert.equal(indexedTextQuality('口腔菌群与胃肠道疾病的关系研究').low, false)
  assert.equal(indexedTextQuality('In vitro study of oral microbiota in 37 patients.').low, false)
  assert.equal(indexedTextQuality('bad\uFFFDtext').low, true)
})

test('归一化后的 quote 仍能在原始索引上唯一定位', () => {
  const raw = '前 言\n口 腔 菌 群 与 胃 肠 道 疾 病 的 关 系 研 究\nP<0.O1 有 统 计 学 意 义'
  const quote = normalizeIndexedText('口 腔 菌 群 与 胃 肠 道 疾 病')
  assert.equal(quote, '口腔菌群与胃肠道疾病')
  const hits = positions(raw, quote)
  assert.equal(hits.length, 1)
  assert.equal(raw.slice(hits[0][0], hits[0][1]).replace(/\s+/gu, ''), quote)
  // 数字形近字：展示用 0.01，原始索引里是 0.O1，仍可定位。
  const numeric = positions(raw, 'P<0.01')
  assert.equal(numeric.length, 1)
  assert.equal(raw.slice(numeric[0][0], numeric[0][1]), 'P<0.O1')
})

test('normalizeQuoteFields 只改摘录类字段', () => {
  const input = {
    quote: '口 腔 菌 群',
    before: '结 论',
    excerpt: 'P<0.O1',
    value: '口 腔 菌 群',
    judgment: '口 腔 菌 群',
    tags: ['口 腔 菌 群'],
    nested: { quote: '益 生 菌', id: 'ABC' },
  }
  const out = normalizeQuoteFields(input)
  assert.equal(out.quote, '口腔菌群')
  assert.equal(out.before, '结论')
  assert.equal(out.excerpt, 'P<0.01')
  assert.equal(out.value, '口 腔 菌 群')
  assert.equal(out.judgment, '口 腔 菌 群')
  assert.deepEqual(out.tags, ['口 腔 菌 群'])
  assert.equal(out.nested.quote, '益生菌')
  assert.equal(out.nested.id, 'ABC')
  assert.equal(input.quote, '口 腔 菌 群')
})
