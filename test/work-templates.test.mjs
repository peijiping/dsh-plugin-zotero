import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as work from '../lib/research/work.js'

const source = readFileSync(new URL('../src/client/research/workTemplates.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText

function setup() {
  const storage = new Map()
  const exports = {}
  vm.runInNewContext(compiled, {
    exports,
    require: name => {
      assert.equal(name, '../../research/work')
      return work
    },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
  })
  return { storage, ...exports }
}

test('旧模板按文库读取，保存新版保留旧数据，删除最后一项后不重复导入', () => {
  const { storage, loadTemplates, saveTemplates } = setup()
  const legacy = JSON.stringify({ columns: '样本量\n研究结论', instruction: '保留分母' })
  storage.set('dsh-zotero-template-', legacy)
  const initial = loadTemplates('')
  assert.equal(initial[0].instruction, '保留分母')
  assert.equal(initial[0].columns, '样本量\n研究结论')
  assert.equal(loadTemplates('group:123').length, 0)
  const next = [...initial, { ...initial[0], name: '新模板' }]
  saveTemplates('', initial, next)
  assert.equal(loadTemplates('')[1].name, '新模板')
  assert.throws(() => saveTemplates('', initial, []), /其他窗口/)
  saveTemplates('', next, [])
  assert.equal(loadTemplates('').length, 0)
  assert.equal(storage.get('dsh-zotero-template-'), legacy)
})

test('模板校验会拦截重名、重复字段、超长指令和受损的旧数据', () => {
  const { storage, loadTemplates, saveTemplates, nameError, templateError, builtins, generalTemplate } = setup()
  for (const t of builtins) {
    assert.match(nameError(t.name, []), /同名/)
    if (t.columns) assert.equal(templateError(t), '')
  }
  assert.match(nameError('  ', []), /名称/)
  assert.match(nameError('常用', [{ name: '常用' }]), /同名/)
  assert.match(templateError({ ...generalTemplate, columns: '样本量\n 样本量 ' }), /不重复/)
  assert.match(templateError({ ...generalTemplate, instruction: '字'.repeat(4001) }), /4000/)
  storage.set('dsh-zotero-template-', '{}')
  assert.throws(() => loadTemplates(''), /无效/)
  assert.throws(() => saveTemplates('', [], [generalTemplate]), /无效/)
  assert.equal(storage.size, 1)
})
