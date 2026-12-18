import { builtins, cardTemplateName, type WorkTemplate } from './work.js'
import { fieldsOf, itemKey } from './artifacts.js'
import { invalid, string, type Store } from './store.js'

function table(s: Store) {
  s.db.exec(`CREATE TABLE IF NOT EXISTS research_preference(
    library TEXT, name TEXT, body TEXT NOT NULL, PRIMARY KEY(library,name))`)
}

function get(s: Store, name: string) {
  table(s)
  return s.db.prepare('SELECT body FROM research_preference WHERE library=? AND name=?').get(s.library,name)?.body
}

export function templates(s: Store): WorkTemplate[] {
  return JSON.parse(String(get(s,'templates') ?? '[]'))
}

export function validateTemplates(input: unknown): WorkTemplate[] {
  if (!Array.isArray(input)) invalid('模板列表无效')
  const names = new Set([...builtins.map(t => t.name), cardTemplateName])
  const ids = new Set<string>()
  return input.map(t => {
    const name = string(t?.name,4000), id = string(t?.id,4096)
    if (!name || names.has(name) || !id || id.startsWith('builtin:') || ids.has(id))
      invalid('模板名称或标识为空、保留或重复')
    ids.add(id)
    names.add(name)
    const fields = string(t.columns,8000).split('\n').map(v => v.trim()).filter(Boolean)
    fieldsOf(fields)
    string(t.instruction,4000)
    return {id,name,columns:t.columns,instruction:t.instruction}
  })
}

export function saveTemplates(s: Store, previous: unknown, next: unknown) {
  const before = JSON.stringify(validateTemplates(previous))
  const result = validateTemplates(next)
  table(s)
  s.db.prepare("INSERT OR IGNORE INTO research_preference VALUES(?,'templates','[]')").run(s.library)
  const update = s.db.prepare("UPDATE research_preference SET body=? WHERE library=? AND name='templates' AND body=?")
  if (!update.run(JSON.stringify(result),s.library,before).changes) invalid('模板已变化，请刷新后重试')
  return result
}

// Import each local template once. A later panel deletion must not revive the backup.
export function migrateTemplates(s: Store, legacy: unknown) {
  if (!Array.isArray(legacy) || !legacy.length) return templates(s)
  s.db.exec('BEGIN IMMEDIATE')
  try {
    const old = templates(s), next = [...old]
    for (const t of validateTemplates(legacy)) {
      const key = 'migrated:' + t.id
      if (get(s,key)) continue
      if (!next.some(v => v.id === t.id)) {
        let name = t.name
        for (let i=1;next.some(v => v.name === name);i++) name = t.name + ' · 本地 ' + i
        next.push({...t,name})
      }
      s.db.prepare('INSERT INTO research_preference VALUES(?,?,?)').run(s.library,key,'true')
    }
    if (next.length !== old.length) saveTemplates(s,old,next)
    s.db.exec('COMMIT')
    return next
  } catch (e) { s.db.exec('ROLLBACK'); throw e }
}

type Receipt = { key: string; version: number | null }
export function noteReceipt(s: Store, id: string, value?: unknown, seed = false): Receipt | null {
  const name = 'note:' + id
  if (value) {
    const v = value as Receipt
    if (v.version !== null && (!Number.isSafeInteger(v.version) || v.version < 0)) invalid('笔记版本无效')
    table(s)
    s.db.prepare('INSERT OR ' + (seed ? 'IGNORE' : 'REPLACE') + ' INTO research_preference VALUES(?,?,?)')
      .run(s.library,name,JSON.stringify({key:itemKey(v.key),version:v.version}))
  }
  return JSON.parse(String(get(s,name) ?? 'null'))
}
