/**
 * 「添加到会话」的共享动作集。
 *
 * 主面板与条目 tab 都挂一份，行为必须一致：所有引用（包括划选摘录）都插 chip，
 * 输入框里只有胶囊，完整文本在提交时由 codec 展开；结果统一走 toast。
 * `inputActions` 缺失表示当前面板不在会话上下文。
 */

import { libraryOfItem } from './library'
import { useCallback } from 'react'

import type { ZoteroAnnotation, ZoteroCollection, ZoteroItemDetail, ZoteroNote } from '../zotero/types'
import {
  annotationChipLabel,
  excerptChipLabel,
  fulltextChipLabel,
  tagSetChipLabel,
  translationChipLabel,
} from './compose'
import type { InputActions, InsertOutcome } from './inline'
import type { Translate } from './locales'
import type { EvidenceLocation } from './evidence'
import type { AttachmentCitation } from './cite'
import { tpl } from './locales'
import { showToast } from './paneStore'
import type { ReferenceInsert, SessionsFace } from './reference'
import {
  annotationReference,
  collectionReference,
  excerptReference,
  attachmentFulltextReference,
  insertChip,
  MAX_EXCERPT_CHARS,
  MAX_TAG_REFERENCE,
  itemReference,
  noteReference,
  tagReference,
  tagSetReference,
  translationReference,
} from './reference'
import { insertShotToConversation } from './viewer/shot/inserter'
import type { ShotMeta } from './viewer/shot/types'

export interface InsertionActions {
  report(outcome: InsertOutcome): void
  insertReference(reference: ReferenceInsert): boolean
  /** 条目 / 独立笔记共用：按 `itemType` 决定插元数据引用还是笔记正文引用。 */
  insertItem(key: string, title: string, itemType?: string): void
  /** 一段划选摘录：插一枚自带原文的 chip，不再是灌进草稿的一大段纯文本。 */
  insertExcerpt(target: ZoteroItemDetail, quote: string, location?: EvidenceLocation): void
  /**
   * 一段全文：插一枚 `full:` chip，ref 只存 key + 范围表达式，正文提交时现取。
   *
   * `range` 由范围选择器产出（`all` / `c:` / `o:` / `h:` / `p:` 之一），
   * `scope` 是人读的范围标注，用作胶囊标签。
   */
  insertFulltext(source: AttachmentCitation, scope: string): void
  /** 一段划词翻译：原文与译文一起定格进 chip，提交时展开成对照文本。 */
  insertTranslation(target: ZoteroItemDetail, quote: string, translated: string, location?: EvidenceLocation): void
  insertAnnotation(target: ZoteroItemDetail, annotation: ZoteroAnnotation): void
  insertNote(target: ZoteroItemDetail, note: ZoteroNote): void
  /**
   * 一批笔记 / 标注汇总：按批插多枚 `annset:` chip，返回实际插入的枚数。
   *
   * 与 {@link insertItems} 同一套循环：每插一枚草稿版本就变，必须重新 capture；
   * 中途被挡住就停在已插入的那几枚，由调用方按「已插入 n/m 批」提示。
   */
  insertAnnotationSet(references: readonly ReferenceInsert[]): number
  insertCollection(collection: ZoteroCollection): void
  /** 选中几条插几个条目 chip（每条一个胶囊）；草稿中途变化就停在已插入的那条。 */
  insertItems(items: readonly { key: string; title: string; itemType?: string }[]): void
  /** 单个标签 chip。 */
  insertTag(name: string): void
  /** 多个标签合并成一个 chip；超过 {@link MAX_TAG_REFERENCE} 时提示并不插入。 */
  insertTagSet(names: readonly string[], mode: 'all' | 'any'): void
  /**
   * 一张截图：PNG 作为图片附件 + 一枚 `shot:` 出处 chip，一起进同一条消息。
   *
   * 返回失败态由调用方出 toast；这里不弹，避免与截图遮罩的状态提示重复。
   */
  insertShot(png: Blob, meta: ShotMeta): InsertOutcome
}

/**
 * 条目引用分派：独立笔记没有作者 / 年份 / 刊物这些元数据，`item:` 展开出来只剩一个
 * 标题壳，模型拿不到正文。改插 `note:<key>/<key>`，提交时 `noteCitation` 取回同一份
 * 详情里的 `notes` 并展开笔记全文。
 *
 * 详情接口对任何 note key 都把自身塞进 `notes`（见 `zotero/client.ts`），所以
 * 父 key = 子 key 的自引用恒成立，挂在父条目下的子笔记同样适用。
 */
export function itemRefFor(t: Translate, item: { key: string; title: string; itemType?: string }): ReferenceInsert {
  return item.itemType === 'note'
    ? noteReference(item.key, item.key, tpl(t('listInsert.noteLabel'), { name: item.title }))
    : itemReference(item.key, tpl(t('listInsert.infoLabel'), { name: item.title }))
}

export function useInsertion(
  t: Translate,
  sessions: SessionsFace,
  sessionId: string | undefined,
  inputActions: InputActions | undefined,
  /** 惰性取宿主 conversation 服务；apply 期服务未 ACTIVE，绝不能缓存实例。 */
  conversation?: () => unknown,
): InsertionActions {
  const report = useCallback((outcome: InsertOutcome): void => {
    switch (outcome) {
      case 'inserted': showToast(t('toast.inserted')); break
      case 'no-editor': showToast(t('error.noEditor')); break
      case 'draft-changed': showToast(t('error.draftChanged')); break
      case 'no-conversation': showToast(t('shot.noConversation')); break
      case 'attachment-rejected': showToast(t('shot.attachmentRejected')); break
      case 'model-no-image': showToast(t('shot.modelNoImage')); break
      case 'ref-too-long': showToast(t('shot.refTooLong')); break
    }
  }, [t])

  /** 插一个引用 chip：草稿里只留 key，完整文本在提交那一刻由引用源的 codec 现取。 */
  const insertReference = useCallback((reference: ReferenceInsert): boolean => {
    if (!inputActions) {
      report('no-editor')
      return false
    }
    const inserted = insertChip(sessions, sessionId, reference, inputActions.captureInsertion())
    report(inserted ? 'inserted' : 'draft-changed')
    return inserted
  }, [inputActions, report, sessionId, sessions])

  const insertItem = useCallback((key: string, title: string, itemType?: string): void => {
    insertReference(itemRefFor(t, { key, title, itemType }))
  }, [insertReference, t])

  /**
   * 批量引用选中条目。
   *
   * 每条单独 capture → insert：插完一个 chip 草稿版本就变了，复用第一次的 span
   * 会被宿主的 rev 校验挡掉。宿主每次插入都是同步落盘的编辑器事务，所以循环里
   * 连续 capture 拿到的始终是最新位置。
   */
  const insertItems = useCallback((items: readonly { key: string; title: string; itemType?: string }[]): void => {
    if (!inputActions) {
      report('no-editor')
      return
    }
    if (items.length === 0) {
      showToast(t('error.empty'))
      return
    }
    let inserted = 0
    for (const item of items) {
      if (!insertChip(sessions, sessionId, itemRefFor(t, item), inputActions.captureInsertion())) break
      inserted += 1
    }
    if (inserted === 0) {
      report('draft-changed')
      return
    }
    showToast(inserted === items.length
      ? tpl(t('toast.insertedItems'), { n: inserted })
      : tpl(t('error.partialInsert'), { n: inserted }))
  }, [inputActions, report, sessionId, sessions, t])

  const insertExcerpt = useCallback((target: ZoteroItemDetail, quote: string, location?: EvidenceLocation): void => {
    if (quote.trim() === '') {
      showToast(t('error.empty'))
      return
    }
    if (Array.from(quote).length > MAX_EXCERPT_CHARS) {
      showToast(tpl(t('error.excerptTooLong'), { n: MAX_EXCERPT_CHARS }))
      return
    }
    insertReference(excerptReference(
      target.key,
      target.title,
      quote,
      excerptChipLabel(t, quote),
      { ...location, library: target.library ?? libraryOfItem(target.key) },
    ))
  }, [insertReference, t])

  const insertFulltext = useCallback((source: AttachmentCitation, scope: string): void => {
    insertReference(attachmentFulltextReference(source, fulltextChipLabel(t, `${scope} · ${source.attachmentTitle}`)))
  }, [insertReference, t])

  /**
   * 插入一段「原文 + 译文」。
   *
   * 上限按两段合计算：ref 里存的是双份文本，单看原文会低估草稿体积。
   */
  const insertTranslation = useCallback((
    target: ZoteroItemDetail,
    quote: string,
    translated: string,
    location?: EvidenceLocation,
  ): void => {
    if (quote.trim() === '' || translated.trim() === '') {
      showToast(t('error.empty'))
      return
    }
    if (Array.from(quote).length + Array.from(translated).length > MAX_EXCERPT_CHARS) {
      showToast(tpl(t('error.excerptTooLong'), { n: MAX_EXCERPT_CHARS }))
      return
    }
    insertReference(translationReference(
      target.key,
      target.title,
      quote,
      translated,
      translationChipLabel(t, translated),
      { ...location, library: target.library ?? libraryOfItem(target.key) },
    ))
  }, [insertReference, t])

  const insertAnnotation = useCallback((
    target: ZoteroItemDetail,
    annotation: ZoteroAnnotation,
  ): void => {
    insertReference(annotationReference(target.key, annotation.key, annotationChipLabel(t, annotation), {
      library: target.library ?? libraryOfItem(target.key),
      attachmentKey: annotation.attachmentKey,
      page: annotation.position === null ? undefined : annotation.position.pageIndex + 1,
      pageLabel: annotation.pageLabel || undefined,
      quote: annotation.text.slice(0, 240) || undefined,
      snapshot: annotation.webPosition ?? undefined,
    }))
  }, [insertReference, t])

  const insertNote = useCallback((target: ZoteroItemDetail, note: ZoteroNote): void => {
    insertReference(noteReference(target.key, note.key, note.title))
  }, [insertReference])

  const insertAnnotationSet = useCallback((references: readonly ReferenceInsert[]): number => {
    if (!inputActions) {
      report('no-editor')
      return 0
    }
    if (references.length === 0) {
      showToast(t('error.empty'))
      return 0
    }
    let inserted = 0
    for (const reference of references) {
      if (!insertChip(sessions, sessionId, reference, inputActions.captureInsertion())) break
      inserted += 1
    }
    if (inserted === 0) report('draft-changed')
    return inserted
  }, [inputActions, report, sessionId, sessions, t])

  const insertCollection = useCallback((collection: ZoteroCollection): void => {
    insertReference(collectionReference(collection.key, collection.name))
  }, [insertReference])

  const insertTag = useCallback((name: string): void => {
    insertReference(tagReference(name))
  }, [insertReference])

  const insertTagSet = useCallback((names: readonly string[], mode: 'all' | 'any'): void => {
    const unique = [...new Set(names.filter((name) => name.trim() !== ''))]
    if (unique.length === 0) {
      showToast(t('error.empty'))
      return
    }
    if (unique.length > MAX_TAG_REFERENCE) {
      showToast(tpl(t('error.tooManyTags'), { n: MAX_TAG_REFERENCE }))
      return
    }
    if (unique.length === 1) {
      insertReference(tagReference(unique[0]))
      return
    }
    insertReference(tagSetReference(unique, mode, tagSetChipLabel(t, unique, mode)))
  }, [insertReference, t])

  const insertShot = useCallback((png: Blob, meta: ShotMeta): InsertOutcome =>
    insertShotToConversation({
      t,
      sessions,
      sessionId,
      inputActions,
      getConversation: conversation ?? (() => undefined),
    }, png, meta), [conversation, inputActions, sessionId, sessions, t])

  return {
    report,
    insertReference,
    insertItem,
    insertExcerpt,
    insertFulltext,
    insertTranslation,
    insertAnnotation,
    insertNote,
    insertAnnotationSet,
    insertCollection,
    insertItems,
    insertTag,
    insertTagSet,
    insertShot,
  }
}
