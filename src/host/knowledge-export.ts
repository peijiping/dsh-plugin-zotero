import { open, unlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { loadWork } from '../research/artifacts.js'
import { comparisonAction, inspect } from '../research/comparison.js'
import { numberOf, referenceTargets, report, selected } from '../research/knowledge.js'
import type { MatrixWork } from '../research/matrix.js'
import { invalid, string, type Args, type Store } from '../research/store.js'
import { backupJson, csv, workbook, workText } from '../research/workExport.js'

export interface SessionStore {
  stat(id: string): Promise<{ header: { cwd?: string } } | undefined>
}

function exportTarget(store: Store, args: Args) {
  if (args.reference === undefined) {
    if (args.index !== undefined) invalid('index 仅用于知识库引用')
    return args
  }
  if (['id', 'rev', 'rows', 'fields'].some((k) => args[k] !== undefined))
    invalid('引用已固定版本和范围，请勿另传 id、rev、rows 或 fields')
  const refs = referenceTargets(store, args.reference)
  if (refs.length > 1 && args.index === undefined) invalid('多项引用请指定 index，从 0 开始逐项导出')
  const ref = refs[numberOf(args.index ?? 0, 0, refs.length - 1)]
  if (ref.kind === 'evidence' || ref.record) invalid('仅支持导出精读卡片或证据矩阵')
  return ref
}

export async function exportKnowledge(
  store: Store,
  args: Args,
  sessions: SessionStore | undefined,
  session: string,
  signal: AbortSignal,
) {
  const format = string(args.format)
  if (!['csv', 'xlsx', 'json', 'txt'].includes(format)) invalid('不支持该导出格式')
  const cwd = session && (await sessions?.stat(session))?.header.cwd
  if (!cwd || !isAbsolute(cwd)) invalid('无法获取当前会话工作目录，请从知识库面板导出')
  const target = exportTarget(store, args)
  const latest = loadWork(store, string(target.id))
  const rev = target.rev === undefined ? latest.rev : numberOf(target.rev, 1)
  const w = rev === latest.rev ? latest : loadWork(store, latest.id, rev)
  const { rows, fields } = selected(w, target)
  const cols = fields.map((f) => w.fields.indexOf(f))
  const full = rows.length === w.rows.length && fields.length === w.fields.length
  if (format === 'json' && !full) invalid('JSON 备份需要完整成果，局部范围请用 CSV 或 Excel')
  if (format === 'txt' && w.rule) invalid('证据矩阵请导出 CSV、Excel 或 JSON')

  // Comparison history contains whole-table snapshots. Never include it in a subset or older revision.
  // Row assessments can reveal omitted fields in the reason or calculated delta.
  const checks = !w.rule || fields.length !== w.fields.length
    ? undefined
    : full && rev === latest.rev
      ? report(store, w)
      : { rev, results: inspect(store, w as MatrixWork), records: [] }
  let data: string | Uint8Array
  if (format === 'xlsx') data = new Uint8Array(await workbook(w, rows, cols, checks).arrayBuffer())
  else if (format === 'csv') data = csv(w, rows, cols, checks)
  else if (format === 'txt') data = workText(w, rows, cols)
  else data = backupJson(w, checks?.records.map(({ id }) =>
    comparisonAction(store, { action: 'comparison-open', id: w.id, record: id }),
  ))

  const safeName = w.name.replace(/[\\/:*?"<>|\x00-\x1f\[\]#%]/g, '_').replace(/^\.+/, '')
  const title = Array.from(safeName).slice(0, 48).join('')
  const base = title + (w.kind === 'matrix' ? '_证据矩阵' : '_精读卡片') + '_v' + rev
  for (let i = 1; i <= 1000; i++) {
    signal.throwIfAborted()
    const filename = base + (i === 1 ? '' : '_' + i) + '.' + format
    const path = join(cwd, filename)
    const file = await open(path, 'wx', 0o600).catch((error) => {
      if (error.code !== 'EEXIST') throw error
    })
    if (!file) continue
    try {
      await file.writeFile(data, { signal })
    } catch (error) {
      await unlink(path).catch(() => {})
      throw error
    } finally {
      await file.close()
    }
    return {
      id: w.id, rev, format, filename, path, rows: rows.length, fields,
      ...(checks && (format === 'xlsx' || format === 'json') ? { comparisonRecords: checks.records.length } : {}),
    }
  }
  invalid('同名文件过多，请整理工作目录后再导出')
}
