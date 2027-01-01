import { researchWork } from '../api'
import type { EvidenceTarget } from '../evidence'
import { showToast } from '../paneStore'
import { normalizeIndexedText } from '../../zotero/indexedText'

type Group = {
  total: number
  next: number | null
  items: {
    paper: { title: string; key: string }
    reason?: string
    warnings?: string[]
    url?: string
    evidence?: { quote: string; kind: string }
  }[]
}
export type ShowRetrievalOptions = {
  /** 跳过摘要预览弹窗，直接打开文献（用于「关联」面板等已有预览卡片的入口）。 */
  directOpen?: boolean
  /** 检索记录过期/原文变化/无会话时的兜底打开；返回 true 表示已打开，不再弹错误提示。 */
  onFallback?: () => boolean
}

let current: HTMLDialogElement | undefined
export function closeRetrieval() {
  current?.close()
}
export async function showRetrieval(
  params: URLSearchParams,
  session: string | undefined,
  isCurrent: () => boolean,
  open: (target: EvidenceTarget) => void,
  options?: ShowRetrievalOptions,
) {
  const request = {
    action: 'retrieval-open',
    session,
    id: params.get('id'),
    kind: params.get('kind'),
    citation: params.get('citation'),
    bucket: params.get('bucket'),
  }
  const library = params.get('library') ?? ''
  if (!session) {
    if (options?.onFallback?.()) return
    return showToast('请回到原检索会话')
  }
  try {
    const dialog = document.createElement('dialog')
    dialog.style.cssText =
      'width:min(640px,90vw);max-height:75vh;color:inherit;background:Canvas;color:CanvasText;border:1px solid #8886;border-radius:12px;padding:20px;line-height:1.6'
    const button = (label: string, click: () => void) => {
      const b = document.createElement('button')
      b.textContent = label
      b.style.cssText = 'cursor:pointer;border:1px solid #8886;border-radius:6px;padding:4px 12px;margin:4px'
      b.onclick = click
      return b
    }
    const close = button('关闭', () => dialog.close())
    close.style.float = 'right'
    const title = document.createElement('strong')
    const present = () => {
      closeRetrieval()
      current = dialog
      dialog.onclose = () => {
        dialog.remove()
        if (current === dialog) current = undefined
      }
      document.body.append(dialog)
      dialog.showModal()
    }
    if (request.kind !== 'survey') {
      const target = await researchWork<
        EvidenceTarget & { abstractSource?: { title: string; quote: string; before: string; after: string } }
      >(library, request)
      if (!isCurrent()) return
      const { abstractSource: source, ...item } = target
      const navigate = () => {
        closeRetrieval()
        if (isCurrent()) open(item)
      }
      if (!source || options?.directOpen) {
        navigate()
        return
      }
      title.textContent = '摘要 · ' + source.title
      const paragraph = document.createElement('p')
      const mark = document.createElement('mark')
      mark.textContent = normalizeIndexedText(source.quote)
      paragraph.append(source.before, mark, source.after)
      dialog.append(close, title, paragraph, button('打开文献', navigate))
      present()
      return
    }
    const list = document.createElement('ol')
    const more = button('加载更多', () => void load())
    const labels: Record<string, string> = {
      yes: '明确符合',
      no: '明确不符合',
      support: '支持该结论',
      contradict: '存在分歧',
      same: '相同方法或数据',
      unclear: '无法判断',
      missing: '缺少材料',
      pending: '未处理',
      indexed: '已索引',
    }
    dialog.append(close, title, list, more)
    let offset = 0
    async function load() {
      more.disabled = true
      try {
        const group = await researchWork<Group>(library, { ...request, offset })
        if (!isCurrent()) {
          dialog.close()
          return
        }
        title.textContent = (labels[request.bucket ?? ''] ?? '统计结果') + ' · ' + group.total + ' 篇（模型判断待复核）'
        for (const row of group.items) {
          const li = document.createElement('li')
          li.style.cssText = 'padding:12px 0;border-bottom:1px solid #8884;overflow-wrap:anywhere;white-space:pre-wrap'
          li.textContent = [row.paper.title || row.paper.key, row.reason, row.evidence?.quote, ...(row.warnings ?? [])]
            .filter(Boolean)
            .join('\n')
          if (row.url) {
            const url = row.url
            li.append(
              button(
                row.evidence?.kind === 'abstract' ? '查看摘要' : '查看原文',
                () => void showRetrieval(new URL(url).searchParams, session, isCurrent, open),
              ),
            )
          }
          list.append(li)
        }
        more.hidden = group.next === null
        offset = group.next ?? offset
      } catch {
        showToast('无法读取这组结果，请确认会话和文库')
        dialog.close()
      } finally {
        more.disabled = false
      }
    }
    present()
    await load()
  } catch {
    if (options?.onFallback?.()) return
    showToast('原文已变化、不可用或检索记录已过期，请重新检索')
  }
}
