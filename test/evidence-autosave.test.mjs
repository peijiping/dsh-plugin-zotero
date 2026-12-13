import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEvidenceAutosave } from '../src/client/research/evidenceAutosave.ts'

const draft = { tags: [], purpose: '', judgment: '', status: 'pending' }
const initial = { ...draft, versionNumber: 7 }

test('未改动或输入后撤回不新增历史，连续修改只提交最新值', async () => {
  const writes = []
  const saver = createEvidenceAutosave(initial, async (data, version) => {
    writes.push(data)
    return { ...data, versionNumber: version + 1 }
  })
  await saver.flush()
  saver.update({...draft, purpose:'临时'})
  saver.update(draft)
  await saver.flush()
  saver.update({...draft, purpose:'用于'})
  const next = {...draft, purpose:'用于综述', judgment:'保留'}
  saver.update(next)
  await saver.flush()
  await saver.flush()
  assert.deepEqual(writes, [next])
})

test('保存中增删标签并修改状态，返回时等待最后一版', async () => {
  const writes = []
  let release
  const pause = new Promise(resolve => { release = resolve })
  const saver = createEvidenceAutosave(initial, async (data, version) => {
    writes.push([data, version])
    await pause
    return { ...data, versionNumber: version + 1 }
  })
  const first = {...draft, tags:['口臭']}
  saver.update(first)
  const saving = saver.flush()
  saver.update({...first, tags:['口臭','诊断']})
  const last = {...draft, tags:['诊断'], status:'confirmed'}
  saver.update(last)
  const leaving = saver.flush()
  assert.equal(writes.length, 1)
  release()
  await leaving
  assert.equal(saver.version, 9)
  await saving
  assert.deepEqual(writes, [[first,7],[last,8]])
})

test('保存失败后保留草稿和版本号，允许重试', async () => {
  let failed = false
  const next = {...draft, judgment:'核对'}
  const saver = createEvidenceAutosave(initial, async (data, version) => {
    assert.equal(version, 7)
    assert.deepEqual(data, next)
    if (!failed) { failed = true; throw new Error('离线') }
    return {...data, versionNumber: 8}
  })
  saver.update(next)
  await assert.rejects(saver.flush(), /离线/)
  await saver.flush()
  assert.equal(saver.version, 8)
})
