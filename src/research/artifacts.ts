import { checkCardConflict, pinTemplate, templateRef } from './cardTemplates.js'
import { reviewCard } from './linkedEvidence.js'
import {
  assess,
  comparableValue,
  decision,
  modes,
  rowInputs,
  type Comparison,
  type MatrixWork,
  type MatrixRule,
  type RowDecision,
  type Binding,
} from './matrix.js'
import { randomUUID } from 'node:crypto'
import { hash, invalid, string, type Store, type Args } from './store.js'
import {
  paperTitle,
  distinctPapers,
  numericWarning,
  proofsOf,
  quotesOf,
  states,
  summaries,
  type Cell,
  type Paper,
  type Proof,
  type Value,
  type Work,
  type WorkInfo,
} from './work.js'

export function itemKey(x: unknown) {
  if (typeof x !== 'string' || !/^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/.test(x)) invalid('文献键无效')
  return x
}
function text(x: unknown, max = 200) {
  const t = string(x, max)
  if (!t) invalid('名称或标识不能为空')
  return t
}
export function fieldsOf(x: unknown) {
  if (!Array.isArray(x) || !x.length || x.length > 30) invalid('请设置 1–30 个字段')
  const names = x.map((k) => text(k, 80))
  if (new Set(names).size !== names.length) invalid('字段名重复')
  return names
}
export function parsePaper(p: Paper): Paper {
  return {
    key: itemKey(p?.key),
    title: paperTitle(text(p.title, 4000)) || p.key,
    year: string(p.year, 100),
    creators: string(p.creators, 4000),
    attachment: p.attachment ? itemKey(p.attachment) : undefined,
    range: p.range ? string(p.range, 8000) : undefined,
    revision: p.revision ? string(p.revision) : undefined,
    coverage: p.coverage ? string(p.coverage, 1000) : undefined,
  }
}
function parseProof(p: Proof): Proof {
  if (
    !p ||
    !['fulltext', 'abstract', 'annotation', 'note', 'visual', 'ocr'].includes(p.kind) ||
    !Number.isSafeInteger(p.start) ||
    !Number.isSafeInteger(p.end) ||
    p.start < 0 ||
    p.end <= p.start
  )
    invalid('出处位置无效')
  if (p.evidenceId && (!Number.isSafeInteger(p.evidenceRev) || !p.evidenceRev || p.evidenceRev < 1))
    invalid('证据版本无效')
  // The exact substring (including boundary whitespace) belongs to the saved offsets.
  text(p.quote, 4000)
  return {
    evidenceId: p.evidenceId ? text(p.evidenceId) : undefined,
    evidenceRev: p.evidenceRev,
    kind: p.kind,
    key: itemKey(p.key),
    attachment: p.attachment ? itemKey(p.attachment) : undefined,
    revision: text(p.revision),
    label: text(p.label, 1000),
    start: p.start,
    end: p.end,
    quote: p.quote,
  }
}
function parseValue(v: Value): Value {
  if (!v || !Object.hasOwn(states, v.state)) invalid('复核状态无效')
  const value = string(v.value, 8000)
  const proof = v.proof && parseProof(v.proof)
  if (v.additionalProofs !== undefined && (!proof || !Array.isArray(v.additionalProofs)))
    invalid('附加出处格式无效')
  const additionalProofs = v.additionalProofs?.length ? v.additionalProofs.map(parseProof) : undefined
  // Only a pending claim is checked against its quote. Manual confirmation and
  // personal records or rejections resolve the warning; returning to pending rechecks it.
  const warning = proof && v.state === 'pending'
    ? numericWarning(value, quotesOf({ value, state: v.state, proof, additionalProofs }))
    : undefined
  if (v.state === 'confirmed' && !proof)
    invalid('确认前请核对原文，无法对应原文的判断请保存为个人记录')
  if (v.state === 'missing' ? !!value : !value) invalid('字段值与状态不一致')
  return {
    value,
    state: v.state,
    proof,
    additionalProofs,
    warning,
    locked: v.locked === true,
    ai: string(v.ai ?? '', 8000),
    model: string(v.model ?? ''),
    reason: string(v.reason ?? '', 1000),
  }
}
function parseCell(c: Cell): Cell {
  const value = parseValue(c)
  if (c.history && (!Array.isArray(c.history) || c.history.length > 30)) invalid('历史格式无效')
  return { ...value, history: c.history?.map(parseValue) }
}
function parseRule(w: Work, fields: string[]): MatrixRule | undefined {
  if (w.rule === undefined) return
  if (w.kind !== 'matrix' || !w.rule || !Object.hasOwn(modes, w.rule.mode)) invalid('比较方式无效')
  if (w.rule.mode === 'pair' && fields.length !== 2) invalid('配对需要两列结果')
  return { mode: w.rule.mode, criteria: text(w.rule.criteria, 2000), unit: text(w.rule.unit, 100) }
}
function parseDecision(d: RowDecision | undefined, n: number): RowDecision | undefined {
  if (!d) return
  if (!Array.isArray(d.links) || d.links.length !== n) invalid('来源映射列数不匹配')
  const links = d.links.map((ref): Binding | null => {
    if (!ref) return null
    if (!Number.isSafeInteger(ref.rev) || ref.rev < 1) invalid('来源版本无效')
    return { card: text(ref.card), rev: ref.rev, row: text(ref.row), field: text(ref.field, 80) }
  })
  if (
    new Set(links.filter(Boolean).map((l) => JSON.stringify([l!.card, l!.row, l!.field]))).size !==
    links.filter(Boolean).length
  )
    invalid('同一发现不能重复填入多个比较列')
  return {
    study: text(d.study),
    rationale: string(d.rationale, 1000),
    excluded: string(d.excluded, 1000),
    checked: d.checked === true,
    links,
  }
}

export function parseWork(w: Work, library: string): Work {
  if (!w || w.library !== library || !['card', 'matrix'].includes(w.kind)) invalid('成果类型或文库不匹配')
  if (!Array.isArray(w.rows) || !w.rows.length || w.rows.length > 1000) invalid('每份成果需要 1–1000 行')
  const fields = fieldsOf(w.fields)
  const rule = parseRule(w, fields)
  const rows = w.rows.map((r) => {
    if (!Array.isArray(r.cells) || r.cells.length !== fields.length) invalid('行列不匹配')
    return {
      decision: rule && parseDecision(r.decision, fields.length),
      id: text(r.id),
      paper: parsePaper(r.paper),
      subject: text(r.subject),
      cells: r.cells.map(parseCell),
    }
  })
  if (new Set(rows.map((r) => r.id)).size !== rows.length) invalid('重复行')
  if (w.kind === 'card' && rows.some((r) => r.paper.key !== rows[0].paper.key))
    invalid('一张卡片只能对应一篇文献')
  return {
    library,
    rule,
    id: w.rev === 0 ? randomUUID() : text(w.id),
    rev: w.rev,
    kind: w.kind,
    template: w.kind === 'card' ? w.template : undefined,
    name: text(w.name, 4000),
    fields,
    rows,
    instruction: string(w.instruction, 4000),
    updated: Date.now(),
    archived: w.archived === true,
  }
}

export function workList(store: Store): WorkInfo[] {
  const { db, library } = store
  const data = db
    .prepare(
      `SELECT a.id,a.rev,a.name,a.kind,a.created,a.body,v.opened_at,a.template_id,a.template_rev,t.name AS template_name,
      (SELECT count(*) FROM comparison_record h WHERE h.library=a.library AND h.artifact_id=a.id) AS records,
      (SELECT max(created) FROM comparison_record h WHERE h.library=a.library AND h.artifact_id=a.id) AS lastRecord
    FROM artifact a
    LEFT JOIN template t ON t.library=a.library AND t.id=a.template_id AND t.rev=a.template_rev
    LEFT JOIN view_pref v ON v.library=a.library AND v.artifact_id=a.id AND v.user_id='local'
    WHERE a.library=? AND a.rev=(SELECT max(rev) FROM artifact b WHERE b.library=a.library AND b.id=a.id)
    ORDER BY coalesce(v.opened_at,0) DESC,a.created DESC`,
    )
    .all(library)
  const entries: WorkInfo[] = data.map((r) => ({
    ...JSON.parse(String(r.body)),
    id: r.id,
    library,
    rev: r.rev,
    kind: r.kind,
    template: templateRef(r),
    name: r.name,
    updated: r.created,
    opened: r.opened_at ?? 0,
    records: r.records,
    lastRecord: r.lastRecord,
  }))
  const affected = new Set(db.prepare(`
    SELECT DISTINCT c.artifact_id FROM artifact_current a
    JOIN cell c ON c.library=a.library AND c.artifact_id=a.id AND c.rev=a.rev
    JOIN finding_evidence f ON f.library=c.library AND f.finding_id=c.finding_id AND f.rev=c.finding_rev
    JOIN evidence e ON e.library=f.library AND e.id=f.evidence_id AND e.version>f.evidence_rev
    WHERE a.library=? AND a.kind='card'`).all(library).map(r => r.artifact_id))
  for (const item of entries) if (affected.has(item.id))
    Object.assign(item, summaries(loadWork(store, item.id)))
  return entries
}

export function loadWork(store: Store, id: string, version?: number): Work {
  const { db, library } = store
  const a = db
    .prepare(
      `SELECT a.*,t.name AS template_name FROM artifact a
       LEFT JOIN template t ON t.library=a.library AND t.id=a.template_id AND t.rev=a.template_rev
       WHERE a.library=? AND a.id=? AND (? IS NULL OR a.rev=?) ORDER BY a.rev DESC LIMIT 1`,
    )
    .get(library, id, version ?? null, version ?? null)
  if (!a) invalid('未找到成果，请检查文库')
  const { fields, instruction, archived } = JSON.parse(String(a.body))
  const mapping =
    a.kind === 'matrix' &&
    db
      .prepare('SELECT body FROM matrix_rule WHERE library=? AND artifact_id=? AND rev=?')
      .get(library, id, a.rev)
  const spec = mapping ? JSON.parse(String(mapping.body)) : undefined
  const rows = db
    .prepare(
      `SELECT row_id,subject,body FROM axis_row WHERE library=? AND artifact_id=? AND rev=? ORDER BY ordinal`,
    )
    .all(library, id, a.rev)
    .map((r, i) => ({
      decision: spec?.decisions[i] ?? undefined,
      id: String(r.row_id),
      subject: String(r.subject),
      paper: JSON.parse(String(r.body)),
      cells: [] as Cell[],
    }))
  const byId = new Map(rows.map((r) => [r.id, r]))
  for (const c of db
    .prepare(
      `SELECT c.row_id,col.ordinal,f.body FROM cell c
    JOIN axis_col col USING(library,artifact_id,rev,col_id)
    JOIN finding f ON f.library=c.library AND f.id=c.finding_id AND f.rev=c.finding_rev
    WHERE c.library=? AND c.artifact_id=? AND c.rev=?`,
    )
    .all(library, id, a.rev)) {
    const cell: Cell = JSON.parse(String(c.body))
    // Older snapshots kept numeric warnings for states that are no longer pending.
    if (cell.state !== 'pending') delete cell.warning
    for (const v of cell.history ?? []) if (v.state !== 'pending') delete v.warning
    byId.get(String(c.row_id))!.cells[Number(c.ordinal)] = cell
  }
  if (a.kind === 'card' && version === undefined) reviewCard(store, rows)
  return {
    id,
    library,
    fields,
    rule: spec?.rule,
    instruction,
    archived,
    rows,
    kind: a.kind as Work['kind'],
    template: templateRef(a),
    name: String(a.name),
    rev: Number(a.rev),
    updated: Number(a.created),
  }
}

// Imports never replace a live matrix. Keep foreign snapshots readable without
// treating an imported assertion as a local human review.
export function importMatrix(store: Store, args: Args) {
  const input = args.work as Work
  if (input?.kind !== 'matrix' || input.library !== store.library) invalid('请选择当前文库的矩阵')
  const w = parseWork({ ...input, rev: 0, archived: false }, store.library)
  w.name = w.name.slice(0, 3980) + ' · 导入副本'
  for (const r of w.rows) {
    if (r.decision) {
      r.decision.checked = false
      r.decision.links = r.decision.links.map((link) => {
        if (!link) return null
        const original = store.db
          .prepare('SELECT 1 FROM artifact WHERE library=? AND id=? AND rev=?')
          .get(store.library, link.card, link.rev)
        return original ? link : null
      })
    }
    for (const c of r.cells)
      for (const v of [c, ...(c.history ?? [])]) {
        if (v.state === 'confirmed') v.state = 'pending'
        for (const q of proofsOf(v)) {
          if (!q.evidenceId) continue
          const local = store.db
            .prepare('SELECT 1 FROM evidence WHERE library=? AND id=? AND version=?')
            .get(store.library, q.evidenceId, q.evidenceRev!)
          if (!local) {
            delete q.evidenceId
            delete q.evidenceRev
          }
        }
      }
  }
  const history = args.history ?? []
  if (!Array.isArray(history) || history.length > 1000 || (!w.rule && history.length))
    invalid('历史记录格式无效')
  const snapshots = history.map((item) => {
    const old = parseWork(item.work, store.library)
    const r = item.record as Comparison
    if (
      !old.rule ||
      old.kind !== 'matrix' ||
      !Number.isSafeInteger(old.rev) ||
      old.rev < 1 ||
      !Number.isSafeInteger(r?.created) ||
      r.created < 0 ||
      r.created > 8640000000000000 ||
      !Array.isArray(r.rows) ||
      !Array.isArray(r.skipped) ||
      !r.rows.length ||
      !r.rows.every((id) => old.rows.some((x) => x.id === id))
    )
      invalid('历史记录与原始行不匹配')
    const record: Comparison = {
      id: randomUUID(),
      rev: old.rev,
      created: r.created,
      imported: true,
      rows: r.rows,
      note: string(r.note, 8000),
      summary: string(r.summary, 16000000),
      skipped: r.skipped.map((x) => string(x, 8000)),
    }
    return { ...record, snapshot: old }
  })
  return saveWork(store, w, snapshots)
}

function matrixChanges(old: Work | undefined, w: Work) {
  if (!old) return ['建立矩阵 · ' + w.rows.length + ' 行']
  const byId = new Map(old.rows.map((r) => [r.id, r]))
  const lines: string[] = []
  if (old.name !== w.name) lines.push('问题更新：' + w.name)
  if (!!old.archived !== !!w.archived) lines.push(w.archived ? '归档' : '恢复')
  for (const row of w.rows) {
    const prior = byId.get(row.id)
    const title = (row.paper.creators || row.paper.title).slice(0, 60) + ' · ' + row.subject + ' · '
    if (!prior) {
      lines.push(title + '新增')
      continue
    }
    const a = decision(prior),
      b = decision(row)
    if (a.study !== b.study || prior.subject !== row.subject)
      lines.push(title + '研究或条件已更改 · ' + b.study)
    if (a.excluded !== b.excluded)
      lines.push(title + (b.excluded ? '暂不纳入：' + b.excluded : '恢复纳入检查'))
    if (a.rationale !== b.rationale) lines.push(title + '判断依据：' + b.rationale)
    if (a.checked !== b.checked) lines.push(title + (b.checked ? '确认比较条件' : '重新复核'))
    row.cells.forEach((c, j) => {
      const before = prior.cells[j]
      if (
        !before ||
        JSON.stringify(comparableValue(c)) !== JSON.stringify(comparableValue(before)) ||
        JSON.stringify(a.links[j]) !== JSON.stringify(b.links[j])
      )
        lines.push(title + w.fields[j] + ' · 更新值、出处或复核状态')
      if (!!before?.locked !== !!c.locked)
        lines.push(title + w.fields[j] + (c.locked ? ' · 锁定' : ' · 解锁'))
    })
  }
  return lines
}

export function saveWork(store: Store, input: Work, snapshots: (Comparison & { snapshot: Work })[] = []) {
  const { db, library } = store
  const w = parseWork(input, library)
  const { id, kind, name, updated, instruction, fields, archived } = w
  const papers = distinctPapers(w)
  // A reverse sync commits both revisions in its caller's transaction.
  const ownTransaction = !db.isTransaction
  if (ownTransaction) db.exec('BEGIN IMMEDIATE')
  try {
    const prev = db
      .prepare('SELECT rev,kind FROM artifact WHERE library=? AND id=? ORDER BY rev DESC LIMIT 1')
      .get(library, id)
    if ((prev?.rev ?? 0) !== w.rev || (prev && prev.kind !== kind))
      invalid('另一窗口已修改此成果，请重新打开后再操作')
    if (kind === 'card') reviewCard(store, w.rows)
    const old = prev && loadWork(store,id)
    if(old) {
      const updatedRows=new Map(w.rows.map(row=>[row.id,row]))
      for(const before of old.rows) {
        const after=updatedRows.get(before.id)
        for(const [j,cell] of before.cells.entries()) {
          if(!cell.locked)continue
          const next=after?.cells[j]
          if(!after||!next||after.paper.key!==before.paper.key||after.subject!==before.subject||
            old.fields[j]!==w.fields[j]||JSON.stringify(comparableValue(cell))!==JSON.stringify(comparableValue(next))||
            JSON.stringify(before.decision?.links[j]??null)!==JSON.stringify(after.decision?.links[j]??null))
            invalid('请先解锁，再修改锁定项')
        }
      }
    }
    let changes: string[] = []
    if (kind === 'matrix') {
      if (old && !!old.rule !== !!w.rule) invalid('旧表请另存新版，保留原始数据')
      if (w.rule) {
        const previous = new Map(old?.rows.map((r) => [r.id, r]))
        const changed =
          old && JSON.stringify([old.name, old.rule, old.fields]) !== JSON.stringify([name, w.rule, fields])
        const refs = new Map<string, Work>()
        for (const r of w.rows) {
          const d = r.decision
          const prior = previous.get(r.id)
          if (!d) continue
          if (!prior || changed || rowInputs(prior) !== rowInputs(r)) d.checked = false
          if (d.study !== r.paper.key && !d.rationale) invalid('请说明研究关联依据')
          for (const link of d.links) {
            if (!link) continue
            const key = JSON.stringify([link.card, link.rev])
            const card = refs.get(key) ?? loadWork(store, link.card, link.rev)
            refs.set(key, card)
            if (
              card.kind !== 'card' ||
              !card.fields.includes(link.field) ||
              !card.rows.some((x) => x.id === link.row && x.paper.key === r.paper.key)
            )
              invalid('来源卡片与文献或字段不匹配')
          }
        }
        changes = matrixChanges(old, w)
      }
    }
    if (kind === 'card' && !archived) checkCardConflict(store, papers[0].key, id)
    const colIds = fields.map(label => {
      const col = hash(JSON.stringify([label, instruction]))
      db.prepare("INSERT OR IGNORE INTO field VALUES(?,?,1,?,'text','','{}')").run(library, col, label)
      return col
    })
    if (kind === 'card') w.template = pinTemplate(store, w, old || undefined, colIds)
    const rev = ++w.rev
    const scope = randomUUID()
    db.prepare('INSERT INTO scope VALUES(?,?,?,?,?)').run(library, scope, '{}', 'end', updated)
    const putPaper = db.prepare('INSERT INTO paper VALUES(?,?,?,?,?)')
    papers.forEach((p, i) => putPaper.run(library, scope, p.key, i, JSON.stringify(p)))
    const status = w.rule ? assess(w as MatrixWork) : undefined
    db.prepare('INSERT INTO artifact VALUES(?,?,?,?,?,?,?,?,?,?)').run(
      library,
      id,
      rev,
      kind,
      name,
      scope,
      w.template?.id ?? null,
      w.template?.rev ?? null,
      JSON.stringify({
        papers,
        fields,
        instruction,
        archived,
        ...summaries(w),
        rule: w.rule,
        studies: status && new Set(status.map((r) => r.study)).size,
        waiting: status?.filter((r) => r.state === 'wait').length,
      }),
      updated,
    )
    if (w.rule)
      db.prepare('INSERT INTO matrix_rule VALUES(?,?,?,?)').run(
        library,
        id,
        rev,
        JSON.stringify({ changes, rule: w.rule, decisions: w.rows.map((r) => r.decision) }),
      )
    const putColumn = db.prepare("INSERT INTO axis_col VALUES(?,?,?,?,?,1,?,'{}')")
    colIds.forEach((col, i) => putColumn.run(library, id, rev, col, col, i))
    const putRow = db.prepare('INSERT INTO axis_row VALUES(?,?,?,?,?,?,?,?)')
    const putFinding = db.prepare(`INSERT OR IGNORE INTO finding VALUES(?,?,1,?,?,?,1,?,NULL,?,?,NULL,?,?,?)`)
    const putCell = db.prepare('INSERT INTO cell VALUES(?,?,?,?,?,0,?,1,?)')
    w.rows.forEach((r, i) => {
      putRow.run(library, id, rev, r.id, r.paper.key, r.subject, i, JSON.stringify(r.paper))
      r.cells.forEach((c, j) => {
        // Content-addressed immutable observations are shared by unchanged snapshots.
        const signature = hash(JSON.stringify([r.paper.key, r.subject, colIds[j], c.proof?.revision]))
        const body = JSON.stringify(c)
        const fid = hash(signature + body)
        putFinding.run(
          library,
          fid,
          r.paper.key,
          r.subject,
          colIds[j],
          signature,
          c.state,
          c.value || null,
          c.state === 'missing' ? c.reason || '未报告' : null,
          body,
          updated,
        )
        for (const q of proofsOf(c)) {
          if (!q.evidenceId || !q.evidenceRev) continue
          const e = store.pin(q.evidenceId, { kind, key: id, label: name, version: q.evidenceRev })
          if (
            e.paperKey !== r.paper.key ||
            e.quote !== q.quote ||
            e.sourceKey !== q.key ||
            e.revision !== q.revision ||
            e.start !== q.start ||
            e.end !== q.end ||
            e.attachmentKey !== q.attachment ||
            (e.kind === 'review' || e.kind === 'selection' ? 'fulltext' : e.kind) !== q.kind
          )
            invalid('所选证据与文献或摘录不匹配')
          db.prepare('INSERT OR IGNORE INTO finding_evidence VALUES(?,?,1,?,?)').run(
            library,
            fid,
            e.id,
            e.versionNumber,
          )
        }
        putCell.run(library, id, rev, r.id, colIds[j], fid, Number(c.locked))
      })
    })
    for (const item of snapshots)
      db.prepare('INSERT INTO comparison_record VALUES(?,?,?,?,?,?)').run(
        library,
        id,
        rev,
        item.id,
        item.created,
        JSON.stringify(item),
      )
    if (ownTransaction) db.exec('COMMIT')
    return w
  } catch (e) {
    if (ownTransaction) db.exec('ROLLBACK')
    throw e
  }
}

export function workView(store: Store, args: Args) {
  const { db, library } = store
  const id = text(args.id)
  if (args.view !== undefined) {
    const body = JSON.stringify(args.view)
    if (body.length > 8000 || !Number.isSafeInteger(args.rev)) invalid('视图参数无效')
    db.prepare(
      `INSERT INTO view_pref VALUES(?,?,?,'local',?,?)
      ON CONFLICT(library,artifact_id,user_id) DO UPDATE SET rev=excluded.rev,opened_at=excluded.opened_at,body=excluded.body
      WHERE view_pref.rev<=excluded.rev`,
    ).run(library, id, Number(args.rev), Date.now(), body)
    return true
  }
  const pref = db
    .prepare("SELECT body FROM view_pref WHERE library=? AND artifact_id=? AND user_id='local'")
    .get(library, id)
  return { work: loadWork(store, id), view: pref ? JSON.parse(String(pref.body)) : {} }
}
