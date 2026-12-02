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
const { parsePdfPosition } = load(resolve('src/zotero/pdf-position.ts'))
const { AnnotationOverlay } = load(resolve('src/client/viewer/AnnotationOverlay.tsx'))
const { textGeometry, annotationBoxes, hitAnnotation } = load(resolve('src/client/viewer/annotationGeometry.ts'))
const base = { key: 'TEST', type: 'highlight', color: '#ffd400', comment: '', position: null }
function viewport(scale = 1, rotation = 0) {
  return { scale, width: 600 * scale, height: 800 * scale,
    convertToViewportPoint(x, y) {
      return rotation === 90 ? [y * scale, x * scale] : [x * scale, (800 - y) * scale]
    } }
}

test('读取四类原始位置，保留墨迹、线宽、字号和旋转；坏数据不会破坏有效几何', () => {
  const ink = parsePdfPosition(JSON.stringify({ pageIndex: 4, width: 2,
    paths: [[10, 20, 30, 40], [1, 2, 3], [0, 'bad', 2, 3]] }))
  assert.deepEqual(ink, { pageIndex: 4, rects: [], paths: [[10, 20, 30, 40]], width: 2 })
  for (const type of ['text', 'image', 'note']) {
    const position = parsePdfPosition(JSON.stringify({ pageIndex: 4, rects: [[10, 20, 110, 40]], fontSize: 14, rotation: 30 }))
    assert.equal(position.rects.length, 1, type)
    assert.equal(position.fontSize, 14)
    assert.equal(position.rotation, 30)
  }
  for (const bad of ['', 'broken', 'null', '{}', '{"pageIndex":-1,"rects":[[1,2,3,4]]}',
    '{"pageIndex":1,"paths":[[1,2,3]]}']) assert.equal(parsePdfPosition(bad), null)
  const position = parsePdfPosition('{"pageIndex":0,"rects":[[1,2,3,4],[1,2]],"width":-1,"fontSize":0}')
  assert.deepEqual(position, { pageIndex: 0, rects: [[1, 2, 3, 4]] })
})

test('文字按缩放及页面/自身旋转保持中心位置与点击范围，墨迹命中笔画且可定位', () => {
  for (const scale of [0.75, 1, 2]) for (const rotation of [0, 90]) {
    const vp = viewport(scale, rotation)
    const ann = { ...base, type: 'text', position: { pageIndex: 0, rects: [[10, 20, 110, 40]], rotation: 35 } }
    const geometry = textGeometry(ann, vp)
    const [a, b, c, d, e, f] = geometry.matrix
    const center = vp.convertToViewportPoint(60, 30)
    assert.ok(Math.abs(a * 50 + c * 10 + e - center[0]) < 1e-7)
    assert.ok(Math.abs(b * 50 + d * 10 + f - center[1]) < 1e-7)
    assert.equal(hitAnnotation(ann, vp, ...center), true)
    assert.equal(hitAnnotation(ann, vp, center[0] + 300, center[1] + 300), false)
    const ink = { ...base, type: 'ink', position: { pageIndex: 4, rects: [], width: 2, paths: [[10, 20, 100, 100], [150, 150, 160, 160]] } }
    assert.ok(annotationBoxes(ink, vp)[0].width > 0)
    assert.equal(hitAnnotation(ink, vp, ...vp.convertToViewportPoint(55, 60)), true)
    assert.equal(hitAnnotation(ink, vp, ...vp.convertToViewportPoint(100, 30)), false)
  }
})

test('覆盖层显示真实文字、实线区域、折角笔记、多段墨迹，同时保留高亮与下划线', () => {
  const position = { pageIndex: 4, rects: [[10, 20, 110, 40]], fontSize: 14, rotation: 0 }
  const annotations = ['text', 'image', 'note', 'highlight', 'underline'].map((type, i) => ({
    ...base, key: String(i), type, position, comment: type === 'text' ? '对方的风格的 <script>' : '',
  }))
  annotations.push({ ...base, key: 'ink', type: 'ink', position: { pageIndex: 4, rects: [], width: 2,
    paths: [[1, 2, 3, 4], [5, 6, 7, 8]] } })
  const html = renderToStaticMarkup(React.createElement(AnnotationOverlay, { annotations, viewport: viewport(2), flashKey: null }))
  assert.match(html, /对方的风格的 &lt;script&gt;/u)
  assert.match(html, /font-size:14px/u)
  assert.match(html, /border:4px solid #ffd400/u)
  assert.match(html, /viewBox="0 0 16 16"/u)
  assert.equal((html.match(/<polyline/g) ?? []).length, 2)
  assert.match(html, /stroke-width="4"/u)
  assert.match(html, /mix-blend-mode:multiply/u)
  assert.doesNotMatch(html, /<script>/u)
})
