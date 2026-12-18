// Run after pnpm build: node --test test/view-state.test.mjs
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('页签持久化兼容旧存档，并保留折叠、几何与阅读进度', async () => {
  const home = await mkdtemp(join(tmpdir(), 'zotero-view-state-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const dir = join(home, 'storages', 'dsh-plugin-zotero')
    const file = join(dir, 'view-state.json')
    await mkdir(dir, { recursive: true })
    const old = {
      version: 2,
      sections: { metadata: false, notes: true },
      boxes: { PAPER001: { info: { pos: { left: 90, top: 60 }, size: { width: 520, height: 600 }, at: 1 } } },
      positions: { PDF00001: { pageIndex: 6, updatedAt: '2026-12-01T00:00:00.000Z' } },
    }
    await writeFile(file, JSON.stringify(old))
    const store = await import('../lib/zotero/view-state.js')
    assert.equal((await store.loadViewState()).infoTab, undefined)
    for (const infoTab of ['notes', 'annotations', 'reading', 'matrices', 'details']) {
      await store.saveViewState({ infoTab })
      const saved = JSON.parse(await readFile(file, 'utf8'))
      assert.equal(saved.infoTab, infoTab)
      assert.deepEqual(saved.sections, old.sections)
      assert.deepEqual(saved.boxes, old.boxes)
      assert.deepEqual(saved.positions, old.positions)
      const fresh = await import(`../lib/zotero/view-state.js?tab=${infoTab}`)
      assert.equal((await fresh.loadViewState()).infoTab, infoTab)
    }
    await store.saveViewState({ sections: { notes: false } })
    await store.savePosition('PDF00001', 8)
    assert.equal((await store.loadViewState()).infoTab, 'details')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})
