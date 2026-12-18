import { hash, invalid, string, type Store } from './store.js'
import type { CardTemplate, Work } from './work.js'

// Single-card policy for this release. There is deliberately no paper-level UNIQUE constraint.
export function checkCardConflict({db, library}: Store, paper: string, id: string) {
  const existing = db.prepare(`SELECT a.id FROM artifact_current a JOIN axis_row r
    ON r.library=a.library AND r.artifact_id=a.id AND r.rev=a.rev
    WHERE a.library=? AND a.kind='card' AND r.item_key=? AND a.id<>? LIMIT 1`).get(library, paper, id)
  if (existing) invalid('这篇论文已有精读卡片，请打开已有卡片')
}

export function templateRef(row: Record<string, unknown>): CardTemplate | undefined {
  if (row.template_id == null) return
  return { id: String(row.template_id), name: String(row.template_name), rev: Number(row.template_rev) }
}

// Called inside saveWork's write transaction. The client cannot choose a revision number.
export function pinTemplate({db, library}: Store, work: Work, previous: Work | undefined, columns: string[]) {
  const { instruction, fields, updated } = work
  const ref = previous?.template ?? work.template
  if (previous?.template && previous.instruction === instruction &&
      JSON.stringify(previous.fields) === JSON.stringify(fields)) return previous.template

  const id = ref ? string(ref.id, 4096) : 'custom:' + hash(JSON.stringify([fields, instruction]))
  const name = ref ? string(ref.name, 4000) : '自定义模板'
  if (!id || !name) invalid('缺少模板标识或名称')
  const existing = db.prepare(`SELECT t.rev FROM template t
    WHERE t.library=? AND t.id=? AND t.name=? AND t.instruction=?
    AND (SELECT json_group_array(field_id) FROM (
      SELECT field_id FROM template_field f WHERE f.library=t.library AND f.template_id=t.id
        AND f.template_rev=t.rev ORDER BY ordinal
    ))=? ORDER BY t.rev DESC LIMIT 1`).get(library, id, name, instruction, JSON.stringify(columns))
  if (existing) return { id, name, rev: Number(existing.rev) }

  const rev = Number(db.prepare('SELECT coalesce(max(rev),0)+1 AS rev FROM template WHERE library=? AND id=?')
    .get(library, id)!.rev)
  db.prepare('INSERT INTO template VALUES(?,?,?,?,?,?)').run(library, id, rev, name, instruction, updated)
  const put = db.prepare('INSERT INTO template_field VALUES(?,?,?,?,1,?)')
  columns.forEach((col, index) => put.run(library, id, rev, col, index))
  return { id, name, rev }
}
