/** 跨页 Range 的外接框会包含整页容器；改用拖选终点所在页的实际文字框。 */
export function pdfSelectionAnchor(selection: Selection, range: Range): DOMRect {
  const pageOf = (node: Node): Element | null =>
    (node.nodeType === 1 ? node as Element : node.parentElement)?.closest('.page') ?? null
  const startPage = pageOf(range.startContainer)
  const endPage = pageOf(range.endContainer)
  if (startPage === endPage) return range.getBoundingClientRect()

  const backward = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset
  const page = backward ? startPage : endPage
  if (page === null) return range.getBoundingClientRect()
  const document = page.ownerDocument
  const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT)
  const fragment = document.createRange()
  let anchor: DOMRect | undefined
  let node: Node | null
  while ((node = walker.nextNode()) !== null) {
    if (!node.textContent?.trim() || !node.parentElement?.closest('.textLayer') || !range.intersectsNode(node)) continue
    const start = node === range.startContainer ? range.startOffset : 0
    const end = node === range.endContainer ? range.endOffset : node.textContent.length
    if (end <= start) continue
    fragment.setStart(node, start)
    fragment.setEnd(node, end)
    // 只测量文本节点，排除页面、文本层以及页间空白的布局框。
    const rects = Array.from(fragment.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0)
    if (rects.length === 0) continue
    anchor = backward ? rects[0] : rects[rects.length - 1]
    if (backward) break
  }
  return anchor ?? range.getBoundingClientRect()
}
