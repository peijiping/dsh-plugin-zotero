import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('综述证据持久化：兼容旧索引、群组来源、不可变记录与非法文库拒绝', async () => {
  const home = await mkdtemp(join(tmpdir(), 'zotero-review-store-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { saveReviewEvidence, getReviewEvidence } = await import('../lib/zotero/review-evidence.js')
    const run = 'a'.repeat(24)
    const record = { id: 'Z1.1', key: 'ABCDEFGH', attachmentKey: 'BCDEFGHJ', revision: 'a'.repeat(64), start: 0, end: 4, excerpt: 'test' }
    await saveReviewEvidence(run, [record])
    await saveReviewEvidence(run, [record])
    assert.deepEqual(await getReviewEvidence(run, record.id), record)
    const groupRun = 'b'.repeat(24)
    const group = { ...record, library: 'group:7' }
    await saveReviewEvidence(groupRun, [group])
    assert.deepEqual(await getReviewEvidence(groupRun, record.id), group)
    await assert.rejects(saveReviewEvidence(run, [group]))
    await assert.rejects(saveReviewEvidence('c'.repeat(24), [{ ...record, library: 'https://invalid' }]))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})
