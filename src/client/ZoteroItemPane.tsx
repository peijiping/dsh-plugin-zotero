/**
 * 条目 tab 的正文：一个独立 tab 承载一条文献的详情。
 *
 * 条目 key 从 tab 的资源地址里解析（不依赖 params 是否被布局恢复保留）；
 * 取数状态放在组件内，每个 tab 互不影响。关闭 tab 时 `tab.signal` 中止请求。
 */

import { KnowledgeChat } from './research/KnowledgeChat'
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'

import { Button } from './ui'

import type { ZoteroItemDetail } from '../zotero/types'
import { AnnotationDigestDialog } from './AnnotationDigestDialog'
import { fetchItem } from './api'
import type { EvidenceTarget } from './evidence'
import type { InputActions } from './inline'
import { rememberItemTitle } from './itemTitles'
import { ItemDetail } from './ItemDetail'
import type { Translate } from './locales'
import { tpl } from './locales'
import { showToast } from './paneStore'
import type { SessionsFace } from './reference'
import { Toast } from './Toast'
import { useInsertion } from './useInsertion'

/** 条目 tab 的资源地址前缀（与 index.ts 的 openItem 一致）。 */
export const ITEM_ADDRESS_PREFIX = 'dsh-resource://zotero-item/'

/** `useTabInfo` 中本组件用到的部分。 */
interface TabInfoLike {
  tab: {
    contentId?: string
    title?: string
    navigation?: {
      address?: string
      params?: unknown
    }
    signal: AbortSignal
  }
}

interface Props {
  t: Translate
  useTabInfo(): TabInfoLike
  inputActions?: InputActions
  sessions: SessionsFace
  sessionId?: string
  /** 惰性取宿主 conversation 服务（图片附件通道）；缺失时截图按钮仍可点但插入会提示。 */
  conversation?: () => unknown
  /** 打开另一条条目的 tab（信息浮层里的「相关」）；缺失时相关行只展示。 */
  onOpenItem?(key: string, title?: string): void
}

/**
 * 从资源地址解析条目 key；结构不符返回 null。
 *
 * 标题席位与正文都只用这一个解析口：key 只认地址（`contentId` 与
 * `navigation.address` 一致），不依赖 `navigation.params` 是否还在。
 */
export function itemKeyFromAddress(address: string): string | null {
  if (!address.startsWith(ITEM_ADDRESS_PREFIX)) return null
  const encoded = address.slice(ITEM_ADDRESS_PREFIX.length)
  if (encoded === '' || encoded.includes('/')) return null
  try {
    return decodeURIComponent(encoded)
  } catch {
    return null
  }
}

/** 从 tab 信息解析条目 key；结构不符返回 null。 */
function parseItemKey(info: TabInfoLike): string | null {
  return itemKeyFromAddress(info.tab.navigation?.address || info.tab.contentId || '')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const hintStyle: React.CSSProperties = { padding: '14px 12px', opacity: 0.6, fontSize: 12.5 }

export function ZoteroItemPane(props: Props): ReactElement {
  const { t, useTabInfo, inputActions, sessions, sessionId, conversation, onOpenItem } = props
  const info = useTabInfo()
  const itemKey = parseItemKey(info)
  const signal = info.tab.signal
  const evidence = (info.tab.navigation?.params as { evidence?: EvidenceTarget } | undefined)?.evidence

  const [detail, setDetail] = useState<ZoteroItemDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  /** 「汇总笔记与标注」弹层：只有一篇，弹层里仍给两类开关与分批预览。 */
  const [digestOpen, setDigestOpen] = useState(false)
  const seq = useRef(0)

  useEffect(() => {
    if (itemKey === null) {
      setDetail(null)
      setLoading(false)
      setError(null)
      return
    }
    const current = ++seq.current
    setLoading(true)
    setError(null)
    fetchItem(itemKey, 'apa', signal, evidence?.library)
      .then((data) => {
        if (current !== seq.current) return
        // 正文拿到详情就顺手补齐 tab 标题：布局恢复后 params 已丢，标题席位靠这份缓存。
        rememberItemTitle(data.key, data.title)
        setDetail(data)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (current !== seq.current || signal.aborted) return
        setError(errorMessage(err))
        setLoading(false)
      })
  }, [itemKey, retry, signal, evidence?.library])

  /**
   * 静默重取整份详情：面板内写操作之后、以及信息栏右上角的刷新按钮都走这条。
   *
   * 外部改动（模型通过 MCP 写笔记、在 Zotero 客户端里改元数据）没有推送通道，
   * 前端只能重取；`ItemDetail` 与渲染器的 key 都不变，所以滚动位置、浮层开合、
   * 选中的附件一律保留，只是把 detail 换成最新的一份。
   *
   * 不复用 `retry` 那条路径：它会把整棵树换成「加载中」，信息面板随之收起——刚存完
   * 一条笔记就眼看它填的内容消失，比慢半拍更让人以为是写丢了。
   * 失败也只提示，不清空已有详情：写已经落库，这次没刷到而已。
   *
   * 返回 Promise 让刷新按钮能显示「进行中」；`source` 只用于区分失败提示的口径
   * （写后刷新要安慰一句「已写入」，手动刷新并没有写入这回事）。
   */
  const refresh = useCallback(async (source: 'write' | 'manual' = 'write'): Promise<void> => {
    if (itemKey === null) return
    const current = ++seq.current
    try {
      const data = await fetchItem(itemKey, 'apa', signal, evidence?.library)
      if (current !== seq.current) return
      rememberItemTitle(data.key, data.title)
      setDetail(data)
      if (source === 'manual') showToast(t('detail.refreshed'))
    } catch (err: unknown) {
      if (current !== seq.current || signal.aborted) return
      const key = source === 'manual' ? 'detail.refreshFailedManual' : 'detail.refreshFailed'
      showToast(tpl(t(key), { message: errorMessage(err) }))
    }
  }, [itemKey, signal, t, evidence?.library])

  const {
    insertReference,
    insertItem,
    insertExcerpt,
    insertFulltext,
    insertTranslation,
    insertAnnotation,
    insertNote,
    insertAnnotationSet,
    insertShot,
  } = useInsertion(t, sessions, sessionId, inputActions, conversation)

  return (
    <KnowledgeChat.Provider value={{session:sessionId,insert:insertReference}}>
    <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {itemKey === null ? (
        <div style={{ ...hintStyle, color: '#d29922' }}>{t('itemTab.invalid')}</div>
      ) : loading ? (
        <div style={hintStyle}>{t('status.loading')}</div>
      ) : detail === null ? (
        <div style={{ padding: '12px 14px', fontSize: 12.5, color: '#d29922' }}>
          <p style={{ margin: '0 0 8px' }}>{tpl(t('detail.loadFailed'), { message: error ?? '' })}</p>
          <Button variant="outline" size="sm" onClick={() => setRetry((n) => n + 1)}>
            {t('action.retry')}
          </Button>
        </div>
      ) : (
        <ItemDetail
          t={t}
          detail={detail}
          evidence={evidence?.key === detail.key ? evidence : undefined}
          onInsertItem={() => insertItem(detail.key, detail.title, detail.itemType)}
          onInsertExcerpt={(quote, location) => insertExcerpt(detail, quote, location)}
          onInsertFulltext={insertFulltext}
          onInsertTranslation={(quote, translated, location) => insertTranslation(detail, quote, translated, location)}
          onInsertAnnotation={(annotation) => insertAnnotation(detail, annotation)}
          onInsertNote={(note) => insertNote(detail, note)}
          onInsertShot={(png, meta) => insertShot(png, meta)}
          onChanged={() => void refresh()}
          onRefresh={() => refresh('manual')}
          onOpenItem={onOpenItem}
          onDigest={() => setDigestOpen(true)}
        />
      )}
      {digestOpen && detail !== null && (
        <AnnotationDigestDialog
          t={t}
          items={[{ key: detail.key, title: detail.title }]}
          onClose={() => setDigestOpen(false)}
          onInsert={insertAnnotationSet}
        />
      )}
      <Toast />
    </div>
    </KnowledgeChat.Provider>
  )
}
