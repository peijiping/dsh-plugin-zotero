/**
 * 单页标注叠加层。
 *
 * Zotero 的 rect 是 PDF 用户空间（左下原点），`convertToViewportRectangle`
 * 负责处理缩放、旋转与 CropBox；这里只做归一化与按类型绘制。
 * 整层 `pointer-events: none`，点击命中由页面容器按坐标判断，避免抢走文本选区。
 */

import { Fragment, type ReactElement } from 'react'

import type { PageViewport } from 'pdfjs-dist'

import type { ZoteroAnnotation } from '../../zotero/types'
import { hasComment } from '../annotationComment'
import { annotationColor, tint } from '../annotationRuns'
import { AnnotationCommentIcon } from './AnnotationCommentIcon'
import { annotationBoxes, inkPoints, textGeometry } from './annotationGeometry'

/** 便签角标边长，与 12.5px 正文相称；压在首段高亮的左上角。 */
const BADGE_SIZE = 13

interface Props {
  annotations: ZoteroAnnotation[]
  viewport: PageViewport
  flashKey: string | null
}

export function AnnotationOverlay({ annotations, viewport, flashKey }: Props): ReactElement {
  return (
    <div className="dsh-zotero-pdf-overlay">
      {annotations.map((annotation) => {
        const color = annotationColor(annotation)
        const flash = annotation.key === flashKey ? ' dsh-zotero-ann-flash' : ''
        const boxes = annotationBoxes(annotation, viewport)
        if (annotation.type === 'ink') {
          return (
            <svg key={annotation.key} width={viewport.width} height={viewport.height}
              style={{ position: 'absolute', inset: 0, overflow: 'visible' }}>
              <g fill="none" stroke={color} strokeWidth={(annotation.position?.width ?? 1) * viewport.scale}
                strokeLinecap="round" strokeLinejoin="round">
                {inkPoints(annotation, viewport).map((points, index) => (
                  <polyline key={index} className={`dsh-zotero-ann${flash}`}
                    points={points.map(point => point.join(',')).join(' ')} />
                ))}
              </g>
            </svg>
          )
        }
        if (annotation.type === 'text') {
          const geometry = textGeometry(annotation, viewport)
          if (!geometry) return null
          return <div key={annotation.key} className={`dsh-zotero-ann${flash}`} style={{
            position: 'absolute', left: 0, top: 0, width: geometry.width, height: geometry.height,
            transform: `matrix(${geometry.matrix.join(',')})`, transformOrigin: '0 0',
            fontSize: annotation.position?.fontSize ?? 14, fontFamily: 'sans-serif',
            lineHeight: 1.2, color, whiteSpace: 'pre-wrap', overflowWrap: 'break-word',
            userSelect: 'none',
          }}>{annotation.comment}</div>
        }
        // 与 Zotero 一致：高亮 / 划线带评论时，在首段矩形左上角叠一个便签角标。
        const badge = hasComment(annotation.comment)
          && (annotation.type === 'highlight' || annotation.type === 'underline')
        return boxes.map((box, index) => {
          const key = `${annotation.key}-${index}`
          let mark: ReactElement
          if (annotation.type === 'underline') {
            mark = (
              <div
                className={`dsh-zotero-ann${flash}`}
                style={{
                  position: 'absolute',
                  left: box.left,
                  top: box.top + Math.max(box.height - 2, 0),
                  width: box.width,
                  height: 2,
                  background: color,
                  borderRadius: 1,
                }}
              />
            )
          } else if (annotation.type === 'highlight') {
            mark = (
              <div
                className={`dsh-zotero-ann${flash}`}
                style={{
                  position: 'absolute',
                  left: box.left,
                  top: box.top,
                  width: box.width,
                  height: box.height,
                  background: tint(color),
                  mixBlendMode: 'multiply',
                  borderRadius: 1,
                }}
              />
            )
          } else if (annotation.type === 'image') {
            mark = (
              <div
                className={`dsh-zotero-ann${flash}`}
                style={{
                  position: 'absolute',
                  left: box.left,
                  top: box.top,
                  width: box.width,
                  height: box.height,
                  border: `${2 * viewport.scale}px solid ${color}`,
                  boxSizing: 'border-box',
                }}
              />
            )
          } else {
            // note：使用 Zotero 风格的折角便签，大小跟随原始矩形和页面缩放。
            mark = (
              <div
                className={`dsh-zotero-ann${flash}`}
                style={{
                  position: 'absolute',
                  left: box.left,
                  top: box.top,
                  width: box.width,
                  height: box.height,
                  display: 'flex',
                  alignItems: 'center',
                }}
              >
                <AnnotationCommentIcon color={color} size={Math.min(box.width, box.height)} />
              </div>
            )
          }
          return (
            <Fragment key={key}>
              {mark}
              {badge && index === 0 && (
                <div
                  className="dsh-zotero-ann-badge"
                  style={{
                    position: 'absolute',
                    left: box.left - 3,
                    top: box.top - 9,
                    pointerEvents: 'none',
                  }}
                >
                  <AnnotationCommentIcon color={color} size={BADGE_SIZE} />
                </div>
              )}
            </Fragment>
          )
        })
      })}
    </div>
  )
}
