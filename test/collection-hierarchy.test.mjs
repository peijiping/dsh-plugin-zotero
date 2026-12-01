import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'

const source = ts.transpileModule(readFileSync(new URL('../src/client/collectionHierarchy.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText
const { collectionHierarchy } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
const collections = [
  { key: 'root', name: '口腔异味', parentKey: false },
  { key: 'child', name: '病因与发病机制', parentKey: 'root' },
  { key: 'other', name: '治疗', parentKey: 'root' },
  { key: 'unrelated', name: '无关分类', parentKey: false },
]

test('按层级显示所属分类，共用祖先只出现一次，无关分类不显示', () => {
  assert.deepEqual(collectionHierarchy(collections, ['child', 'other'], new Map()), [
    { key: 'root', name: '口腔异味', depth: 1, member: false },
    { key: 'child', name: '病因与发病机制', depth: 2, member: true },
    { key: 'other', name: '治疗', depth: 2, member: true },
  ])
  const rows = collectionHierarchy(collections, ['child', 'root'], new Map())
  assert.equal(rows[0].member, true)
  assert.equal(rows.length, 2)
})

test('分类树未加载时使用已有完整路径逐层展示，空分类不增加行', () => {
  const rows = collectionHierarchy([], ['child', 'other'], new Map([
    ['child', '口腔异味 / 病因与发病机制'], ['other', '口腔异味 / 治疗'],
  ]))
  assert.deepEqual(rows.map(({ name, depth, member }) => ({ name, depth, member })), [
    { name: '口腔异味', depth: 1, member: false },
    { name: '病因与发病机制', depth: 2, member: true },
    { name: '治疗', depth: 2, member: true },
  ])
  assert.deepEqual(collectionHierarchy(collections, [], new Map()), [])
})
