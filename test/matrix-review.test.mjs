import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'

const source = readFileSync(new URL('../src/client/research/matrixReview.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
})
const { rowAction, reviewQueue } = await import('data:text/javascript,' + encodeURIComponent(outputText))
const pending = { state: 'pending', proof: { quote: '原文' } }
const confirmed = { ...pending, state: 'confirmed' }
const missing = { state: 'missing', reason: '所选材料为空，请检查全文索引或改选摘要' }
const wait = { state: 'wait', issues: [] }

test('矩阵行操作区分复核、空材料、卡片更新和纳入决策', () => {
  const row = { cells: [confirmed, pending, missing] }
  assert.deepEqual(rowAction(row, wait), { label: '复核 1/3', drawer: 'cell', col: 1 })
  assert.equal(rowAction({ cells: [missing] }, wait).label, '检查材料')
  assert.equal(rowAction({ cells: [{ ...missing, reason: '条件不匹配' }] }, wait).label, '补充材料')
  assert.equal(rowAction(row, { ...wait, issues: [{ col: 2 }] }).col, 2)
  assert.equal(rowAction(row, { state: 'out' }).label, '恢复纳入')
  assert.equal(rowAction(row, { state: 'ok' }).label, '查看依据')
  assert.equal(rowAction({ cells: [confirmed] }, { ...wait, reason: '待核对比较条件' }).drawer, 'row')
})

test('连续复核按筛选后顺序跨行，跳过缺失、锁定、无出处、个人记录和暂不纳入项', () => {
  const a = { id: 'a', cells: [confirmed, pending, missing] }
  const b = {
    id: 'b',
    cells: [{ ...pending, locked: true }, { state: 'pending' }, { ...pending, state: 'personal' }, pending],
  }
  const out = { id: 'c', decision: { excluded: '暂缓' }, cells: [pending] }
  const rows = [a, out, b]
  const q = reviewQueue(rows, a, 1)
  assert.deepEqual(q.previous, { row: a, col: 0 })
  assert.deepEqual(q.next, { row: b, col: 3 })
  assert.equal(q.done, 1)
  assert.equal(q.total, 7)
  assert.deepEqual(reviewQueue(rows, b, 3).previous, { row: a, col: 1 })
  assert.deepEqual(reviewQueue(rows, b, 3).next, { row: a, col: 1 })
  assert.equal(reviewQueue([b], b, 3).next, undefined)
  assert.equal(reviewQueue([out], out, 0).next, undefined)
})
