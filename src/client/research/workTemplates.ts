import { builtins, cardTemplateName, customTemplate, type WorkTemplate } from '../../research/work'
export { builtins, cardTemplateName, customTemplate, generalTemplate, type WorkTemplate } from '../../research/work'

export function templateFields(columns: string) {
  return columns.split('\n').map((s) => s.trim()).filter(Boolean)
}

export function templateError({ columns, instruction }: WorkTemplate) {
  const fields = templateFields(columns)
  if (!fields.length || fields.length > 30 || new Set(fields).size !== fields.length || fields.some((f) => f.length > 80))
    return '请填写 1 至 30 个不重复的字段，每项最多 80 字'
  if (instruction.length > 4000) return '提取指令最多 4000 字'
  return ''
}

export function nameError(name: string, templates: WorkTemplate[], previous?: string) {
  if (!name.trim()) return '请输入模板名称'
  if (name !== previous && (name === cardTemplateName || [...builtins, ...templates].some(t => t.name === name)))
    return '已有同名模板，请换一个名称'
  return ''
}

const key = (library: string) => 'dsh-zotero-templates-v2-' + library

// 首次修改时才写入新版列表。保留旧键作备份，新列表为空时也不再导入。
export function loadTemplates(library: string): WorkTemplate[] {
  const raw = localStorage.getItem(key(library))
  const old = raw === null ? localStorage.getItem('dsh-zotero-template-' + library) : null
  const data = raw !== null ? JSON.parse(raw) : old === null ? [] : [{ ...JSON.parse(old), name: '我的个人模板（旧版）' }]
  if (!Array.isArray(data) || !data.every(t => t && typeof t.name === 'string' &&
    typeof t.columns === 'string' && typeof t.instruction === 'string')) throw Error('模板数据格式无效')
  // Keep older names stable across renames without writing to storage on read.
  return data.map(t => ({ ...t, id: t.id || 'personal-legacy:' + t.name }))
}

export function saveTemplates(library: string, previous: WorkTemplate[], next: WorkTemplate[]) {
  if (JSON.stringify(loadTemplates(library)) !== JSON.stringify(previous))
    throw Error('模板已在其他窗口修改，请重新打开创建窗口后再试。')
  localStorage.setItem(key(library), JSON.stringify(next))
}
