/**
 * 面板里「点别处就关掉」的统一实现。
 *
 * 所有浮层（文献信息菜单、标注编辑卡片，以及以后新加的任何 popover）都走
 * {@link useDismiss}，不要再各写一份 `document.addEventListener('pointerdown')`：
 *
 * - **父页面 DOM 上的按下**：`document` 的 capture 监听，命中浮层自身（`ref` 子树）
 *   就放过。PDF / 纯文本 / 笔记条目都渲染在父 DOM 里，这一条已经覆盖。
 * - **文档正文里的按下**：网页快照跑在 sandbox iframe 里，指针事件不进父文档，
 *   `document` 监听永远看不到。这类渲染器把「听不见的那种按下」用
 *   {@link notifyDocumentPress} 转报一次即可 —— 浮层侧一行都不用改，也不用把回调
 *   沿着 `DocumentView` → 渲染器一路透传。
 * - **Esc** 与按下是同一份订阅：浮层打开期间按一下就关。
 *
 * 钉住（{@link DismissOptions.pinned}）只关掉「按下」这一路：浮层可以长期停在
 * 屏幕边上不挡阅读，点正文、点聊天区都不会收；Esc 依然关，因为那是明确指令。
 *
 * 渲染器该做什么：只有**自带独立文档表面**（iframe、未来的 canvas 外挂窗口等）的
 * 渲染器需要调 `notifyDocumentPress()`；跑在父 DOM 里的渲染器什么都不用做。
 */

import { useEffect, useRef, type RefObject } from 'react'

export interface DismissOptions {
  /**
   * 钉住：不订阅按下（含 iframe 转报），只留 Esc。
   *
   * 给「浮层挪到正文外侧」这种位置用 —— 挪出去就是为了不挡阅读，再因为点正文
   * 顺手关掉反而碍事。
   */
  pinned?: boolean
  /**
   * 额外算作「浮层内部」的节点。
   *
   * `ref` 指向浮层本身；浮层若 `createPortal` 到 `document.body`，触发按钮就
   * 不在同一 DOM 子树里了，按住它时会被判成「点外面」先关一次。这里把它补上。
   * 用结构类型而不是 `RefObject<HTMLElement | null>`：调用方手里的 ref 通常
   * 更具体（`HTMLButtonElement`），只读的 `current` 直接兼容，不用断言。
   */
  extraRef?: { readonly current: HTMLElement | null }
}

/** 同时打开的浮层最多一两个，Set 直接遍历比任何通知框架都简单。 */
const pressListeners = new Set<() => void>()

/**
 * iframe 类渲染器专用：把「文档正文里按下了指针」转报给打开着的浮层。
 *
 * 只报事实，关什么由各浮层自己决定（信息菜单收菜单，编辑卡片收卡片）。
 * 父 DOM 里的渲染器**不要**调：那条路径已经被 `document` 监听覆盖。
 */
export function notifyDocumentPress(): void {
  for (const listener of [...pressListeners]) listener()
}

/**
 * 浮层里再弹出的模态对话框（`createPortal` 到 `document.body`，带 `aria-modal="true"`）
 * 在 DOM 上位于 `ref` 外面，但它覆盖在浮层之上。点它（含遮罩与关闭按钮）只针对模态框，
 * 不算「点浮层外面」，否则连底下的浮层也会一起被收掉。
 */
function insideModalDialog(target: EventTarget | null): boolean {
  const element = target instanceof Element
    ? target
    : target instanceof Node
      ? target.parentElement
      : null
  return element?.closest('[aria-modal="true"]') != null
}

/**
 * 浮层打开期间（`open` 为 true）点 `ref` 外面或按 Esc 就调 `onDismiss`。
 *
 * `onDismiss` 由 ref 转发：调用方传内联箭头也不会让监听反复重挂。
 * 传 `null` 的 ref 视为「还没挂载」，此时任何按下都算在外面。
 *
 * `extraRef` 里的节点也算内部（见 {@link DismissOptions.extraRef}）；
 * `pinned` 为真时只保留 Esc。
 */
export function useDismiss(
  open: boolean,
  ref: RefObject<HTMLElement | null>,
  onDismiss: () => void,
  options: DismissOptions = {},
): void {
  const { pinned = false, extraRef } = options
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss

  useEffect(() => {
    if (!open) return
    const dismiss = (): void => dismissRef.current()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      dismiss()
    }
    document.addEventListener('keydown', onKeyDown)

    if (pinned) {
      // 钉住：按下这一路完全不订阅，连 `pressListeners` 都不进，iframe 的转报
      // 自然也到不了这里。
      return () => {
        document.removeEventListener('keydown', onKeyDown)
      }
    }

    const inside = (target: Node | null): boolean =>
      ref.current?.contains(target) === true || extraRef?.current?.contains(target) === true
    const onPointerDown = (event: PointerEvent): void => {
      if (inside(event.target as Node | null)) return
      if (insideModalDialog(event.target)) return
      dismiss()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    pressListeners.add(dismiss)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
      pressListeners.delete(dismiss)
    }
  }, [open, ref, pinned, extraRef])
}
