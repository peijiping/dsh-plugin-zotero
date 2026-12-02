/**
 * PDF 的文字是彼此独立的绝对定位 span。鼠标快速跨过文字落到空白处时，
 * Chromium 会把选区停在上一次命中的 span；按最近文字的位置补齐拖选终点。
 * 空白处起拖时，将起点投影到最近文字行的对应字位；文字内部起拖、双击和键盘选择仍交给浏览器。
 */
interface Point { x: number; y: number }
interface Caret { node: Node; offset: number }

export function followPdfTextSelection(container: HTMLElement): () => void {
  const document = container.ownerDocument
  const view = document.defaultView
  if (view === null) return () => {}
  let dragging = false
  let point: Point | null = null
  let frame: number | null = null
  let anchor: Caret | null = null
  let blankStart: Point | null = null
  let moved = false

  function update(): void {
    const selection = document.getSelection()
    if (!dragging || point === null || selection === null) return
    if (blankStart !== null && !moved) {
      if (Math.hypot(point.x - blankStart.x, point.y - blankStart.y) < 4) return
      moved = true
    }
    if (anchor === null) {
      if (selection.anchorNode === null) return
      const element = selection.anchorNode.parentElement
      if (element?.closest('.textLayer') == null || !container.contains(element)) return
      anchor = { node: selection.anchorNode, offset: selection.anchorOffset }
    }
    if (!anchor.node.isConnected) return

    let span = textSpanAt(container, point, blankStart === null)
    if (span === null) return
    let rect = span.getBoundingClientRect()
    if (blankStart !== null) {
      const origin = anchor.node.parentElement?.getBoundingClientRect()
      const pastRow = origin !== undefined && (
        (point.y > rect.bottom && rect.top > origin.bottom)
        || (point.y < rect.top && rect.bottom < origin.top)
      )
      if (!pastRow) {
        const focus = caretAt(span, point)
        if (focus !== null) selection.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset)
        return
      }
      span = textSpanAt(container, point, true)
      if (span === null) return
      rect = span.getBoundingClientRect()
    } else if (point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom) {
      return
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
      if (blankStart !== null && moved && point !== null) {
        // 空白起拖取消了原生 mousedown，自动滚动也由这里接续。
        const rect = container.getBoundingClientRect()
        const speed = (value: number, low: number, high: number): number =>
          value < low ? -Math.min(24, (low - value) / 3) : value > high ? Math.min(24, (value - high) / 3) : 0
        container.scrollBy(speed(point.x, rect.left, rect.left + container.clientWidth), speed(point.y, rect.top, rect.top + container.clientHeight))
      }
      update()
      // 原生自动滚动会持续改写选区，鼠标停在视口外时也要持续跟随。
      const rect = container.getBoundingClientRect()
      if (point !== null && (point.y < rect.top || point.y > rect.bottom || point.x < rect.left || point.x > rect.right)) schedule()
    })
  }

  function down(event: MouseEvent): void {
    stop()
    const element = event.target instanceof Element ? event.target : null
    if (event.button !== 0 || event.detail !== 1 || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey
      || element === null || element.closest('a, button, input, textarea, select, [role="button"], [contenteditable="true"]') !== null) return
    if (element !== container && element.closest('.pdfViewer') === null) return
    const rect = container.getBoundingClientRect()
    // 保留滚动条拖动，不能将它误当成页边空白起拖。
    if (event.clientX >= rect.left + container.clientWidth || event.clientY >= rect.top + container.clientHeight) return
    point = { x: event.clientX, y: event.clientY }
    if (element.closest('.textLayer span:not(.markedContent):not(.dsh-zotero-pdf-eol):not([role="img"])') === null) {
      const span = textSpanAt(container, point, false)
      if (span === null) return
      anchor = caretAt(span, point)
      if (anchor === null) return
      blankStart = point
      // 先不选中附近文字；超过拖动阈值后再建立选区，单击空白仍只清除选区。
      event.preventDefault()
      document.getSelection()?.removeAllRanges()
    }
    dragging = true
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
    blankStart = null
    moved = false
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

function textSpanAt(container: HTMLElement, point: Point, lineEdge: boolean): HTMLElement | null {
  // 先找最近的页，再找页内最近的文字，避免跨页时扫描整份文档的字形。
  const layer = nearest(container.querySelectorAll<HTMLElement>('.textLayer'), point)
  if (layer === null) return null
  const spans = layer.querySelectorAll<HTMLElement>('span:not(.markedContent):not(.dsh-zotero-pdf-eol):not([role="img"])')
  let span = nearest(spans, point)
  if (span === null) return null
  let rect = span.getBoundingClientRect()
  // 终点落到行外时补齐整行；起点则保留鼠标横向位置，允许从行中间开始。
  if (point.y > rect.bottom || point.y < rect.top) {
    const middle = (rect.top + rect.bottom) / 2
    const line = Array.from(spans, (element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter((item) => item.rect.width > 0 && item.rect.top <= middle && item.rect.bottom >= middle)
      .sort((a, b) => a.rect.left - b.rect.left)
    if (!lineEdge) {
      // 小号数字的字框可能比正文略低；先归入同一行，再按横坐标选字位。
      let distance = Infinity
      for (const item of line) {
        const next = Math.max(item.rect.left - point.x, 0, point.x - item.rect.right)
        if (next < distance && item.element.textContent?.trim() !== '') {
          span = item.element
          distance = next
        }
      }
      return span
    }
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
  return span
}

/** 将空白处的横坐标投影到最近文字行，再取得精确的字符边界。 */
function caretAt(span: HTMLElement, point: Point): Caret | null {
  const document = span.ownerDocument
  const rect = span.getBoundingClientRect()
  const x = Math.max(rect.left + 0.1, Math.min(rect.right - 0.1, point.x))
  const range = document.caretRangeFromPoint?.(x, (rect.top + rect.bottom) / 2)
  if (range !== null && range !== undefined && range.startContainer.nodeType === Node.TEXT_NODE && span.contains(range.startContainer)) {
    return { node: range.startContainer, offset: range.startOffset }
  }
  // 最近文字可能在视口外；此时屏幕命中 API 返回 null，按真实字形边界定位。
  const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT)
  const character = document.createRange()
  const rtl = document.defaultView?.getComputedStyle(span).direction === 'rtl'
  let best: Caret | null = null
  let distance = Infinity
  let node = walker.nextNode() as Text | null
  while (node !== null) {
    let offset = 0
    for (const value of node.data) {
      const end = offset + value.length
      character.setStart(node, offset)
      character.setEnd(node, end)
      const box = character.getBoundingClientRect()
      if (box.width > 0 && box.height > 0) {
        for (const [edge, boundary] of [[box.left, rtl ? end : offset], [box.right, rtl ? offset : end]]) {
          const next = Math.abs(point.x - edge)
          if (next < distance) {
            best = { node, offset: boundary }
            distance = next
          }
        }
      }
      offset = end
    }
    node = walker.nextNode() as Text | null
  }
  return best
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
