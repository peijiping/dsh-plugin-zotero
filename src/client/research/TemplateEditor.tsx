import { researchWork } from '../api'
import { useEffect, useState } from 'react'
import {
  builtins, customTemplate, loadTemplates, nameError, templateError, type WorkTemplate,
} from './workTemplates'

type Action =
  | { type: 'save' }
  | { type: 'rename' | 'delete' | 'switch'; template: WorkTemplate }

export function TemplateEditor({ library, fromCards, mixed, value, onChange }: {
  library: string
  fromCards?: WorkTemplate
  mixed: boolean
  value: WorkTemplate
  onChange(template: WorkTemplate): void
}) {
  const [stored, setStored] = useState<WorkTemplate[] | null>()
  useEffect(() => {
    let live = true
    setStored(undefined)
    async function load() {
      const list = await researchWork<WorkTemplate[]>(library, { action: 'templates', legacy: loadTemplates(library) })
      if (live) setStored(list)
    }
    function refresh() {
      load().catch(e => { if (live) { setStored(null); fail(String(e)) } })
    }
    refresh()
    document.addEventListener('dsh-zotero:research-change',refresh)
    return () => { live = false; document.removeEventListener('dsh-zotero:research-change',refresh) }
  }, [library])
  const personal = stored ?? []
  const options = fromCards ? [fromCards, ...builtins] : builtins
  const selected = personal.find(t => t.name === value.name)
  const base = selected ?? options.find(t => t.name === value.name)
  const dirty = base?.columns !== value.columns || base.instruction !== value.instruction
  const [managing, manage] = useState(false)
  const [action, setAction] = useState<Action>()
  const [name, setName] = useState('')
  const [notice, notify] = useState('')
  const [error, fail] = useState('')

  function begin(next?: Action) {
    setAction(next)
    setName(next?.type === 'rename' ? next.template.name : '')
    notify('')
    fail('')
  }

  function apply(template: WorkTemplate) {
    begin()
    onChange(template)
    notify('已应用「' + template.name + '」')
  }

  async function write(next: WorkTemplate[], text: string, draft = value) {
    if (!stored) return
    try {
      next = await researchWork<WorkTemplate[]>(library, { action: 'templates-save', previous: stored, next })
    } catch (e) {
      fail(e instanceof Error ? e.message : '模板保存失败')
      return
    }
    setStored(next)
    onChange(draft)
    begin()
    notify(text)
  }

  function submit() {
    if (!action) return
    if (action.type === 'switch') return apply(action.template)
    if (action.type !== 'save' && !personal.includes(action.template)) return fail('模板已刷新，请重新选择')
    if (action.type === 'delete') {
      const target = action.template
      const draft = selected === target ? { ...value, id: undefined, name: customTemplate.name } : value
      return write(personal.filter(t => t !== target), '已删除「' + target.name + '」，当前填写的内容已保留。', draft)
    }
    const previous = action.type === 'rename' ? action.template : undefined
    const trimmed = name.trim()
    const problem = nameError(trimmed, personal, previous?.name) || (!previous && templateError(value))
    if (problem) return fail(problem)
    const template = { ...(previous ?? value), name: trimmed,
      id: previous?.id ?? 'personal:' + crypto.randomUUID() }
    if (previous) {
      write(personal.map(t => t === previous ? template : t), '已重命名为「' + trimmed + '」',
        selected === previous ? { ...value, name: trimmed } : value)
    } else {
      write([...personal, template], '已保存并选用「' + trimmed + '」', template)
    }
  }

  function update() {
    if (!selected) return
    const problem = templateError(value)
    if (problem) return fail(problem)
    write(personal.map(t => t === selected ? value : t), '已更新「' + value.name + '」')
  }

  function edit(next: WorkTemplate) {
    notify('')
    fail('')
    onChange(next)
  }

  return (
    <section className="zw-templates">
      <div className="zw-bar">
        <b>提取模板</b>
        <select
          aria-label="选择模板"
          value={dirty ? '' : value.name}
          onChange={e => {
            const next = [...options, ...personal].find(t => t.name === e.target.value)
            if (!next) return
            if (dirty) begin({ type: 'switch', template: next })
            else apply(next)
          }}
        >
          {dirty && <option disabled value="">{value.name}（已修改）</option>}
          {fromCards && <option>{fromCards.name}</option>}
          <optgroup label="内置模板">
            {builtins.map(t => <option key={t.name}>{t.name}</option>)}
          </optgroup>
          {!!personal.length && <optgroup label="个人模板">
            {personal.map(t => <option key={t.name}>{t.name}</option>)}
          </optgroup>}
        </select>
        <button disabled={!stored} onClick={() => begin({ type: 'save' })}>保存为新模板</button>
        <button disabled={!selected || !dirty} onClick={update}
          title={selected ? '将改动保存到当前个人模板' : '内置模板和卡片字段可另存为个人模板'}>更新模板</button>
        <button disabled={!stored} aria-expanded={managing} onClick={() => { begin(); manage(!managing) }}>
          {managing ? '收起管理' : '管理模板'}
        </button>
      </div>
      <small>选择模板会填入字段和提取指令。个人模板保存在本机，当前文库的精读卡片和证据矩阵共用。</small>
      {managing && <div className="zw-template-list">
        {personal.length === 0 && <small>暂无个人模板。编辑下方内容后，点击「保存为新模板」。</small>}
        {personal.map(t => (
          <div key={t.name} className="zw-bar">
            <span style={{ flex: 1 }}>{t.name}</span>
            <button onClick={() => begin({ type: 'rename', template: t })}>重命名</button>
            <button onClick={() => begin({ type: 'delete', template: t })}>删除</button>
          </div>
        ))}
      </div>}
      {action && <div className="zw-bar">
        {action.type === 'switch' ? (
          <span>切换到「{action.template.name}」会覆盖尚未保存的字段和指令。</span>
        ) : action.type === 'delete' ? (
          <span>确定删除「{action.template.name}」？已创建的卡片和矩阵不受影响。</span>
        ) : (
          <label key={action.type + (action.type === 'rename' ? action.template.name : '')}>
            {action.type === 'rename' ? '新名称' : '模板名称'}{' '}
            <input autoFocus value={name} placeholder="输入模板名称" onChange={e => { setName(e.target.value); fail('') }}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); submit() }
              }} />
          </label>
        )}
        <button className="primary" onClick={submit}>
          {{ save: '保存', rename: '确认重命名', delete: '确认删除', switch: '确认切换' }[action.type]}
        </button>
        <button onClick={() => begin()}>取消</button>
      </div>}
      {stored===null && <div role="alert">无法读取个人模板，原数据已保留。仍可使用内置模板。</div>}
      {error && <div role="alert">{error}</div>}
      {notice && <div role="status">{notice}</div>}
      {base === fromCards && fromCards && !dirty && (
        <div><small>{mixed ? '所选卡片的提取指令不同，仅复用与当前指令一致的结果。' : '已沿用精读卡片的字段和提取指令。'}</small></div>
      )}
      <label>
        提取字段 · 每行一个字段
        <textarea rows={5} aria-label="字段" value={value.columns} onChange={e => edit({ ...value, columns: e.target.value })} />
      </label>
      <label>
        提取指令
        <textarea value={value.instruction} onChange={e => edit({ ...value, instruction: e.target.value })} />
      </label>
    </section>
  )
}
