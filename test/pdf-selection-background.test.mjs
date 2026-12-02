import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'

const compiled = ts.transpileModule(readFileSync(new URL('../src/client/viewer/pdfSelectionBackground.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText
const module = { exports: {} }
new Function('exports', 'module', compiled)(module.exports, module)
const { alignSelectionBoxes } = module.exports
const box = (left, top, width, height) => ({ left, top, width, height })

test('正文、数字和标点的字框对齐成连续、等高的背景', () => {
  assert.deepEqual(alignSelectionBoxes([
    box(10, 20, 60, 18), box(70, 23, 24, 14), box(94, 21, 6, 16), box(100, 20, 40, 18),
  ]), [box(10, 20, 130, 18)])
})

test('首尾只选中部分文字时保留精确的横向范围', () => {
  assert.deepEqual(alignSelectionBoxes([
    box(37, 20, 33, 18), box(70, 23, 12, 14),
    box(10, 44, 50, 18), box(60, 46, 9, 15),
  ]), [box(37, 20, 45, 18), box(10, 44, 59, 18)])
})

test('只选中小号数字时，背景仍使用所在行的正文高度', () => {
  assert.deepEqual(alignSelectionBoxes([box(70, 23, 12, 14)], [
    box(10, 20, 60, 18), box(70, 23, 24, 14), box(94, 20, 40, 18),
  ]), [box(70, 20, 12, 18)])
})

test('上标对齐到所属行，不合并相邻行', () => {
  assert.deepEqual(alignSelectionBoxes([
    box(10, 20, 40, 18), box(50, 17, 8, 9),
    box(10, 44, 48, 18),
  ]), [box(10, 17, 48, 21), box(10, 44, 48, 18)])
})

test('双栏和表格间的空白不填充，不借用另一栏的字体高度', () => {
  assert.deepEqual(alignSelectionBoxes([
    box(10, 20, 100, 18), box(300, 22, 80, 14),
  ]), [box(10, 20, 100, 18), box(300, 22, 80, 14)])
})

test('空选区不产生背景，重复的 DOM 字框不叠加颜色', () => {
  assert.deepEqual(alignSelectionBoxes([]), [])
  assert.deepEqual(alignSelectionBoxes([box(10, 20, 60, 18), box(10, 20, 60, 18)]), [box(10, 20, 60, 18)])
})
