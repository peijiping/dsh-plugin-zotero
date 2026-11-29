import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNoteAutosave } from '../src/client/noteAutosave.ts'

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('空编辑器不创建笔记，相同正文不重复写入', async () => {
  const writes = []
  const saver = createNoteAutosave(async html => { writes.push(html) })
  await saver.flush()
  saver.snapshot(null)
  await saver.flush()
  assert.deepEqual(writes, [])
  saver.snapshot('<p>研究方法</p>')
  await saver.flush()
  saver.snapshot('<p>研究方法</p>')
  await saver.flush()
  assert.deepEqual(writes, ['<p>研究方法</p>'])
})

test('首次创建期间继续输入，仅创建一次，并更新同一笔记的最后一份正文', async () => {
  const first = deferred()
  const writes = []
  let key = null
  const saver = createNoteAutosave(async html => {
    if (key === null) {
      writes.push(['create', html])
      await first.promise
      key = 'NOTE0001'
    } else {
      writes.push(['update', key, html])
    }
  })
  saver.snapshot('<p>第一句</p>')
  const pending = saver.flush()
  saver.snapshot('<p>输入中的正文</p>')
  saver.snapshot('<p>最后一份正文</p>')
  assert.equal(saver.flush(), pending)
  // 模拟卸载：DOM 已移除，不再调用 snapshot，仍能完成排队的正文。
  first.resolve()
  await pending
  assert.deepEqual(writes, [
    ['create', '<p>第一句</p>'],
    ['update', 'NOTE0001', '<p>最后一份正文</p>'],
  ])
})

test('更新过程中撤回到上一份正文，最终仍保存撤回结果', async () => {
  const flight = deferred()
  const writes = []
  const saver = createNoteAutosave(async html => {
    writes.push(html)
    if (html === 'B') await flight.promise
  })
  saver.snapshot('A')
  await saver.flush()
  saver.snapshot('B')
  const pending = saver.flush()
  saver.snapshot('A')
  flight.resolve()
  await pending
  assert.deepEqual(writes, ['A', 'B', 'A'])
})

test('保存失败保留正文，重试时写入最新内容', async () => {
  const writes = []
  let fail = true
  const saver = createNoteAutosave(async html => {
    writes.push(html)
    if (fail) throw new Error('offline')
  })
  saver.snapshot('原正文')
  await assert.rejects(saver.flush(), /offline/u)
  fail = false
  saver.snapshot('失败后继续输入的正文')
  await saver.flush()
  assert.deepEqual(writes, ['原正文', '失败后继续输入的正文'])
})

test('创建后更新失败，重试不会再次创建', async () => {
  const first = deferred()
  let key = null
  let creates = 0
  let failUpdate = true
  const saver = createNoteAutosave(async () => {
    if (key === null) {
      creates++
      await first.promise
      key = 'NOTE0001'
    } else if (failUpdate) throw new Error('offline')
  })
  saver.snapshot('初稿')
  const pending = saver.flush()
  saver.snapshot('新正文')
  first.resolve()
  await assert.rejects(pending, /offline/u)
  failUpdate = false
  await saver.flush()
  assert.equal(creates, 1)
})
