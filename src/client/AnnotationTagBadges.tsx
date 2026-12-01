import type { ReactElement } from 'react'
import type { ZoteroAnnotation } from '../zotero/types'
import { annotationTagNames } from './annotationTagsText'
import type { Translate } from './locales'

/** 插入选择窗口中的只读标签；span 可放在勾选行的 label 内。 */
export function AnnotationTagBadges({ t, annotation }: {
  t: Translate
  annotation: ZoteroAnnotation
}): ReactElement | null {
  const tags = annotationTagNames(annotation)
  if (tags.length === 0) return null
  return <span aria-label={t('annotation.tags')} style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
    <span style={{ fontSize: 11, opacity: 0.65 }}>{t('annotation.tags')}:</span>
    {tags.map(tag => <span key={tag} style={{
      padding: '0 6px', borderRadius: 4, fontSize: 11, lineHeight: 1.7,
      border: '1px solid rgba(127,127,127,0.25)', background: 'rgba(127,127,127,0.08)',
      maxWidth: '100%', overflowWrap: 'anywhere',
    }}>{tag}</span>)}
  </span>
}
