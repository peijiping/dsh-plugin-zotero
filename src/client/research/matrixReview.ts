import type { Assessment } from '../../research/matrix'
import type { Cell, WorkRow } from '../../research/work'

export type Drawer = 'cell' | 'row' | 'mapping' | 'fill' | 'extract'
export type Position = { row: WorkRow; col: number }

export const needsReview = (c: Cell) => c.state === 'pending' && !!c.proof && !c.locked
export const canFill = (c: Cell) => c.state === 'missing' && !c.locked

export function rowAction(row: WorkRow, result: Assessment): { label: string; drawer: Drawer; col: number } {
  const settings = (label: string) => ({ label, drawer: 'row' as const, col: 0 })
  if (result.state === 'out') return settings('恢复纳入')
  if (result.state === 'ok') return settings('查看依据')
  if (result.issues.length) return { label: '检查更新', drawer: 'cell', col: result.issues[0].col }
  const pending = row.cells.findIndex(needsReview)
  if (pending >= 0)
    return {
      label: '复核 ' + row.cells.filter((c) => c.state === 'confirmed').length + '/' + row.cells.length,
      drawer: 'cell',
      col: pending,
    }
  const missing = row.cells.findIndex(canFill)
  if (missing >= 0)
    return {
      label: row.cells[missing].reason?.includes('材料为空') ? '检查材料' : '补充材料',
      drawer: 'fill',
      col: missing,
    }
  const other = row.cells.findIndex((c) => c.state !== 'confirmed')
  if (other >= 0) return { label: '查看字段', drawer: 'cell', col: other }
  return settings(result.reason === '待核对比较条件' ? '确认纳入' : '核对条件')
}

// Follow the displayed order. Look back through reviewed cells, but only
// advance to actionable evidence. Skipped items remain in the queue.
export function reviewQueue(rows: WorkRow[], row: WorkRow, col: number) {
  const cells: Position[] = []
  let done = 0
  for (const r of rows) {
    if (r.decision?.excluded) continue
    r.cells.forEach((cell, j) => {
      if (cell.state === 'confirmed') done++
      cells.push({ row: r, col: j })
    })
  }
  const index = cells.findIndex((p) => p.row.id === row.id && p.col === col)
  const previous = cells
    .slice(0, Math.max(0, index))
    .reverse()
    .find((p) => {
      const c = p.row.cells[p.col]
      return needsReview(c) || c.state === 'confirmed'
    })
  const next = cells
    .slice(index + 1)
    .concat(cells.slice(0, Math.max(0, index)))
    .find((p) => needsReview(p.row.cells[p.col]))
  return { previous, next, done, total: cells.length }
}
