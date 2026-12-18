import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openStore } from '../lib/research/store.js'

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'zot-upgrade-'))
  const original = process.env.DSH_ZOTERO_RESEARCH_HOME
  process.env.DSH_ZOTERO_RESEARCH_HOME = home
  t.after(async () => {
    if (original === undefined) delete process.env.DSH_ZOTERO_RESEARCH_HOME
    else process.env.DSH_ZOTERO_RESEARCH_HOME = original
    await rm(home, { recursive: true, force: true })
  })
  const s = await openStore()
  const file = s.db.location()
  s.db.exec("DROP INDEX card_template_lookup; PRAGMA user_version=3")
  s.write({}, {library:s.library,kind:'abstract',paperKey:'ABCDEFGH',sourceKey:'ABCDEFGH',quote:'保留此摘录'})
  s.close()
  return { file, backup: join(dirname(file), 'research-v3.backup.sqlite') }
}

test('多线程同时首次升级，只生成一份可恢复的 v3 备份', async t => {
  const {file, backup} = await fixture(t)
  const url = new URL('../lib/research/store.js', import.meta.url)
  const source = `
    import {parentPort} from 'node:worker_threads'
    import {openStore} from '${url.href}'
    parentPort.once('message', async () => {
      const s = await openStore()
      s.close()
      parentPort.postMessage('done')
    })
    parentPort.postMessage('ready')`
  const workers = Array.from({length:4}, () => new Worker(new URL('data:text/javascript,' + encodeURIComponent(source))))
  try {
    await Promise.all(workers.map(w => once(w,'message')))
    const done = Promise.all(workers.map(w => once(w,'message')))
    for (const w of workers) w.postMessage('go')
    await done
  } finally {
    await Promise.all(workers.map(w => w.terminate()))
  }
  assert.deepEqual((await readdir(dirname(file))).filter(n => n.includes('backup')), ['research-v3.backup.sqlite'])
  const saved = new DatabaseSync(backup,{readOnly:true})
  assert.equal(saved.prepare('PRAGMA user_version').get().user_version,3)
  assert.equal(saved.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  saved.close()
  await copyFile(backup,file)
  const restored = await openStore()
  assert.equal(restored.db.prepare('PRAGMA user_version').get().user_version,4)
  assert.equal(restored.list({}).items[0].quote,'保留此摘录')
  restored.close()
})

test('v4 升级失败完整回滚，残缺备份不盖掉可用原库，重试后保留摘录', async t => {
  const {file,backup} = await fixture(t)
  await writeFile(backup,'')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE card_template_lookup(dummy INTEGER)')
  db.close()
  await assert.rejects(openStore(), /card_template_lookup/)
  const raw = new DatabaseSync(file)
  assert.equal(raw.prepare('PRAGMA user_version').get().user_version,3)
  raw.exec('DROP TABLE card_template_lookup')
  raw.close()
  const saved = new DatabaseSync(backup,{readOnly:true})
  assert.equal(saved.prepare('SELECT count(*) AS n FROM evidence').get().n,1)
  saved.close()
  const retry = await openStore()
  assert.equal(retry.list({}).items[0].quote,'保留此摘录')
  assert.deepEqual(retry.db.prepare('PRAGMA foreign_key_check').all(),[])
  retry.close()
})
