import type { ZoteroAnnotation } from '../zotero/types'

/** 兼容早期引用快照中缺少 tags 的标注；只读展示不改变库中标签。 */
export function annotationTagNames(annotation: Pick<ZoteroAnnotation, 'tags'>): string[] {
  return [...new Set((annotation.tags ?? []).map(entry => entry.tag.trim()).filter(Boolean))]
}
