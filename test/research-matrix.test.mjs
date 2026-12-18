import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, access } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { openStore } from '../lib/research/store.js'
import { researchAction } from '../lib/research/service.js'
import { emptyCell } from '../lib/research/work.js'
import { proportion, decision } from '../lib/research/matrix.js'
import { runInLibrary } from '../lib/zotero/config.js'

const call = (action, args = {}) => researchAction({ library: '', action, ...args })
const save = (work) => call('save', { work })
const open = async (id) => (await call('open', { id })).work
const preview = (w) => call('matrix-preview', { id: w.id, rev: w.rev })
const record = (w, rows) => call('comparison-save', { id: w.id, rev: w.rev, rows, note: '人工判断' })
const history = (w, r) => call('comparison-open', { id: w.id, record: r.id })
async function isolate(t) {
  const dir = await mkdtemp(join(tmpdir(), 'research-matrix-'))
  const key = 'DSH_ZOTERO_RESEARCH_HOME',
    old = process.env[key]
  process.env[key] = dir
  t.after(async () => {
    if (old) process.env[key] = old
    else delete process.env[key]
    await rm(dir, { recursive: true, force: true })
  })
}
const paper = (key, creators) => ({ key, title: creators + '的研究', creators, year: '2026' })
const cell = (value, key = 'ABCDEFGH') => ({
  value,
  state: 'confirmed',
  proof: {
    kind: 'abstract',
    key,
    label: '摘要',
    revision: 'v1',
    quote: '本次结果为 ' + value,
    start: 0,
    end: 6 + value.length,
  },
})
function row(id, p, a, b) {
  const r = { id, paper: p, subject: '基线', cells: [cell(a, p.key), cell(b, p.key)] }
  return { ...r, decision: decision(r) }
}
function sample() {
  const a = row('甲', paper('ABCDEFGH', '林晨'), '92/100', '79/100')
  const b = row('丁', paper('BCDEFGHJ', '周宁'), '88/100', '90/100')
  const c = row('乙', paper('CDEFGHJK', '陈立'), '94/100', '86/100')
  c.paper.coverage = '摘要'
  c.cells[1] = emptyCell()
  return {
    kind: 'matrix',
    rev: 0,
    library: '',
    name: '模型换到外部机构后，准确率怎样变化？',
    fields: ['内部准确率', '外部准确率'],
    rule: { mode: 'pair', criteria: '同一分类任务与模型，改变机构', unit: '图像' },
    instruction: '按论文提取',
    rows: [a, b, c],
  }
}
async function check(w) {
  for (const r of w.rows) r.decision.checked = true
  return save(w)
}
test('比例严格校验分母、单位与边界', () => {
  assert.equal(proportion('79%（n=100）'), 0.79)
  assert.equal(proportion('79 / 100'), 0.79)
  for (const v of ['0/0', '90%', '0.7', '1/0', '123/100', '1 mg', '79% (n=0)', '1/2 秒', '-1/5'])
    assert.equal(proportion(v), undefined)
})
test('先核条件再比较，原值、范围、例外、旧版历史及导入均可恢复', async (t) => {
  await isolate(t)
  let w = await save(sample())
  await assert.rejects(record(w, ['甲']), /未核实/)
  w = await check(w)
  const a = await preview(w)
  assert.deepEqual(
    a.results.map((r) => r.delta),
    [-13, 2, undefined],
  )
  assert.match(a.results[2].reason, /摘要/)
  await assert.rejects(record(w, ['甲', '甲']), /重复/)
  await assert.rejects(record(w, ['甲', '乙']), /未核实/)
  const first = await record(w, ['甲', '丁'])
  assert.match(first.summary, /方向不同/)
  assert.match(first.skipped[0], /仅摘要/)
  assert.match((await record(w, ['丁'])).summary, /不能外推/)
  const old = structuredClone(w)
  w.rows[0].cells[1] = cell('81/100')
  w = await save(w)
  assert.equal((await preview(w)).results[0].delta, undefined)
  w = await check(w)
  await assert.rejects(save(old), /另一窗口/)
  await assert.rejects(record(old, ['甲']), /版本/)
  const later = await preview(w)
  assert.equal(later.results[0].delta, -11)
  assert.equal(later.records.find((v) => v.id === first.id).stale, '待复核')
  const original = await history(w, first)
  assert.equal(original.work.rows[0].cells[1].value, '79/100')
  const copy = await call('matrix-import', { work: w, history: [original] })
  assert.notEqual(copy.id, w.id)
  assert.equal(copy.rows[0].cells[1].state, 'pending')
  const restored = (await preview(copy)).records[0]
  assert.equal(restored.imported, true)
  assert.equal((await history(copy, restored)).work.rows[0].cells[1].value, '79/100')
  assert.equal((await open(w.id)).rows[0].cells[1].value, '81/100')
  await runInLibrary(
    'group:99',
    async () =>
      await assert.rejects(
        call('comparison-open', { library: 'group:99', id: w.id, record: first.id }),
        /未找到/,
      ),
  )
})
test('多报告冲突、排除恢复、分条件计数和主题对照', async (t) => {
  await isolate(t)
  const draft = sample()
  draft.rows[1].decision.study = draft.rows[0].paper.key
  draft.rows[1].decision.rationale = '同一研究的两份报告'
  let w = await check(await save(draft))
  assert.match((await preview(w)).results[0].reason, /多份/)
  w.rows[1].decision.excluded = '采用主报告'
  w = await save(w)
  assert.deepEqual(
    (await preview(w)).results.map((r) => r.state),
    ['ok', 'out', 'wait'],
  )
  w.rows[1].decision.excluded = ''
  w.rows[1].subject = '另一亚组'
  w = await check(await save(w))
  assert.equal((await call('list'))[0].studies, 2)
  const log = (await call('matrix-log', { id: w.id })).flatMap((r) => r.changes).join(' ')
  assert.match(log, /采用主报告/)
  assert.match(log, /恢复纳入检查/)
  assert.match((await record(w, ['甲', '丁'])).summary, /不能外推/)
  w.rule.mode = 'theme'
  w = await check(await save(w))
  assert.ok((await preview(w)).results.every((r) => r.delta === undefined))
})
test('映射按卡片原行和字段复核，更新不穿透锁定，证据撤回使旧记录待核', async (t) => {
  await isolate(t)
  const w = sample()
  const db = await openStore()
  const quote = '内部测试 92/100，外部测试 79/100'
  const proof = {
    kind: 'fulltext',
    key: 'DEFGHJKL',
    attachment: 'DEFGHJKL',
    revision: '1',
    quote,
    start: 0,
    end: quote.length,
    label: '表 2',
  }
  const e = db.write(
    {},
    {
      kind: 'selection',
      sourceKey: proof.key,
      paperKey: w.rows[0].paper.key,
      attachmentKey: proof.key,
      library: '',
      quote,
      revision: '1',
      start: 0,
      end: quote.length,
    },
  )
  db.close()
  for (const c of w.rows[0].cells) c.proof = { ...proof, evidenceId: e.id, evidenceRev: 1 }
  let card = await save({ ...w, kind: 'card', rule: undefined, rows: w.rows.slice(0, 1) })
  w.rows[0].decision.links[1] = { card: card.id, rev: card.rev, row: '甲', field: w.fields[1] }
  w.rows[0].cells[1].locked = true
  let matrix = await check(await save(w))
  const first = await record(matrix, ['甲'])
  const edited = structuredClone(matrix)
  edited.rows[0].cells[1] = cell('81/100')
  await assert.rejects(save(edited), /解锁/)
  card.rows[0].cells[1].state = 'pending'
  card = await save(card)
  const waiting = async () => (await call('list')).find((x) => x.id === matrix.id).waiting
  assert.equal(await waiting(), 2)
  const issue = (await preview(matrix)).results[0].issues[0]
  assert.match(issue.reason, /锁定/)
  assert.equal(issue.next.state, 'pending')
  assert.equal((await open(matrix.id)).rows[0].cells[1].state, 'confirmed')
  await assert.rejects(record(matrix, ['甲']), /未核实/)
  card.rows[0].cells[1].state = 'confirmed'
  await save(card)
  assert.equal(await waiting(), 1)
  const store = await openStore()
  const usages = store.usages(e.id)
  assert.equal(usages.find((u) => u.kind === 'comparison').matrixId, matrix.id)
  for (const kind of ['card', 'matrix']) {
    assert.deepEqual(
      usages.filter((u) => u.kind === kind).map((u) => [u.row, u.field]),
      [
        ['甲', '内部准确率'],
        ['甲', '外部准确率'],
      ],
    )
  }
  store.write({ id: e.id, expectedVersion: 1, status: 'rejected' })
  store.close()
  assert.equal(await waiting(), 2)
  const review = await preview(matrix)
  assert.match(review.results[0].reason, /证据/)
  assert.equal(review.records[0].stale, '待复核')
  const stale = await open(card.id)
  assert.equal(stale.rows[0].cells[0].state, 'pending')
  assert.match(stale.rows[0].cells[1].reason, /长期证据/)
  assert.equal((await call('list')).find(x => x.id === card.id).confirmed, 0)
  assert.equal((await save(stale)).rows[0].cells[1].state, 'pending')
  assert.equal((await history(matrix, first)).work.rows[0].cells[1].state, 'confirmed')
  assert.equal((await history(matrix, first)).work.rows[0].cells[1].proof.evidenceRev, 1)
  matrix.rows[1].decision.links[1] = w.rows[0].decision.links[1]
  await assert.rejects(save(matrix), /不匹配/)
})
test('反向同步按版本同时保存卡片和矩阵，重复映射及并发冲突不留下部分修改', async (t) => {
  await isolate(t)
  const w = sample()
  w.rows = w.rows.slice(0, 1)
  const card = await save({ ...w, kind: 'card', rule: undefined })
  const row = w.rows[0]
  row.decision.links[0] = { card: card.id, rev: card.rev, row: row.id, field: w.fields[0] }
  row.cells[1] = cell('76/100')
  const matrix = await save(w)
  const args = {
    id: matrix.id,
    rev: matrix.rev,
    row: row.id,
    field: w.fields[1],
    card: card.id,
    cardRev: card.rev,
    cardRow: row.id,
    cardField: w.fields[1],
  }
  const before = [await open(card.id), await open(matrix.id)]
  await assert.rejects(call('matrix-sync', { ...args, cardField: w.fields[0] }), /重复填入/)
  assert.deepEqual([await open(card.id), await open(matrix.id)], before)
  const updated = await call('matrix-sync', args)
  const current = await open(card.id)
  assert.equal(updated.rows[0].decision.links[1].rev, current.rev)
  assert.equal(current.rows[0].cells[1].value, '76/100')
  assert.equal(current.rows[0].cells[1].history[0].value, '79/100')
  await assert.rejects(call('matrix-sync', args), /已更新/)
  assert.deepEqual(await open(card.id), current)
})
test('v2 备份、迁移中断回滚、原表另存与原记录保留', async (t) => {
  await isolate(t)
  const old = await save({ ...sample(), rule: undefined })
  const before = await open(old.id)
  const store = await openStore()
  const dir = dirname(store.db.location())
  store.db.exec('DROP TABLE comparison_record; DROP TABLE matrix_rule; PRAGMA user_version=2')
  store.close()
  await assert.rejects(openStore(), /already exists/)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(dir, 'research.sqlite'))
  assert.equal(db.prepare('pragma user_version').get().user_version, 2)
  assert.equal(db.prepare("select name from sqlite_master where name='matrix_rule'").get(), undefined)
  db.exec('DROP INDEX proof_lookup')
  db.close()
  const reopened = await open(old.id)
  await access(join(dir, 'research-v2.backup.sqlite'))
  assert.deepEqual(reopened, before)
  await assert.rejects(save({ ...reopened, rule: sample().rule }), /另存/)
  const next = await save({ ...reopened, rev: 0, rule: sample().rule })
  assert.notEqual(next.id, old.id)
  assert.equal((await open(old.id)).rev, 1)
  const checked = await openStore()
  assert.equal(checked.db.prepare('pragma integrity_check').get().integrity_check, 'ok')
  assert.deepEqual(checked.db.prepare('pragma foreign_key_check').all(), [])
  checked.close()
})

test('多来源按文献去重，混合卡片与摘录保留出处，待复核且不改卡片', async () => {
  const { materialPapers, attachEvidence, usableEvidence } = await import('../lib/research/materials.js')
  const p = paper('ABCDEFGH', '张')
  const e = { paperKey: p.key, id: 'e', versionNumber: 1, quote: '第一条', title: '摘要' }
  const f = { ...e, id: 'f', quote: '第二条' }
  const other = { ...e, id: 'g', paperKey: 'BCDEFGHJ' }
  assert.deepEqual(
    materialPapers([p, p], [e, f, other]).map((x) => x.key),
    [p.key, other.paperKey],
  )
  assert.equal(materialPapers([p], [e])[0].creators, p.creators)
  for (const bad of [
    { archived: true },
    { status: 'rejected' },
    { quote: '' },
    { paperKey: '' },
    { quote: '长'.repeat(4001) },
  ])
    assert.equal(usableEvidence({ ...e, ...bad }), false)
  const original = cell('90/100')
  const result = attachEvidence(original, [e, f, e])
  assert.equal(result.state, 'pending')
  assert.equal(result.value, original.value)
  assert.equal(result.proof, original.proof)
  assert.equal(original.additionalProofs, undefined)
  assert.deepEqual(
    result.additionalProofs.map((q) => q.evidenceId),
    ['e', 'f'],
  )
  assert.equal(attachEvidence(emptyCell(), [e, f]).value, '第一条\n第二条')
})

test('同一格多条证据均校验、锁定、反查并进入历史，撤回任一条后阻止比较与过期建表', async (t) => {
  await isolate(t)
  const { attachEvidence } = await import('../lib/research/materials.js')
  const store = await openStore()
  const w = sample()
  const r = w.rows[0]
  const evidence = ['分子 92', '总数 100'].map((quote, i) =>
    store.write(
      {},
      {
        kind: 'abstract',
        sourceKey: r.paper.key,
        paperKey: r.paper.key,
        library: '',
        title: r.paper.title,
        quote,
        revision: '1',
        start: i * 10,
        end: i * 10 + quote.length,
      },
    ),
  )
  store.close()
  const c = attachEvidence(emptyCell(), evidence)
  r.cells[0] = { ...c, state: 'confirmed', value: '92/100', locked: true }
  const create = (work) => call('matrix-create-with-evidence', { work, evidence })
  const wrong = structuredClone(w)
  wrong.rows[0].cells[0].additionalProofs[0].quote = '伪造 100'
  await assert.rejects(create(wrong), /不匹配/)
  assert.equal((await call('list')).length, 0)
  const current = await check(await create(w))
  const snapshot = await record(current, ['甲'])
  const loaded = await open(current.id)
  assert.equal(loaded.rows[0].cells[0].additionalProofs[0].quote, '总数 100')
  loaded.rows[0].cells[0].additionalProofs[0].label = '更改'
  await assert.rejects(save(loaded), /解锁/)
  const db = await openStore()
  for (const e of evidence) {
    const links = db.usages(e.id)
    assert.equal(links.find((u) => u.kind === 'matrix').field, w.fields[0])
    assert.equal(links.find((u) => u.kind === 'comparison').matrixId, current.id)
  }
  db.write({ id: evidence[1].id, expectedVersion: 1, status: 'rejected' })
  db.close()
  await assert.rejects(create(w), /更新或撤回/)
  assert.equal((await call('list')).length, 1)
  assert.equal((await preview(current)).results[0].state, 'wait')
  await assert.rejects(record(current, ['甲']), /未核实/)
  const old = await history(current, snapshot)
  assert.equal(old.work.rows[0].cells[0].additionalProofs[0].evidenceRev, 1)
  assert.equal(old.work.rows[0].cells[0].additionalProofs[0].evidenceId, evidence[1].id)
})

test('从同篇矩阵发现补建一张卡片，按实验和字段反查，比较记录只认当时纳入的映射', async t => {
  await isolate(t)
  const w = sample()
  const second = row('甲2', w.rows[0].paper, '83/100', '80/100')
  second.subject = '随访'
  w.rows.push(second)
  const m = await check(await save(w))
  const before = await record(m, ['甲'])
  const args = { id: m.id, rev: m.rev, paper: w.rows[0].paper.key, picks: [
    {row: '甲', field: w.fields[1]}, {row: '甲2', field: w.fields[0]},
  ] }
  const create = (patch = {}) => call('card-from-matrix', { ...args, ...patch })
  await assert.rejects(create({ paper: w.rows[1].paper.key }), /不属于/)
  await assert.rejects(create({ rev: 0 }), /更新/)
  const { card, matrix } = await create()
  assert.equal(card.rows.length, 2)
  assert.equal(card.rows[0].cells[0].state, 'missing')
  assert.equal(card.rows[0].cells[1].value, '79/100')
  assert.deepEqual(card.rows[0].cells[1].proof, m.rows[0].cells[1].proof)
  assert.equal(card.rows[1].subject, '随访')
  assert.equal(card.rows[1].cells[0].value, '83/100')
  assert.equal(card.rows[1].decision, undefined)
  assert.equal(matrix.rows[0].decision.links[0], null)
  assert.equal(matrix.rows[0].decision.links[1].row, card.rows[0].id)
  assert.equal((await preview(matrix)).results[0].delta, -13)
  assert.equal((await history(matrix, before)).work.rows[0].decision.links[1], null)
  assert.equal((await preview(matrix)).records.find(v => v.id === before.id).stale, undefined)
  const after = await record(matrix, ['甲'])
  const uses = () => call('finding-uses', { id: card.id })
  const links = await uses()
  assert.equal(links.length, 3)
  assert.deepEqual(links.filter(x => x.record).map(x => x.record), [after.id])
  assert.equal(links.find(x => x.record).sourceRow, card.rows[0].id)
  assert.equal(links.find(x => x.record).sourceField, w.fields[1])
  await assert.rejects(create({ rev: matrix.rev, picks: [{row: '甲', field: w.fields[0]}] }), /已有精读卡片/)
  assert.equal((await open(matrix.id)).rev, matrix.rev)
  matrix.rows[0].decision.links[1] = null
  await save(matrix)
  assert.deepEqual((await uses()).filter(x => x.row === '甲').map(x => x.record), [after.id])
})

test('补建拒绝锁定、待核和失效来源，采用新版后原记录仍引用旧摘录', async t => {
  await isolate(t)
  const {entryProof} = await import('../lib/research/materials.js')
  const store = await openStore()
  t.after(() => store.close())
  const w = sample()
  const r = w.rows[0]
  const snapshot = {library: '', kind: 'abstract', sourceKey: r.paper.key, paperKey: r.paper.key,
    title: r.paper.title, quote: '79/100', start: 0, end: 6, revision: '1'}
  const old = store.write({}, snapshot)
  r.cells[1].proof = entryProof(old)
  r.cells[0].locked = true
  const m = await check(await save(w))
  const first = await record(m, ['甲'])
  const create = (work, j) => call('card-from-matrix', {id: work.id, rev: work.rev, paper: r.paper.key,
    picks: [{row: r.id, field: w.fields[j]}]})
  await assert.rejects(create(m, 0), /锁定/)
  const latest = store.write({id: old.id, expectedVersion: 1}, {...snapshot, revision: '2', quote: '81/100'})
  await assert.rejects(create(m, 1), /出处有效/)
  assert.equal((await call('list')).length, 1)
  const cell = m.rows[0].cells[1]
  m.rows[0].cells[1] = {...cell, proof: entryProof(latest), history: [cell], state: 'pending'}
  const pending = await save(m)
  await assert.rejects(create(pending, 1), /已确认/)
  pending.rows[0].cells[1].value = '81/100'
  pending.rows[0].cells[1].state = 'confirmed'
  const current = await check(await save(pending))
  const { card, matrix } = await create(current, 1)
  assert.equal(card.rows[0].cells[0].proof.evidenceRev, 2)
  assert.equal((await preview(matrix)).results[0].delta, -11)
  const original = (await history(matrix, first)).work.rows[0].cells[1]
  assert.equal(original.proof.evidenceRev, 1)
  assert.equal(original.proof.quote, '79/100')
  assert.equal(matrix.rows[0].cells[1].history[0].proof.evidenceRev, 1)
})
