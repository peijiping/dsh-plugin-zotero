/**
 * PDF 的文字是彼此独立的绝对定位 span。鼠标快速跨过文字落到空白处时，
 * Chromium 会把选区停在上一次命中的 span；按最近文字的位置补齐拖选终点。
 * 文字内部、双击选词和键盘选择仍交给浏览器。
 */
export function followPdfTextSelection(container: HTMLElement): () => void {
  const document = container.ownerDocument
  const view = document.defaultView
  if (view === null) return () => {}
  let dragging = false
  let point: { x: number; y: number } | null = null
  let frame: number | null = null
  let anchor: { node: Node; offset: number } | null = null

  function update(): void {
    const selection = document.getSelection()
    if (!dragging || point === null || selection === null) return
    if (anchor === null) {
      if (selection.anchorNode === null) return
      const element = selection.anchorNode.parentElement
      if (element?.closest('.textLayer') == null || !container.contains(element)) return
      anchor = { node: selection.anchorNode, offset: selection.anchorOffset }
    }
    if (!anchor.node.isConnected) return

    // 先找最近的页，再找页内最近的文字，避免跨页时扫描整份文档的字形。
    const layer = nearest(container.querySelectorAll<HTMLElement>('.textLayer'), point)
    if (layer === null) return
    const spans = layer.querySelectorAll<HTMLElement>('span:not(.markedContent):not(.dsh-zotero-pdf-eol):not([role="img"])')
    let span = nearest(spans, point)
    if (span === null) return
    let rect = span.getBoundingClientRect()
    if (point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom) return

    // 一行常被 PDF 拆成多个字体/词片段。拖到行下方应到整行末尾，不能只到某个词。
    // 只合并相邻片段，保留双栏之间的空隙。
    if (point.y > rect.bottom || point.y < rect.top) {
      const middle = (rect.top + rect.bottom) / 2
      const line = Array.from(spans, (element) => ({ element, rect: element.getBoundingClientRect() }))
        .filter((item) => item.rect.width > 0 && item.rect.top <= middle && item.rect.bottom >= middle)
        .sort((a, b) => a.rect.left - b.rect.left)
      const direction = point.y > rect.bottom ? 1 : -1
      let index = line.findIndex((item) => item.element === span)
      while (index >= 0) {
        const next = line[index + direction]
        if (next === undefined) break
        const gap = direction > 0 ? next.rect.left - rect.right : rect.left - next.rect.right
        if (gap > Math.max(rect.height, next.rect.height) * 2) break
        span = next.element
        rect = next.rect
        index += direction
      }
    }

    const atEnd = point.y > rect.bottom || (point.y >= rect.top && point.x > rect.right)
    // 直接用文本端点，滚动时目标字形可能已经离开屏幕，不能依赖屏幕命中 API。
    const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode() as Text | null
    if (node === null) return
    if (atEnd) {
      let next = walker.nextNode() as Text | null
      while (next !== null) {
        node = next
        next = walker.nextNode() as Text | null
      }
    }
    // 保留最初按下处作为锚点，反向拖回和跨页选择也沿用原生 Range。
    selection.setBaseAndExtent(anchor.node, anchor.offset, node, atEnd ? node.length : 0)
  }

  function schedule(): void {
    if (!dragging || frame !== null) return
    frame = view!.requestAnimationFrame(() => {
      frame = null
      update()
      // 原生自动滚动会持续改写选区，鼠标停在视口外时也要持续跟随。
      const rect = container.getBoundingClientRect()
      if (point !== null && (point.y < rect.top || point.y > rect.bottom || point.x < rect.left || point.x > rect.right)) schedule()
    })
  }

  function down(event: MouseEvent): void {
    const element = event.target instanceof Element ? event.target : null
    dragging = event.button === 0 && event.detail === 1 && !event.shiftKey
      && !event.ctrlKey && !event.metaKey && !event.altKey
      && element?.closest('.textLayer span:not(.dsh-zotero-pdf-eol)') != null
      && element.closest('a, button, input, textarea') === null
    anchor = null
    point = { x: event.clientX, y: event.clientY }
    schedule()
  }

  function move(event: MouseEvent): void {
    if ((event.buttons & 1) === 0) {
      stop()
      return
    }
    point = { x: event.clientX, y: event.clientY }
    schedule()
  }

  function up(event: MouseEvent): void {
    if (dragging) {
      if (frame !== null) view!.cancelAnimationFrame(frame)
      point = { x: event.clientX, y: event.clientY }
      // 在阅读器的 mouseup 保存选区、显示浮条之前补齐最后一个位置。
      update()
    }
    stop()
  }

  function stop(): void {
    dragging = false
    anchor = null
    point = null
    if (frame !== null) view!.cancelAnimationFrame(frame)
    frame = null
  }

  container.addEventListener('mousedown', down)
  document.addEventListener('mousemove', move)
  document.addEventListener('mouseup', up, true)
  container.addEventListener('scroll', schedule, { passive: true })
  view.addEventListener('blur', stop)
  return () => {
    stop()
    container.removeEventListener('mousedown', down)
    document.removeEventListener('mousemove', move)
    document.removeEventListener('mouseup', up, true)
    container.removeEventListener('scroll', schedule)
    view.removeEventListener('blur', stop)
  }
}

function nearest(elements: NodeListOf<HTMLElement>, point: { x: number; y: number }): HTMLElement | null {
  let result: HTMLElement | null = null
  let distance = Infinity
  for (const element of elements) {
    if (element.textContent?.trim() === '') continue
    const rect = element.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) continue
    const dx = Math.max(rect.left - point.x, 0, point.x - rect.right)
    const dy = Math.max(rect.top - point.y, 0, point.y - rect.bottom)
    const next = dx * dx + dy * dy
    if (next < distance) {
      result = element
      distance = next
    }
  }
  return result
}
