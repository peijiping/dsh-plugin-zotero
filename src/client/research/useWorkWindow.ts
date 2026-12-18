import { useLayoutEffect, useRef, type RefObject } from 'react'

type Box = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

/** 宿主 Modal 负责遮罩、焦点与关闭。只在矩阵或精读卡片详情挂载时接管窗口几何。 */
export function useWorkWindow(desk: RefObject<HTMLElement>, inactive: boolean) {
  const saved = useRef<Box>()
  useLayoutEffect(() => {
    if (inactive) return
    const dialog = desk.current?.closest<HTMLElement>('.zp-work-modal[role=dialog]')
    const header = dialog?.querySelector('h2')?.parentElement
    if (!dialog || !header || header.closest('.zp-work')) return

    // 首次拖动前沿用宿主的居中布局。还原或视口缩小时保证整个窗口可见。
    const place = (box: Box) => {
      const width = Math.min(box.width, window.innerWidth)
      const height = Math.min(box.height, window.innerHeight)
      const left = clamp(box.left, 0, window.innerWidth - width)
      const top = clamp(box.top, 0, window.innerHeight - height)
      dialog.classList.add('zm-positioned')
      Object.assign(dialog.style, {
        left: left + 'px',
        top: top + 'px',
        width: width + 'px',
        height: height + 'px',
      })
      return { left, top, width, height }
    }
    const restore = () => {
      if (saved.current) place(saved.current)
    }
    restore()
    const controller = new AbortController()
    const { signal } = controller
    window.addEventListener('resize', restore, { signal })

    const bind = (handle: HTMLElement, edge: string) => {
      let start: { x: number; y: number; rect: DOMRect } | undefined
      handle.addEventListener('pointerdown', (e) => {
        if (!e.isPrimary || e.button !== 0 || (e.target as Element).closest('button')) return
        e.preventDefault()
        handle.setPointerCapture(e.pointerId)
        start = { x: e.clientX, y: e.clientY, rect: dialog.getBoundingClientRect() }
      }, { signal })
      handle.addEventListener('pointermove', (e) => {
        if (!start || !handle.hasPointerCapture(e.pointerId)) return
        const { rect } = start
        const dx = e.clientX - start.x
        const dy = e.clientY - start.y
        if (!edge) {
          saved.current = place({
            left: rect.left + dx,
            top: rect.top + dy,
            width: rect.width,
            height: rect.height,
          })
          return
        }
        // 缩放时固定对边，小视口下也允许在当前可用空间内操作。
        const minW = Math.min(520, rect.width)
        const minH = Math.min(360, rect.height)
        const left = edge.includes('w') ? clamp(rect.left + dx, 0, rect.right - minW) : rect.left
        const top = edge.includes('n') ? clamp(rect.top + dy, 0, rect.bottom - minH) : rect.top
        const right = edge.includes('e') ? clamp(rect.right + dx, left + minW, window.innerWidth) : rect.right
        const bottom = edge.includes('s') ? clamp(rect.bottom + dy, top + minH, window.innerHeight) : rect.bottom
        saved.current = place({ left, top, width: right - left, height: bottom - top })
      }, { signal })
      handle.addEventListener('lostpointercapture', () => { start = undefined }, { signal })
    }

    header.classList.add('zm-titlebar')
    header.setAttribute('data-window-drag-exclude', '')
    bind(header, '')
    const handles = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map((edge) => {
      const handle = document.createElement('div')
      handle.className = 'zm-resize zm-' + edge
      handle.style.cursor = edge + '-resize'
      handle.setAttribute('aria-hidden', 'true')
      handle.setAttribute('data-window-drag-exclude', '')
      dialog.append(handle)
      bind(handle, edge)
      return handle
    })
    return () => {
      controller.abort()
      handles.forEach((handle) => handle.remove())
      header.classList.remove('zm-titlebar')
      header.removeAttribute('data-window-drag-exclude')
      dialog.classList.remove('zm-positioned')
      for (const key of ['left', 'top', 'width', 'height']) dialog.style.removeProperty(key)
    }
  }, [desk, inactive])
}
