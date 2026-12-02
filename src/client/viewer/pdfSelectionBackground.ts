/** 同一行的选区使用统一的上下边缘，避免不同字体、标点和数字的字框参差不齐。 */
interface Box {
  left: number
  top: number
  width: number
  height: number
}

function sameRow(reference: Box, box: Box): boolean {
  const overlap = Math.min(reference.top + reference.height, box.top + box.height) - Math.max(reference.top, box.top)
  const centers = Math.abs(reference.top + reference.height / 2 - box.top - box.height / 2)
  return overlap > Math.min(reference.height, box.height) / 4 && centers < reference.height / 2
}

export function alignSelectionBoxes(boxes: readonly Box[], lineBoxes: readonly Box[] = boxes): Box[] {
  const rows: { reference: Box; boxes: Box[] }[] = []
  // 先用正文的大字框确定行，避免小号标点或上标把相邻两行串起来。
  for (const box of [...lineBoxes].sort((a, b) => b.height - a.height)) {
    const row = rows.find(({ reference }) => sameRow(reference, box))
    if (row === undefined) rows.push({ reference: box, boxes: [box] })
    else row.boxes.push(box)
  }

  const result: Box[] = []
  for (const row of rows) {
    const fragments = row.boxes.sort((a, b) => a.left - b.left)
    const groups: Box[][] = []
    let right = -Infinity
    for (const box of fragments) {
      // 栏间或表格单元格的大空隙分开处理，不能铺成一整条背景。
      if (box.left - right > row.reference.height * 1.5) groups.push([])
      groups[groups.length - 1]!.push(box)
      right = Math.max(right, box.left + box.width)
    }
    for (const group of groups) {
      const top = Math.min(...group.map((box) => box.top))
      const bottom = Math.max(...group.map((box) => box.top + box.height))
      const left = group[0]!.left
      const right = Math.max(...group.map((box) => box.left + box.width))
      const selected = boxes.filter((box) => sameRow(row.reference, box) && box.left + box.width > left && box.left < right)
        .sort((a, b) => a.left - b.left)
      let merged: Box | undefined
      for (const box of selected) {
        if (merged !== undefined && box.left <= merged.left + merged.width + row.reference.height * 0.4) {
          merged.width = Math.max(merged.left + merged.width, box.left + box.width) - merged.left
        } else {
          merged = { left: box.left, top, width: box.width, height: bottom - top }
          result.push(merged)
        }
      }
    }
  }
  return result
}

/**
 * PDF.js 6 已用 SVG clipPath 绘制选区；只对齐它生成的矩形，不改变文本层和原生 Range。
 * 选区创建、清空、缩放和跨页的生命周期仍由 PDF.js 维护。
 */
export function alignPdfSelectionBackground(container: HTMLElement): () => void {
  const processed = new WeakMap<SVGPathElement, string>()
  const metrics = new WeakMap<Element, { width: number; height: number; boxes: Box[] }>()
  // PDF.js DrawLayer.#selectionChange 的矩形路径格式。不认识的路径保留原样。
  const rectangle = /M(\S+) (\S+) h(\S+) v(\S+) h-(\S+) Z/gu
  function sync(): void {
    for (const path of container.querySelectorAll<SVGPathElement>('.page .selection clipPath path')) {
      const data = path.getAttribute('d') ?? ''
      if (data === '' || processed.get(path) === data) continue
      const matches = Array.from(data.matchAll(rectangle))
      if (matches.length === 0 || matches.map((match) => match[0]).join(' ') !== data.trim()) continue
      const pageElement = path.closest('.page')
      const page = pageElement?.getBoundingClientRect()
      const layer = pageElement?.querySelector('.textLayer')
      if (page === undefined || layer == null || page.width === 0 || page.height === 0) continue
      const boxes = matches.map((match) => ({
        left: Number(match[1]) * page.width,
        top: Number(match[2]) * page.height,
        width: Number(match[3]) * page.width,
        height: Number(match[4]) * page.height,
      }))
      if (boxes.some((box) => !Object.values(box).every(Number.isFinite) || box.width <= 0 || box.height <= 0)) continue
      let lineMetrics = metrics.get(layer)
      if (lineMetrics === undefined || lineMetrics.width !== page.width || lineMetrics.height !== page.height) {
        const boxes: Box[] = []
        const range = container.ownerDocument.createRange()
        for (const span of layer.querySelectorAll('span:not(.markedContent):not(.dsh-zotero-pdf-eol):not([role="img"])')) {
          range.selectNodeContents(span)
          for (const rect of range.getClientRects()) {
            if (rect.width > 0 && rect.height > 0) {
              boxes.push({ left: rect.left - page.left, top: rect.top - page.top, width: rect.width, height: rect.height })
            }
          }
        }
        // 用整行的字体度量：即使只选中一个小号数字，背景也与正文等高。
        lineMetrics = { width: page.width, height: page.height, boxes }
        metrics.set(layer, lineMetrics)
      }
      const aligned = alignSelectionBoxes(boxes, lineMetrics.boxes.length > 0 ? lineMetrics.boxes : boxes).map((box) => {
        const x = box.left / page.width
        const y = box.top / page.height
        const width = box.width / page.width
        const height = box.height / page.height
        return `M${x} ${y} h${width} v${height} h-${width} Z`
      }).join(' ')
      if (aligned === '') continue
      // 忽略自己的属性修改，避免 MutationObserver 反复处理同一条路径。
      processed.set(path, aligned)
      if (aligned !== data) path.setAttribute('d', aligned)
    }
  }
  const observer = new MutationObserver(sync)
  observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ['d'] })
  sync()
  return () => observer.disconnect()
}
