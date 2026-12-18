import { staleProof, staleReason } from './linkedEvidence.js'
import { randomUUID } from 'node:crypto'
import { loadWork, saveWork, workList } from './artifacts.js'
import { invalid, string, type Store, type Args } from './store.js'
import {
  assess,
  comparableValue,
  decision,
  describe,
  rowInputs,
  type Issue,
  type MatrixWork,
  type Comparison,
  type MatrixReport,
} from './matrix.js'
import { defaultFields, emptyCell, generalTemplate, canReuse, proofsOf, replaceValue, type Work } from './work.js'

// A matrix revision can stay unchanged while a linked source is edited or withdrawn.
// Reassess only affected live matrices, without loading their comparison history.
export function researchList(store: Store) {
  const { db, library } = store
  db.exec('BEGIN')
  try {
    const entries = workList(store)
    const affected = db
      .prepare(
        `
      SELECT DISTINCT a.id FROM artifact_current a
      JOIN matrix_rule m ON m.library=a.library AND m.artifact_id=a.id AND m.rev=a.rev
      WHERE a.library=:library AND (
        EXISTS (
          SELECT 1 FROM json_each(m.body,'$.decisions') d, json_each(d.value,'$.links') l
          JOIN artifact b ON b.library=a.library AND b.id=json_extract(l.value,'$.card')
            AND b.rev>json_extract(l.value,'$.rev')
        ) OR EXISTS (
          SELECT 1 FROM cell c JOIN finding_evidence f ON f.library=c.library
            AND f.finding_id=c.finding_id AND f.rev=c.finding_rev
          JOIN evidence e ON e.library=f.library AND e.id=f.evidence_id AND e.version>=f.evidence_rev
          WHERE c.library=a.library AND c.artifact_id=a.id AND c.rev=a.rev
            AND (e.version>f.evidence_rev OR json_extract(e.body,'$.archived') OR json_extract(e.body,'$.status')='rejected')
        )
      )`,
      )
      .all({ library })
    const ids = new Set(affected.map((x) => x.id))
    const cards = new Map<string, Work>()
    for (const item of entries) {
      if (ids.has(item.id))
        item.waiting = inspect(store, matrix(store, item.id), cards).filter((r) => r.state === 'wait').length
    }
    return entries
  } finally {
    db.exec('ROLLBACK')
  }
}

export function inspect(store: Store, w: MatrixWork, cards = new Map<string, Work>()) {
  const issues = new Map<string, Issue[]>()
  function card(id: string, rev?: number) {
    const key = JSON.stringify([id, rev])
    if (!cards.has(key)) cards.set(key, loadWork(store, id, rev))
    return cards.get(key)!
  }
  for (const r of w.rows) {
    const values: Issue[] = []
    const d = decision(r)
    r.cells.forEach((c, col) => {
      for (const q of proofsOf(c)) {
        if (staleProof(store, r.paper.key, q)) values.push({ col, reason: staleReason })
      }
      const l = d.links[col]
      if (!l) return
      const latest = card(l.card)
      if (latest.rev === l.rev && !latest.archived) return
      const old = card(l.card, l.rev)
      const previous = old.rows.find((x) => x.id === l.row)!
      const current = latest.rows.find((x) => x.id === l.row && x.paper.key === r.paper.key)
      const next = current?.cells[latest.fields.indexOf(l.field)]
      if (
        latest.archived ||
        !current ||
        !next ||
        current.subject !== previous.subject ||
        old.instruction !== latest.instruction
      ) {
        values.push({ col, reason: '来源卡片已归档或条件变化，请重新映射' })
      } else if (
        JSON.stringify(comparableValue(next)) !==
        JSON.stringify(comparableValue(previous.cells[old.fields.indexOf(l.field)]))
      ) {
        values.push({
          col,
          reason: c.locked ? '卡片有更新 · 当前格已锁定' : '卡片有更新',
          next,
          ref: { ...l, rev: latest.rev },
        })
      }
    })
    if (values.length) issues.set(r.id, values)
  }
  return assess(w, issues)
}

function matrix(store: Store, id: string, rev?: number) {
  const w = loadWork(store, id, rev)
  if (!w.rule) invalid('请先从旧表另存新版矩阵')
  return w as MatrixWork
}

export function syncToCard(store: Store, args: Args, pending = false) {
  const { db } = store
  db.exec('BEGIN IMMEDIATE')
  try {
    const w = matrix(store, string(args.id))
    const card = loadWork(store, string(args.card))
    if (w.rev !== args.rev || card.rev !== args.cardRev) invalid('矩阵或卡片已更新，请重新打开')
    if (w.archived || card.kind !== 'card' || card.archived) invalid('请选择有效的矩阵和卡片')
    const row = w.rows.find((r) => r.id === args.row)
    const target = card.rows.find((r) => r.id === args.cardRow)
    const col = w.fields.indexOf(string(args.field))
    const j = card.fields.indexOf(string(args.cardField))
    if (!row || !target || row.paper.key !== target.paper.key || col < 0 || j < 0)
      invalid('来源卡片与文献或字段不匹配')
    const cell = row.cells[col]
    if (cell.locked || target.cells[j].locked) invalid('请先解锁，再同步')
    if (!canReuse(cell)) invalid('请先核对矩阵中的值与出处')
    const issue = inspect(store, w)
      .find((r) => r.id === row.id)
      ?.issues.find((i) => i.col === col && !i.next)
    if (issue) invalid(issue.reason)
    target.cells[j] = replaceValue(target.cells[j], { ...cell, state: pending ? 'pending' : cell.state, locked: false })
    const saved = saveWork(store, card)
    row.decision = decision(row)
    row.decision.links[col] = { card: saved.id, rev: saved.rev, row: target.id, field: saved.fields[j] }
    const result = saveWork(store, w)
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
function records(store: Store, w: MatrixWork, results: MatrixReport['results']) {
  const byId = new Map(w.rows.map((r, i) => [r.id, { r, status: results[i] }]))
  const data = store.db
    .prepare('SELECT body FROM comparison_record WHERE library=? AND artifact_id=? ORDER BY created DESC')
    .all(store.library, w.id)
  // Adding a card reference alone does not change comparison membership or inputs.
  const scope = (doc: MatrixWork) => JSON.stringify(doc.rows.map(r => {
    const { study, rationale, excluded, checked } = decision(r)
    return [r.id, study, rationale, excluded, checked]
  }))
  const cache = new Map<number, MatrixWork>([[w.rev, w]])
  return data.map((row) => {
    const { snapshot, ...record } = JSON.parse(String(row.body)) as Comparison & { snapshot?: Work }
    if (record.imported) return { ...record, stale: '导入记录 · 只读' }
    const old = cache.get(record.rev) ?? matrix(store, w.id, record.rev)
    cache.set(record.rev, old)
    const inputs = new Map(old.rows.map((r) => [r.id, rowInputs(r)]))
    if (
      w.name !== old.name ||
      JSON.stringify([w.rule, w.fields]) !== JSON.stringify([old.rule, old.fields]) ||
      record.rows.some((id) => {
        const item = byId.get(id)
        return !item || item.status.state !== 'ok' || rowInputs(item.r) !== inputs.get(id)
      })
    )
      record.stale = '待复核'
    else if (
      old.rows.length !== w.rows.length ||
      w.rows.some((r) => !inputs.has(r.id) || inputs.get(r.id) !== rowInputs(r)) ||
      scope(old) !== scope(w)
    )
      record.stale = '范围有变化'
    return record
  })
}
export function comparisonAction(store: Store, args: Args) {
  const { db, library } = store
  const id = string(args.id)
  const write = args.action === 'comparison-save'
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    if (args.action === 'comparison-open') {
      const saved = db
        .prepare('SELECT rev,body FROM comparison_record WHERE library=? AND artifact_id=? AND id=?')
        .get(library, id, string(args.record))
      if (!saved) invalid('未找到比较记录')
      const { snapshot, ...record } = JSON.parse(String(saved.body))
      return { work: snapshot ?? matrix(store, id, Number(saved.rev)), record }
    }
    const w = matrix(store, id)
    if (w.rev !== args.rev) invalid('矩阵版本已变化，请重新打开')
    const results = inspect(store, w)
    if (args.action === 'matrix-preview')
      return { rev: w.rev, results, records: records(store, w, results) } satisfies MatrixReport
    if (!Array.isArray(args.rows) || !args.rows.length || args.rows.length > w.rows.length)
      invalid('请先选取已核实的可比结果')
    const rows: string[] = args.rows.map((x) => string(x))
    const selected = new Set(rows)
    if (
      selected.size !== rows.length ||
      results.filter((r) => selected.has(r.id) && r.state === 'ok').length !== rows.length
    )
      invalid('选择含重复、失效或未核实的结果，请刷新后重新选择')
    const skipped = results.flatMap((v, i) =>
      selected.has(v.id)
        ? []
        : [
            w.rows[i].paper.title +
              ' · ' +
              w.rows[i].subject +
              '：' +
              (v.state === 'ok' ? '本次未选' : v.reason),
          ],
    )
    const record: Comparison = {
      id: randomUUID(),
      rev: w.rev,
      created: Date.now(),
      rows,
      skipped,
      summary: describe(w, results, rows),
      note: string(args.note ?? '', 8000),
    }
    if (write) {
      db.prepare('INSERT INTO comparison_record VALUES(?,?,?,?,?,?)').run(
        library,
        id,
        w.rev,
        record.id,
        record.created,
        JSON.stringify(record),
      )
      for (const r of w.rows)
        if (selected.has(r.id))
          for (const q of r.cells.flatMap(proofsOf)) {
            if (q?.evidenceId)
              store.pin(q.evidenceId, {
                version: q.evidenceRev!,
                kind: 'comparison',
                key: record.id,
                label: w.name,
              })
          }
    }
    return record
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  } finally {
    if (db.isTransaction) db.exec('COMMIT')
  }
}

// Only explicit field bindings count. Historical records use the matrix revision actually compared.
export function findingUses(store: Store, args: Args) {
  const card = loadWork(store, string(args.id))
  if (card.kind !== 'card') invalid('请选择精读卡片')
  return store.db.prepare(`
    WITH targets AS (
      SELECT id,rev,NULL AS record,NULL AS included,NULL AS created
        FROM artifact_current WHERE library=:library AND kind='matrix'
      UNION ALL
      SELECT h.artifact_id,h.rev,h.id,json_extract(h.body,'$.rows'),h.created
        FROM comparison_record h JOIN artifact_current a ON a.library=h.library AND a.id=h.artifact_id
        WHERE h.library=:library AND json_extract(h.body,'$.snapshot') IS NULL
          AND coalesce(json_extract(h.body,'$.imported'),0)=0
    )
    SELECT t.id,t.record,t.created,a.name,r.row_id AS row,r.subject,
      json_extract(a.body,'$.fields['||l.key||']') AS field,
      json_extract(l.value,'$.row') AS sourceRow,json_extract(l.value,'$.field') AS sourceField,
      json_extract(l.value,'$.rev') AS sourceRev
    FROM targets t JOIN matrix_rule m ON m.library=:library AND m.artifact_id=t.id AND m.rev=t.rev
    JOIN artifact a ON a.library=m.library AND a.id=t.id AND a.rev=t.rev
    JOIN json_each(m.body,'$.decisions') d
    JOIN axis_row r ON r.library=m.library AND r.artifact_id=t.id AND r.rev=t.rev AND r.ordinal=d.key
    JOIN json_each(d.value,'$.links') l
    WHERE json_extract(l.value,'$.card')=:card
      AND (t.record IS NULL OR r.row_id IN (SELECT value FROM json_each(t.included)))
    ORDER BY t.created DESC,a.name,r.ordinal,l.key
  `).all({ library: store.library, card: card.id })
}

export function cardFromMatrix(store: Store, args: Args) {
  const { db } = store
  db.exec('BEGIN IMMEDIATE')
  try {
    const w = matrix(store, string(args.id))
    if (w.archived || w.rev !== args.rev) invalid('矩阵已更新，请重新打开')
    const picks = args.picks
    if (!Array.isArray(picks) || !picks.length) invalid('请选择要复用的已确认发现')
    const selected = new Set<number>()
    const rows = new Map<string, Set<number>>()
    const paper = string(args.paper)
    for (const pick of picks) {
      const row = w.rows.find(r => r.id === pick?.row)
      const j = w.fields.indexOf(pick?.field)
      if (!row || row.paper.key !== paper || j < 0) invalid('所选发现不属于本文')
      const c = row.cells[j]
      if (c.locked || row.decision?.links[j] || c.state !== 'confirmed' || !canReuse(c) ||
          proofsOf(c).some(q => staleProof(store, paper, q))) invalid('仅能复用已确认、未锁定且出处有效的未关联发现')
      const columns = rows.get(row.id) ?? new Set<number>()
      columns.add(j)
      rows.set(row.id, columns)
      selected.add(j)
    }
    const fields = [...new Set([...w.fields.filter((_, j) => selected.has(j)), ...defaultFields])].slice(0, 30)
    const sources = w.rows.filter(r => rows.has(r.id))
    const card = saveWork(store, {
      id: '', rev: 0, updated: 0, kind: 'card', library: store.library,
      name: sources[0].paper.title, fields, instruction: generalTemplate.instruction,
      rows: sources.map(r => ({
        id: randomUUID(), paper: r.paper, subject: r.subject,
        cells: fields.map(field => {
          const j = w.fields.indexOf(field)
          return rows.get(r.id)!.has(j) ? { ...r.cells[j], history: undefined } : emptyCell()
        }),
      })),
    })
    sources.forEach((r, i) => {
      r.decision = decision(r)
      for (const j of rows.get(r.id)!)
        r.decision.links[j] = { card: card.id, rev: card.rev, row: card.rows[i].id, field: w.fields[j] }
    })
    const saved = saveWork(store, w)
    db.exec('COMMIT')
    return { card, matrix: saved }
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
