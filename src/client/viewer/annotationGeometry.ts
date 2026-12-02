import type { PageViewport } from 'pdfjs-dist'
import type { ZoteroAnnotation } from '../../zotero/types'
import { viewportBox, type ViewportBox } from './geometry'

/** HTML 文字框坐标 → PDF → viewport；绕矩形中心旋转，兼容页面旋转及 CropBox。 */
export function textGeometry(annotation: ZoteroAnnotation, viewport: PageViewport) {
  const position = annotation.position
  const rect = position?.rects[0]
  if (!rect) return null
  const width = Math.abs(rect[2] - rect[0])
  const height = Math.abs(rect[3] - rect[1])
  const angle = (position?.rotation ?? 0) * Math.PI / 180
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const cx = (rect[0] + rect[2]) / 2
  const cy = (rect[1] + rect[3]) / 2
  const point = (x: number, y: number): number[] => {
    const dx = x - width / 2
    const dy = height / 2 - y
    return viewport.convertToViewportPoint(cx + dx * cos - dy * sin, cy + dx * sin + dy * cos)
  }
  const origin = point(0, 0)
  const x = point(1, 0)
  const y = point(0, 1)
  const matrix = [x[0]! - origin[0]!, x[1]! - origin[1]!,
    y[0]! - origin[0]!, y[1]! - origin[1]!, origin[0]!, origin[1]!]
  const corners = [origin, point(width, 0), point(width, height), point(0, height)]
  const xs = corners.map(p => p[0]!)
  const ys = corners.map(p => p[1]!)
  return { width, height, matrix, box: {
    left: Math.min(...xs), top: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys),
  } }
}

export function inkPoints(annotation: ZoteroAnnotation, viewport: PageViewport): number[][][] {
  return (annotation.position?.paths ?? []).map(path => {
    const points: number[][] = []
    for (let i = 0; i < path.length; i += 2) {
      points.push(viewport.convertToViewportPoint(path[i]!, path[i + 1]!))
    }
    return points
  })
}

export function annotationBoxes(annotation: ZoteroAnnotation, viewport: PageViewport): ViewportBox[] {
  if (annotation.type === 'text') {
    const text = textGeometry(annotation, viewport)
    return text ? [text.box] : []
  }
  if (annotation.type === 'ink') {
    const points = inkPoints(annotation, viewport).flat()
    if (!points.length) return []
    const pad = (annotation.position?.width ?? 1) * viewport.scale / 2
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    for (const [x, y] of points) {
      left = Math.min(left, x!); right = Math.max(right, x!)
      top = Math.min(top, y!); bottom = Math.max(bottom, y!)
    }
    return [{ left: left - pad, top: top - pad, width: right - left + 2 * pad, height: bottom - top + 2 * pad }]
  }
  return (annotation.position?.rects ?? []).map(rect => viewportBox(viewport, rect))
}

/** 墨迹仅命中实际笔画附近，避免空白包围框抢走其它注释的点击。 */
export function hitAnnotation(annotation: ZoteroAnnotation, viewport: PageViewport, x: number, y: number): boolean {
  if (annotation.type === 'ink') {
    const tolerance = Math.max(4, (annotation.position?.width ?? 1) * viewport.scale / 2)
    return inkPoints(annotation, viewport).some(points => points.some((end, i) => {
      const start = points[Math.max(0, i - 1)]!
      const dx = end[0]! - start[0]!, dy = end[1]! - start[1]!
      const t = dx || dy ? Math.max(0, Math.min(1,
        ((x - start[0]!) * dx + (y - start[1]!) * dy) / (dx * dx + dy * dy))) : 0
      return Math.hypot(x - start[0]! - t * dx, y - start[1]! - t * dy) <= tolerance
    }))
  }
  if (annotation.type === 'text') {
    const text = textGeometry(annotation, viewport)
    if (!text) return false
    const [a, b, c, d, e, f] = text.matrix as [number, number, number, number, number, number]
    const determinant = a * d - b * c
    if (!determinant) return false
    const u = (d * (x - e) - c * (y - f)) / determinant
    const v = (-b * (x - e) + a * (y - f)) / determinant
    return u >= 0 && u <= text.width && v >= 0 && v <= text.height
  }
  return annotationBoxes(annotation, viewport).some(box => x >= box.left && x <= box.left + box.width
    && y >= box.top && y <= box.top + box.height)
}
