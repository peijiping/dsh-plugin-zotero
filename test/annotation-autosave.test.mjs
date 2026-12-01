import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAnnotationCommentAutosave } from '../src/client/annotationCommentAutosave.ts'
import { createAnnotationWriteQueue } from '../src/client/annotationWriteQueue.ts'

test('打开评论不写入；清空评论会写入；远端刷新后可改回旧正文', async () => {
  const writes = []
  const saver = createAnnotationCommentAutosave('原评论', async value => { writes.push(value) })
  await saver.flush()
  assert.deepEqual(writes, [])
  saver.snapshot('')
  await saver.flush()
  saver.sync('远端更新')
  saver.snapshot('')
  await saver.flush()
  assert.deepEqual(writes, ['', ''])
})

test('保存期间继续输入、撤回和关闭，最终正文仍完整写入', async () => {
  let release
  const flight = new Promise(resolve => { release = resolve })
  const writes = []
  const saver = createAnnotationCommentAutosave('原评论', async value => {
    writes.push(value)
    if (writes.length === 1) await flight
  })
  saver.snapshot('第一句')
  const pending = saver.flush()
  saver.snapshot('中间输入')
  saver.snapshot('原评论')
  assert.equal(saver.flush(), pending)
  release()
  await pending
  assert.deepEqual(writes, ['第一句', '原评论'])
})

test('失败后保留草稿，下一次提交写入最新内容', async () => {
  let fail = true
  const writes = []
  const saver = createAnnotationCommentAutosave('', async value => {
    if (fail) throw new Error('offline')
    writes.push(value)
  })
  saver.snapshot('草稿')
  await assert.rejects(saver.flush(), /offline/u)
  fail = false
  saver.snapshot('最新草稿')
  await saver.flush()
  assert.deepEqual(writes, ['最新草稿'])
})

test('评论、换色、删除串行使用写回版本；不同标注和文库互不阻塞', async () => {
  const enqueue = createAnnotationWriteQueue()
  let release
  const flight = new Promise(resolve => { release = resolve })
  const versions = []
  const comment = enqueue('user:A', 3, async version => {
    versions.push(version)
    await flight
    return { version: 8 }
  })
  const color = enqueue('user:A', 3, async version => {
    versions.push(version)
    return { version: 12 }
  })
  const remove = enqueue('user:A', 3, async version => {
    versions.push(version)
    return { version: null }
  })
  assert.deepEqual(await enqueue('group:1:A', 2, async version => ({ version })), { version: 2 })
  release()
  await Promise.all([comment, color, remove])
  assert.deepEqual(versions, [3, 8, 12])
})

test('写失败不猜版本、不自动重试；新详情版本可恢复提交', async () => {
  const enqueue = createAnnotationWriteQueue()
  await assert.rejects(enqueue('A', 4, async () => { throw new Error('stale') }), /stale/u)
  const result = await enqueue('A', 9, async version => ({ version }))
  assert.deepEqual(result, { version: 9 })
})
