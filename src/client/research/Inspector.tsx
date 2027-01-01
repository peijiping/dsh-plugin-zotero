import { AddChat, asRef } from './KnowledgeChat'
import { useState, useEffect, type ReactNode } from 'react'
import {
  canReuse,
  numericWarning,
  proofsOf,
  type Proof,
  replaceValue,
  stateLabel,
  states,
  type Cell,
  type ReviewState,
  type Work,
  type WorkRow,
} from '../../research/work'
import type { Entry, EvidenceList, Snapshot } from '../../research/types'
import { researchEvidence } from '../api'
import { entryProof, usableEvidence } from '../../research/materials'
import { normalizeIndexedText } from '../../zotero/indexedText'
import { locate, message } from './workActions'
import { useWorkspace } from './Workspace'
import { EvidencePanel } from './EvidencePanel'
const label = stateLabel

export function Inspector({
  work,
  row,
  col,
  cell,
  change,
  source,
  sync,
  usage,
  review,
}: {
  usage?: ReactNode
  review?: {
    dirty: { current: boolean }
    navigate(run: () => void): void
    before: ReactNode
    previous?: () => void
    skip?: () => void
    done: number
    total: number
    extract(): void
    confirm(update: (c: Cell) => Cell): void
  }
  work: Work
  row: WorkRow
  col: number
  cell: Cell
  change: (update: (c: Cell) => Cell) => void
  source?(): void
  sync(): void
}) {
  const ctx = useWorkspace()
  const [text, edit] = useState(cell.value),
    [checked, check] = useState(false)
  const preference = 'dsh-zotero-auto-evidence:' + ctx.library
  const [autoSave, setAutoSave] = useState(() => {
    try { return localStorage.getItem(preference) === '1' } catch { return false }
  })
  const [showEvidence, show] = useState<string>()
  const [removed, remove] = useState<Proof[]>([])
  const [choices, setChoices] = useState<Entry[]>([])
  const [hint, setHint] = useState('')
  const [selected, select] = useState<Entry>()
  async function loadEvidence() {
    setHint('正在读取…')
    try {
      const { items, total } = await researchEvidence<EvidenceList>(ctx.library, {
        action: 'list',
        paperKey: row.paper.key,
        limit: 50,
        offset: choices.length,
      })
      setChoices([...choices, ...items])
      setHint(!total ? '本文尚未保存证据' : total > choices.length + items.length ? '加载更多' : '')
    } catch (e) {
      setHint(message(e))
    }
  }
  const sources = proofsOf(cell).filter((q) => !removed.includes(q))
  if (selected) {
    const q = entryProof(selected)
    const i = sources.findIndex((p) => p.evidenceId === q.evidenceId)
    sources[i < 0 ? 0 : i] = q
  }
  const [proof, ...rest] = sources
  const additionalProofs = rest.length ? rest : undefined
  const value = text.trim()
  const warn = proof && numericWarning(value, sources.map((q) => q.quote).join('\n'))
  const canConfirm = !cell.locked && !!proof && !!value && checked
  const dirty = review?.dirty
  const modified = text !== cell.value || !!selected || removed.length > 0
  const rollback = cell.state === 'confirmed' && !modified && !cell.locked
  useEffect(() => {
    if (!dirty) return
    dirty.current = modified
    return () => {
      dirty.current = false
    }
  }, [modified, dirty])
  const commit = (state: ReviewState) =>
    (review && state === 'confirmed' ? review.confirm : change)((c) =>
      replaceValue(c, {
        ...c, value, proof, additionalProofs, state,
        confirmEvidence: state === 'confirmed' ? (autoSave ? 'save' : 'reuse') : undefined,
        warning: state === 'pending' ? warn : undefined,
        reason: undefined,
      }),
    )
  async function pinQuote(proof: Proof) {
    setHint('正在读取…')
    try {
      const source = {
        kind: proof.kind === 'fulltext' ? 'selection' : proof.kind,
        sourceKey: proof.key,
        paperKey: row.paper.key,
        attachmentKey: proof.attachment,
        quote: proof.quote,
      }
      const preview = await researchEvidence<{ matches: (Snapshot & { token: string })[] }>(ctx.library, {
        action: 'preview',
        source,
      })
      const hits = preview.matches.filter(
        (x) =>
          x.quote === proof.quote &&
          ((proof.kind !== 'fulltext' && proof.kind !== 'abstract') ||
            (x.revision === proof.revision && x.start === proof.start)),
      )
      if (hits.length !== 1) throw Error('原文已变化或无法唯一定位，请重新提取并核对')
      const saved = await researchEvidence<Entry>(ctx.library, {
        action: 'save',
        source,
        token: hits[0].token,
        reuse: true,
      })
      setChoices([saved])
      select(saved)
      check(false)
      setHint('已选中长期证据，确认或存为待核后关联此格')
    } catch (e) {
      setHint(message(e))
    }
  }
  const citation = sources.find(q => q.evidenceId === showEvidence)
  const adopt = cell.locked || selected ? undefined : {
    paper: row.paper.key,
    select(entry: Entry) {
      setChoices(current => [entry, ...current.filter(v => v.id !== entry.id)])
      select(entry)
      check(false)
      show(undefined)
      setHint('已选用 v' + entry.versionNumber + '，请核对内容并确认或存为待核。')
    },
  }
  if (showEvidence && !review)
    return (
      <EvidencePanel library={ctx.library} initial={{ id: showEvidence, cited: citation?.evidenceRev }} adopt={adopt} close={() => show(undefined)} />
    )
  const refs = [{ ...asRef(work), rows: [row.id], fields: [work.fields[col]] }]
  const chat = (
    <div className="zw-bar">
      <AddChat library={work.library} label={work.name + ' · ' + work.fields[col]} refs={refs}>
        本格加入对话
      </AddChat>
      <AddChat library={work.library} label={'核查 · ' + work.fields[col]} refs={refs} intent="verify">
        让 AI 核查
      </AddChat>
    </div>
  )
  const evidence = (
    <>
      {proof ? (
        sources.map((proof, index) => (
          <div key={index}>
            {sources.length > 1 && (
              <b>出处 {index + 1}/{sources.length}</b>
            )}
            <blockquote>{normalizeIndexedText(proof.quote)}</blockquote>
            {proof.evidenceId ? (
              <button
                className="link"
                onClick={() => show(showEvidence === proof.evidenceId ? undefined : proof.evidenceId)}
              >
                查看长期证据 · 引用 v{proof.evidenceRev}
              </button>
            ) : (
              !cell.locked &&
              index === 0 && (
                <button
                  className="link"
                  disabled={hint === '正在读取…'}
                  onClick={() => void pinQuote(proof)}
                >
                  保存为长期证据
                </button>
              )
            )}
            {review && showEvidence && showEvidence === proof.evidenceId && (
              <EvidencePanel
                inline
                key={showEvidence}
                library={ctx.library}
                initial={{ id: showEvidence, cited: citation?.evidenceRev }} adopt={adopt}
                close={() => show(undefined)}
              />
            )}
            {proof.kind === 'abstract' ? (
              <small>{proof.label}</small>
            ) : (
              <button
                className="link"
                onClick={() => {
                  const jump = () => {
                    ctx.close()
                    locate(row.paper, { ...cell, proof }, ctx.library)
                  }
                  if (review) review.navigate(jump)
                  else jump()
                }}
              >
                {proof.label} · 定位原文
              </button>
            )}
            {!cell.locked && !selected && sources.length > 1 && (
              <button
                className="link"
                onClick={() => {
                  remove([...removed, proof])
                  check(false)
                }}
              >
                移除此出处
              </button>
            )}
          </div>
        ))
      ) : (
        <p>{cell.reason || '无原文依据，可保存个人记录。'}</p>
      )}
      {!cell.locked && (
        <div className="zw-bar">
          {(!choices.length || hint === '加载更多') && (
            <button className="link" disabled={hint === '正在读取…'} onClick={() => void loadEvidence()}>
              {choices.length ? '加载更多' : '关联已保存证据'}
            </button>
          )}
          {hint !== '加载更多' && <small>{hint}</small>}
          {!!choices.length && (
            <select
              aria-label="选择本文证据"
              value={selected?.id ?? ''}
              onChange={(e) => {
                select(choices.find((v) => v.id === e.target.value))
                check(false)
              }}
            >
              <option value="">
                {sources.length > 1 ? '保留当前出处（选择可替换首条）' : '保留当前出处'}
              </option>
              {choices.map((v) => (
                <option key={v.id} value={v.id} disabled={!usableEvidence(v)}>
                  {states[v.status]} · {normalizeIndexedText(v.quote).slice(0, 65)}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
    </>
  )
  const revision = (
    <>
      <textarea
        aria-label="修订值"
        disabled={cell.locked}
        rows={4}
        value={text}
        onChange={(e) => {
          edit(e.target.value)
          check(false)
        }}
      />
      {warn && (
        <div>
          {warn}。{cell.state === 'confirmed' && !modified ? '已人工确认。' : '核对原文后仍可勾选并确认。'}
        </div>
      )}
    </>
  )
  const actions = (
    <>
      {!review && proof && !cell.locked && (
        <label>
          <input type="checkbox" checked={checked} onChange={(e) => check(e.target.checked)} />
          已核对以上出处
        </label>
      )}
      <div className="zw-bar">
        {!cell.locked && (
          <>
            {!review && (
              <button
                className="primary"
                disabled={!canConfirm}
                onClick={() => commit('confirmed')}
              >
                确认
              </button>
            )}
            <button disabled={!value} onClick={() => commit('personal')}>
              个人记录
            </button>
            <button disabled={!value} onClick={() => commit('rejected')}>
              驳回
            </button>
            <button disabled={!value || !proof} onClick={() => commit('pending')}>
              存为待核
            </button>
            <button
              onClick={
                review
                  ? review.extract
                  : () =>
                      ctx.open({
                        page: 'plan',
                        kind: work.kind,
                        work,
                        papers: [row.paper],
                        target: { row: row.id, col },
                      })
              }
            >
              重新提取
            </button>
          </>
        )}
        <button
          disabled={!!review && modified}
          onClick={() => change((c) => ({ ...c, locked: !c.locked }))}
        >
          {cell.locked ? '解锁' : '锁定'}
        </button>
        {source && (
          <>
            <button onClick={source}>查看来源卡片</button>
            <button disabled={!canReuse(cell)} onClick={sync}>
              同步至卡片
            </button>
          </>
        )}
      </div>
      {modified && <small>当前修改尚未保存，请选择复核状态后再切换。</small>}
    </>
  )
  const history = (
    <details>
      <summary>修订历史（{cell.history?.length ?? 0}）</summary>
      {cell.history?.map((v, i) => (
        <section key={i}>
          {v.value || '空'} · {label(v)}{' '}
          <button
            disabled={cell.locked || (!!review && modified)}
            onClick={() => change((c) => replaceValue(c, { ...v, locked: false }))}
          >
            恢复
          </button>
        </section>
      ))}
    </details>
  )

  const content = (
    <>
      <header>
        <div className="zw-field-heading">
          <strong>{work.fields[col]}</strong>
          <span className={`zm-state ${label(cell) === '数值待核' ? 'wait' : cell.state === 'confirmed' ? 'ok' : ''}`}>
            {label(cell)}{cell.locked && ' · 已锁定'}
          </span>
        </div>
        <small>{row.subject}</small>
        {chat}
        {usage && <fieldset disabled={modified} style={{ border: 0, padding: 0, minWidth: 0 }}>{usage}</fieldset>}
      </header>
      {cell.state === 'pending' && cell.reason && <p role="alert">{cell.reason}</p>}
      {review?.before}
      <section>
        <h3>原文依据</h3>
        {evidence}
        {!cell.locked && sources.some(s => !s.evidenceId) && (
          <div>
            <label>
              <input type="checkbox" checked={autoSave} onChange={e => {
                setAutoSave(e.target.checked)
                try { localStorage.setItem(preference, e.target.checked ? '1' : '0') } catch {}
              }} />
              确认时自动保存新出处为长期证据
            </label>
            <small>相同出处会自动关联。新证据保留待复核状态。</small>
          </div>
        )}
      </section>
      <section>
        <h3>内容修订</h3>
        {cell.ai && (
          <details>
            <summary>AI 原值</summary>
            <p>{cell.ai}</p>
          </details>
        )}
        {cell.model && <small>提取模型 · {cell.model}</small>}
        {revision}
        {history}
      </section>
      <section>
        <h3>复核与保存</h3>
        {actions}
      </section>
    </>
  )
  if (!review) return <aside className="zw-inspector" aria-label="字段复核">{content}</aside>
  return (
    <aside className="zm-review" aria-label="字段复核">
      <div className="zm-side-scroll zw-inspector">{content}</div>
      <div className="zm-side-actions">
        <div className="zw-bar">
          {proof && !cell.locked && !rollback && (
            <label>
              <input type="checkbox" checked={checked} onChange={(e) => check(e.target.checked)} />{' '}
              已核对以上出处
            </label>
          )}
          <small>
            已复核 {review.done}/{review.total} 格
          </small>
        </div>
        <div className="zw-bar">
          <button disabled={!review.previous} onClick={review.previous}>
            上一项
          </button>
          <button disabled={!review.skip} onClick={review.skip}>
            跳过
          </button>
          {rollback ? (
            <button onClick={() => commit('pending')}>退回待复核</button>
          ) : (
            <button
              className="primary"
              disabled={!canConfirm}
              onClick={() => commit('confirmed')}
            >
              {review.skip ? '确认并下一项' : '确认并核对条件'}
            </button>
          )}
        </div>
      </div>
    </aside>
  )
}
