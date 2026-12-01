import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import vm from 'node:vm'
import { test } from 'node:test'
import ts from 'typescript'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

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
const { annotationText, annotationSetText } = load(resolve('src/client/compose.ts'))
const { annotationChars } = load(resolve('src/client/annotationDigest.ts'))
const { digestEvidenceIn } = load(resolve('src/client/digestEvidence.ts'))
const { AnnotationTagBadges } = load(resolve('src/client/AnnotationTagBadges.tsx'))
const { dicts } = load(resolve('src/client/locales.ts'))
const annotation = {
  key: 'ABCD2345', attachmentKey: 'ATTACH23', type: 'highlight', text: '高亮原文',
  comment: '我的评论', color: '#ffd400', pageLabel: '3', position: { pageIndex: 2, rects: [] },
  tags: [{ tag: '研究方法', type: 1 }, { tag: '口臭机制', type: 1 }],
}

test('单条引用、汇总预览与提交共用的文本均携带标签，保留证据编号', () => {
  for (const language of ['zh', 'en']) {
    const t = key => dicts[language][key] ?? key
    const detail = { key: 'PAPER234', title: '论文', creators: [], year: '', bib: '' }
    const single = annotationText(t, detail, annotation)
    assert.match(single, /研究方法、口臭机制/u)
    const paper = { ...detail, creators: '', annotations: [annotation], notes: [], annotationTotal: 1, noteTotal: 0, continued: false, hasMore: false }
    const batch = { papers: [paper], annotations: 1, notes: 0, chars: 500 }
    const text = annotationSetText(t, batch, { index: 1, total: 1, from: 1, to: 1,
      overall: { papers: 1, annotations: 1, notes: 0, chars: 500, missingPapers: 0, missingItems: 0 } })
    assert.match(text, /研究方法、口臭机制/u)
    assert.match(text, /E1\.1/u)
    const sources = digestEvidenceIn(t, text)
    assert.equal(sources.length, 1)
    assert.equal(sources[0].target.id, 'E1.1')
    assert.match(text, language === 'zh' ? /标签：/u : /Tags:/u)
    assert.ok(annotationChars(annotation) > annotationChars({ ...annotation, tags: [] }))
    assert.doesNotMatch(annotationText(t, detail, { ...annotation, tags: undefined }), /标签：|Tags:/u)
  }
})

test('汇总勾选行以只读标签展示，特殊字符安全转义，无标签时不占行', () => {
  const t = key => dicts.zh[key] ?? key
  const html = renderToStaticMarkup(React.createElement(AnnotationTagBadges, { t,
    annotation: { ...annotation, tags: [{ tag: '<script> & 机制', type: 1 }] } }))
  assert.match(html, /&lt;script&gt; &amp; 机制/u)
  assert.doesNotMatch(html, /<button|<input|<script>/u)
  assert.equal(renderToStaticMarkup(React.createElement(AnnotationTagBadges, { t, annotation: { ...annotation, tags: [] } })), '')
})
