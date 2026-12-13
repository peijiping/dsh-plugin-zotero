/**
 * 插件共用视觉样式。低饱和蓝用于操作与选中态，中性描边用于普通控件。
 * 配色跟随宿主 color-scheme，样式只作用于本插件的组件与浮层。
 */

import type { CSSProperties } from 'react'

import type { ZoteroChildKind } from '../zotero/types'

/** 界面字体；保留正文、代码和 PDF 各自显式声明的字体。 */
export const UI_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'

/** 共享配色：浮层也直接引用，避免 portal 丢失父容器的主题变量。 */
export const UI_COLORS = {
  text: 'var(--dsw-alias-label-primary, CanvasText)',
  muted: 'light-dark(#647084, #a8b5c8)',
  icon: 'light-dark(#6f7f96, #a6b5ca)',
  surface: 'var(--dsw-alias-background-primary, Canvas)',
  subtle: 'light-dark(#f7f8fa, #263243)',
  border: 'light-dark(#dce2ea, #465269)',
  divider: 'light-dark(#e7ebf0, #354155)',
  hover: 'light-dark(#f0f3f8, #2a374c)',
  selected: 'light-dark(#eef3fc, #2b3b55)',
  selectedBorder: 'light-dark(#b9cbed, #607cae)',
  focus: 'light-dark(#7796d4, #a1bbef)',
  shadow: '0 8px 24px light-dark(rgba(38,52,75,.14), rgba(0,0,0,.32))',
} as const

/** 强调文字跟随主题；实心按钮另用固定蓝色，保证白字对比度。 */
export const ACCENT = 'light-dark(#4268bc, #9bb8f3)'
export const BRAND_BLUE = '#4268bc'

/** 保留图标类别的颜色含义，统一为低饱和色。 */
export const TREE_BLUE = ACCENT
export const TREE_GREEN = 'light-dark(#397f68, #91cfba)'
export const TREE_ORANGE = 'light-dark(#96702f, #d8b775)'
export const TREE_RED = 'light-dark(#ad5a61, #e5a2aa)'
export const TREE_PURPLE = 'light-dark(#7a65a4, #bca9df)'
export const TREE_GRAY = UI_COLORS.icon

/**
 * 期刊标签胶囊的固定配色（对齐 Zotero Style 列，不读它的自定义配置）。
 *
 * 色值只在这里出现：IF / SCI 用紫，中科院按区着色（1 区红、2/4 区橙、3 区绿），
 * EI / 北核 / 科核 这三项收录标记用橙红，贴近 Zotero Style 列。
 * 深浅主题都给可读的文字色，底色用低透明度的同色，不铺大面积实色。
 */
export type JournalChipTone = 'if' | 'sci' | 'cas1' | 'cas2' | 'cas3' | 'cas4' | 'cas' | 'core' | 'extra'

const JOURNAL_TONES: Record<JournalChipTone, readonly [string, string]> = {
  if: ['light-dark(#6f45bd, #c9a9ff)', 'light-dark(rgba(138,99,232,0.13), rgba(138,99,232,0.22))'],
  sci: ['light-dark(#6f45bd, #c9a9ff)', 'light-dark(rgba(138,99,232,0.13), rgba(138,99,232,0.22))'],
  cas1: ['light-dark(#c0392b, #ff9992)', 'light-dark(rgba(220,90,85,0.14), rgba(220,90,85,0.24))'],
  cas2: ['light-dark(#b9691e, #f0b172)', 'light-dark(rgba(224,135,47,0.16), rgba(224,135,47,0.24))'],
  cas3: ['light-dark(#237a4b, #79d3a1)', 'light-dark(rgba(47,158,99,0.14), rgba(47,158,99,0.24))'],
  cas4: ['light-dark(#a86118, #e8b26c)', 'light-dark(rgba(224,135,47,0.18), rgba(224,135,47,0.26))'],
  cas: ['light-dark(#237a4b, #79d3a1)', 'light-dark(rgba(47,158,99,0.14), rgba(47,158,99,0.24))'],
  core: ['light-dark(#b0441f, #f6a184)', 'light-dark(rgba(208,88,48,0.15), rgba(208,88,48,0.25))'],
  // 校内目录 / 其他收录：中性蓝灰，不与 IF / 分区 / 核心收录抢色。
  extra: ['light-dark(#3e6487, #a9c8e8)', 'light-dark(rgba(80,120,160,0.12), rgba(80,120,160,0.22))'],
}

/** 中科院分区 → 配色档；`医学4区` / `2区Top` / `四区` 都能认。 */
export function journalCasTone(value: string): JournalChipTone {
  const match = /([1-4一二三四])\s*区/iu.exec(value)
  const digit = match?.[1] ?? ''
  const n = '一二三四'.indexOf(digit)
  const level = n >= 0 ? n + 1 : Number(digit)
  return level >= 1 && level <= 4 ? (`cas${String(level)}` as JournalChipTone) : 'cas'
}

/** 一枚彩色胶囊；`compact` 供列表行用（更小、更窄）。 */
export function journalChipStyle(tone: JournalChipTone, compact = false): CSSProperties {
  const [color, background] = JOURNAL_TONES[tone]
  return {
    display: 'inline-flex',
    alignItems: 'center',
    gap: compact ? 3 : 4,
    padding: compact ? '0px 4px' : '1px 6px',
    border: 'none',
    borderRadius: 3,
    color,
    background,
    fontSize: compact ? 10.5 : 12,
    lineHeight: compact ? 1.55 : 1.5,
    whiteSpace: 'nowrap',
  }
}

/** 标题沿用竖条结构，统一为同一支强调色。 */
export const TITLE_BAR_GRADIENT = `linear-gradient(${ACCENT}, ${ACCENT})`

/**
 * 普通按钮的常态配色：中性浅底与细描边，选中时使用蓝色。
 *
 * 用内联样式而非 CSS 类覆盖宿主 Button 的默认 background/border（内联优先级
 * 更高）；hover 等伪类交给 {@link THEME_CSS} 的 `.dsh-zp-soft-btn` 规则。
 * 文字取宿主主题变量，深浅色都可读；主色只体现在底、框、图标上。
 */
export const SOFT_BUTTON_STYLE: CSSProperties = {
  color: 'var(--dsw-alias-label-primary, CanvasText)',
  background: UI_COLORS.subtle,
  border: `1px solid ${UI_COLORS.border}`,
  boxShadow: 'none',
  boxSizing: 'border-box',
  fontFamily: UI_FONT,
  fontWeight: 500,
  borderRadius: 6,
}

/** 选中 / 激活态：同一套描边，底色与边框加深。 */
export const SOFT_BUTTON_ACTIVE_STYLE: CSSProperties = {
  ...SOFT_BUTTON_STYLE,
  background: UI_COLORS.selected,
  border: `1px solid ${UI_COLORS.selectedBorder}`,
}

/** 所有「浅底 + 描边」按钮共用的 class（primary 实心主操作不加）。 */
export const SOFT_BUTTON_CLASS = 'dsh-zp-soft-btn'

/**
 * 中性灰按钮：选区浮条上的「复制 / 翻译」用。
 *
 * 与蓝色的标注类按钮（高亮 / 划线 / 评论）刻意分开——它们是工具动作，不是写标注，
 * 铺一层灰底就能和旁边那排「会改文档」的按钮拉开层次。
 */
export const NEUTRAL_BUTTON_STYLE: CSSProperties = {
  color: 'var(--dsw-alias-label-primary, CanvasText)',
  background: UI_COLORS.subtle,
  border: `1px solid ${UI_COLORS.border}`,
  boxShadow: 'none',
  boxSizing: 'border-box',
  fontFamily: UI_FONT,
  fontWeight: 500,
  borderRadius: 6,
}

/** 中性灰按钮的专属 class，供 THEME_CSS 写 hover / active（内联 style 写不了伪类）。 */
export const NEUTRAL_BUTTON_CLASS = 'dsh-zp-neutral-btn'
/**
 * 「使用帮助」按钮：实心蓝底 + 白字，刻意比旁边的浅底描边按钮醒目。
 *
 * 蓝底是固定的品牌色、白字压在上面深浅主题都够对比，不需要 light-dark()。
 * hover / active 的加深写在 {@link THEME_CSS}（内联 style 写不了伪类）。
 */
export const HELP_PRIMARY_STYLE: CSSProperties = {
  color: '#ffffff',
  background: BRAND_BLUE,
  border: `1px solid ${BRAND_BLUE}`,
  boxShadow: 'none',
  boxSizing: 'border-box',
  fontFamily: UI_FONT,
  fontWeight: 500,
  borderRadius: 6,
  whiteSpace: 'nowrap',
}
/** 实心主操作与帮助按钮共用配色，不改变宿主的尺寸、交互和禁用逻辑。 */
export const PRIMARY_BUTTON_STYLE: CSSProperties = HELP_PRIMARY_STYLE
export const PRIMARY_BUTTON_CLASS = 'dsh-zp-primary-btn'
/** 帮助按钮的专属 class，供 THEME_CSS 写 hover / active（!important 盖住宿主 primary 默认态）。 */
export const HELP_BUTTON_CLASS = 'dsh-zp-help-btn'
/** 标题外壳 class；文字色与渐变竖条写在 CSS 里（要做 light/dark 渐进增强）。 */
export const SECTION_TITLE_CLASS = 'dsh-zp-title'

/** 插入方式菜单的菜单项 class：hover / 键盘聚焦态写在 {@link THEME_CSS}（内联 style 写不了伪类）。 */
export const MENU_ITEM_CLASS = 'dsh-zp-menu-item'

/** 信息浮层里区块标题行最右的折叠箭头：hover / active 底色写在 {@link THEME_CSS}。 */
export const SECTION_TOGGLE_CLASS = 'dsh-zp-section-toggle'

/** 按钮 class：选中 / 激活态多挂 `is-active`，hover 时底色加深得更多。 */
export function softButtonClass(active = false): string {
  return active ? `${SOFT_BUTTON_CLASS} is-active` : SOFT_BUTTON_CLASS
}

/** 标签与模式开关共用蓝灰选中态，保留原有开关行为。 */
export const TAG_IDLE_STYLE: CSSProperties = {
  color: 'var(--dsw-alias-label-primary, CanvasText)',
  background: 'transparent',
  border: `1px solid ${UI_COLORS.border}`,
  boxSizing: 'border-box',
  fontFamily: UI_FONT,
  fontWeight: 500,
  borderRadius: 6,
}

/** 浅蓝底与强调文字，深浅主题下都保持可读。 */
export const TAG_SELECTED_STYLE: CSSProperties = {
  color: ACCENT,
  background: UI_COLORS.selected,
  border: `1px solid ${UI_COLORS.selectedBorder}`,
  boxSizing: 'border-box',
  fontFamily: UI_FONT,
  fontWeight: 500,
  borderRadius: 6,
}

/**
 * 「全部 / 任一」这类模式开关的选中态：与全站按钮同族（浅蓝底 + 蓝描边），
 * 只把底色加深一档，不用实心色，也不改文字色。
 */
export const MODE_BUTTON_ACTIVE_STYLE: CSSProperties = {
  ...SOFT_BUTTON_ACTIVE_STYLE,
  background: UI_COLORS.selected,
  border: `1px solid ${UI_COLORS.selectedBorder}`,
}

export const TAG_BUTTON_CLASS = 'dsh-zp-tag'

/** 选中态多挂 `is-selected`，CSS 只负责 hover / active。 */
export function tagButtonClass(selected = false): string {
  return selected ? `${TAG_BUTTON_CLASS} is-selected` : TAG_BUTTON_CLASS
}

/**
 * 条目类型图标的 class：配色向 Zotero 7 的 item-type 图标靠拢。
 *
 * Zotero 的普通条目是白纸 + 近黑的灰线（#444444），只有书（#4072E5 蓝）、
 * 笔记（#FAA700 黄）、附件（#DB2C3A 红）带特征色。这里沿用这四支色，
 * 但仍用自己的单线描边画法：不复制官方 SVG、不铺纸面底色。
 * 已读态不用粉色，改去饱和 + 淡化，避免整列图标泛彩。
 */
export const ITEM_ICON_CLASS = 'dsh-zp-item-icon'

/** 只有这三个家族带 Zotero 特征色，其余一律墨色。 */
const ITEM_ICON_ACCENT_FAMILIES = new Set(['book', 'note', 'attachment'])

export function itemTypeIconClass(family: string, read = false): string {
  const parts = [ITEM_ICON_CLASS]
  if (ITEM_ICON_ACCENT_FAMILIES.has(family)) parts.push(`is-${family}`)
  if (read) parts.push('is-read')
  return parts.join(' ')
}

/**
 * 子项（附件 / 笔记）图标的 class：复用条目图标的墨色与 light/dark 处理，
 * 只多三类特征色。`file` 不进配色表，落回默认墨色。
 */
export function childKindIconClass(kind: ZoteroChildKind, read = false): string {
  const parts = [ITEM_ICON_CLASS, `is-${kind}`]
  if (read) parts.push('is-read')
  return parts.join(' ')
}

/** 全局主题样式：只在入口注入一次，portal / 浮层里的按钮同样生效。 */
export const THEME_CSS = `
.zp-ev {
  container: evidence / inline-size;
  scroll-padding-top: 88px;
}
.zp-ev :is(button,select,summary,input[type=checkbox]):not(:disabled) { cursor: pointer; }
.zp-ev :is(button,select,summary,input,textarea):focus-visible {
  outline: 2px solid ${ACCENT}; outline-offset: 2px;
}
.zp-ev :is(input,select,textarea) { max-width: 100%; box-sizing: border-box; }
.zp-ev summary { color: ${ACCENT}; font-size: 12px; padding-block: 4px; }
.zp-ev-filters, .zp-ev-actions {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 12px;
}
.zp-ev-filters > div { flex: 1 1 360px; min-width: 0; }
.zp-ev-search {
  display: flex; align-items: center; gap: 6px; color: ${UI_COLORS.muted};
  border: 1px solid ${UI_COLORS.border}; border-radius: 9px; padding-inline: 10px;
  flex: 1 1 280px; min-width: 0;
}
.zp-ev-search:focus-within { border-color: ${ACCENT}; box-shadow: 0 0 0 2px ${UI_COLORS.selected}; }
.zp-ev .zp-ev-search input {
  background: transparent; flex: 1; min-width: 0; color: ${UI_COLORS.text};
  padding: 6px 0; border: none; font: inherit; outline: none;
}
.zp-ev-result {
  display: grid; grid-template-columns: minmax(0,1fr); gap: 6px; width: 100%;
  font: inherit; color: inherit; text-align: left; white-space: normal;
  margin-top: 10px; padding: 14px; border-radius: 10px;
  border: 1px solid ${UI_COLORS.border}; background: ${UI_COLORS.surface};
}
.zp-ev-result:hover, .zp-ev-result:focus-visible {
  border-color: ${UI_COLORS.selectedBorder}; background: ${UI_COLORS.subtle};
}
.zp-ev-result:hover .zp-ev-title { color: ${ACCENT}; }
.zp-ev-title { display: block; font-size: 14px; line-height: 1.5; font-weight: 650; }
.zp-ev-line, .zp-ev-tag, button.zp-ev-tag > span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.zp-ev-tag, .zp-ev-status, .zp-ev-reset {
  max-width: 100%; border: 0; border-radius: 5px; background: ${UI_COLORS.subtle};
  color: ${UI_COLORS.muted}; font-size: 12px; line-height: 20px; padding: 1px 7px;
}
.zp-ev-tag { display: inline-block; max-width: min(100%, 18em); box-sizing: border-box; }
.zp-ev-reset, button.zp-ev-tag { padding: 3px 9px; color: ${UI_COLORS.text}; }
.zp-ev-reset { color: ${ACCENT}; background: transparent; }
.zp-ev-reset:hover, button.zp-ev-tag:hover { background: ${UI_COLORS.hover}; }
button.zp-ev-tag[aria-pressed=true] { color: white; background: ${BRAND_BLUE}; }
.zp-ev-status { color: light-dark(#885401,#ffce80); background: light-dark(#fff4da,#473921); }
.zp-ev-status[data-status=confirmed] { color: light-dark(#17664d,#98e2be); background: light-dark(#e5f6ee,#183e35); }
.zp-ev-status[data-status=rejected] { color: ${UI_COLORS.muted}; background: ${UI_COLORS.hover}; }
.zp-ev-excerpt, .zp-ev-quote {
  padding-left: 10px; border-left: 3px solid ${UI_COLORS.selectedBorder}; line-height: 1.8;
}
.zp-ev-excerpt { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.zp-ev-source { display: grid; gap: 5px; margin: 14px 0 6px; grid-template-columns: minmax(0,1fr); }
.zp-ev-quote {
  white-space: pre-wrap; background: ${UI_COLORS.selected}; border-color: ${ACCENT};
  padding: 10px 12px; border-radius: 0 7px 7px 0; overflow: auto; max-height: 30vh;
}
.zp-ev-actions { justify-content: space-between; padding-top: 12px; border-top: 1px solid ${UI_COLORS.divider}; }
.zp-ev fieldset label, .zp-ev-dialog label { font-weight: 600; }
.zp-ev fieldset textarea, .zp-ev-dialog :is(input,select) { margin-top: 4px !important; font-weight: 400 !important; }
.zp-ev fieldset textarea { resize: vertical; }
.zp-ev-dialog {
  width: min(440px, 92vw); max-height: 88vh; box-sizing: border-box; padding: 20px;
  margin: auto; background: ${UI_COLORS.surface}; color: ${UI_COLORS.text}; font: inherit;
  border: 1px solid ${UI_COLORS.border}; border-radius: 14px; box-shadow: ${UI_COLORS.shadow};
}
.zp-ev-dialog label { display: block; margin-bottom: 12px; }
.zp-ev-dialog::backdrop { background: rgba(15,23,42,.4); }
.zp-ev .zp-ev-danger { color: light-dark(#b33039,#ff9ba3) !important; }
@container evidence (max-width: 420px) {
  .zp-ev-result { padding: 10px; }
  .zp-ev-filters > div { gap: 6px !important; }
  .zp-ev-filters select { flex: 1 1 100px !important; }
  .zp-ev-header > span { display: none; }
  .zp-ev-header { justify-content: space-between; }
}
.dsh-zp-reader-layout {
  display: flex;
  container-type: inline-size;
  flex: 1;
  min-height: 0;
  min-width: 0;
}
.dsh-zp-reader-body { flex: 1; min-width: 0; }
.dsh-zp-reader-evidence {
  display: flex;
  width: clamp(320px, 40%, 490px);
  border-left: 1px solid ${UI_COLORS.border};
}
@container (max-width: 639px) {
  .dsh-zp-reader-body:has(+ .dsh-zp-reader-evidence) { display: none; }
  .dsh-zp-reader-evidence { width: 100%; border-left: 0; }
}
.dsh-zp-surface,
.dsh-zp-review-modal,
.dsh-zp-list-fulltext-modal,
.dsh-zotero-point-menu,
.dsh-zp-soft-btn,
.dsh-zp-neutral-btn,
.dsh-zp-primary-btn,
.dsh-zp-help-btn {
  font-family: ${UI_FONT};
}
:is(.dsh-zp-surface, .dsh-zp-review-modal, .dsh-zp-list-fulltext-modal) :is(button, input, select, textarea) {
  font-family: inherit;
}
:is(.dsh-zp-soft-btn, .dsh-zp-neutral-btn, .dsh-zp-tag, .dsh-zp-primary-btn, .dsh-zp-help-btn, .dsh-zp-section-toggle):focus-visible {
  outline: 2px solid ${UI_COLORS.focus};
  outline-offset: 2px;
}
.dsh-zp-menu-item:focus-visible {
  outline: 2px solid ${UI_COLORS.focus};
  outline-offset: -2px;
}
.dsh-zp-title-text { font-weight: 600; }
.dsh-zotero-point-menu [role="menu"] {
  border-color: ${UI_COLORS.border};
  border-radius: 8px;
  box-shadow: ${UI_COLORS.shadow};
}
.dsh-zotero-point-menu :is([role="menuitem"], [role="menuitemradio"]):is(:hover, :focus-visible) {
  background-color: ${UI_COLORS.selected};
  color: ${ACCENT};
}
@media (prefers-reduced-motion: reduce) {
  :is(.dsh-zp-soft-btn, .dsh-zp-neutral-btn, .dsh-zp-tag, .dsh-zp-primary-btn, .dsh-zp-help-btn) {
    transition: none;
  }
}

.dsh-zp-history-chip {
  margin: 0;
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  max-width: 100%;
  white-space: inherit;
  overflow-wrap: anywhere;
  text-align: inherit;
  color: var(--dsw-alias-link, LinkText);
  cursor: pointer;
}
.dsh-zp-history-chip > [data-ref-chip] {
  margin: 0;
  color: inherit;
}
.dsh-zp-history-chip:hover,
.dsh-zp-history-chip:focus-visible {
  text-decoration: underline dotted;
  text-underline-offset: 3px;
}
.dsh-zp-history-modal[role="dialog"] {
  width: min(720px, calc(100vw - 32px));
  max-width: calc(100vw - 32px);
}
.dsh-zp-history-actions {
  max-height: 24vh;
  overflow: auto;
}
.dsh-zp-digest-evidence-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
}
.dsh-zp-digest-evidence-actions > button {
  justify-content: flex-start;
  text-align: left;
}
.dsh-zp-answer-citation {
  color: var(--dsw-alias-link, LinkText);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.dsh-zp-review-modal[role="dialog"],
.dsh-zp-list-fulltext-modal[role="dialog"] {
  width: min(960px, calc(100vw - 32px));
  max-width: calc(100vw - 32px);
}
.dsh-zp-list-fulltext-select {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 44px;
  padding: 10px 12px;
  border: 1px solid ${UI_COLORS.border};
  border-radius: 8px;
  background-color: var(--dsw-alias-background-primary, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  font: inherit;
  font-family: ${UI_FONT};
  cursor: pointer;
  transition: border-color .15s, box-shadow .15s;
}
.dsh-zp-list-fulltext-select:hover {
  border-color: ${UI_COLORS.focus};
}
.dsh-zp-list-fulltext-select:focus-visible {
  outline: 2px solid ${UI_COLORS.focus};
  outline-offset: 2px;
}
.dsh-zp-review-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  width: 100%;
}
@media (max-width: 600px) {
  .dsh-zp-review-footer {
    flex-direction: column;
    align-items: stretch;
    gap: 12px;
  }
  .dsh-zp-review-footer > button {
    align-self: flex-end;
  }
}

.dsh-zp-soft-btn {
  transition: background-color 150ms ease, border-color 150ms ease;
}
.dsh-zp-soft-btn:hover:not(:disabled) {
  background-color: ${UI_COLORS.hover} !important;
  border-color: ${UI_COLORS.selectedBorder} !important;
}
.dsh-zp-soft-btn.is-active:hover:not(:disabled) {
  background-color: ${UI_COLORS.selected} !important;
}
.dsh-zp-soft-btn:active:not(:disabled) {
  background-color: ${UI_COLORS.selected} !important;
}
.dsh-zp-soft-btn.is-active:active:not(:disabled) {
  background-color: ${UI_COLORS.selected} !important;
}
.dsh-zp-soft-btn:disabled {
  opacity: 0.55 !important;
  cursor: default;
}
/* 中性灰按钮（复制 / 翻译）：hover / active 只加深灰底，不掺蓝。 */
.dsh-zp-neutral-btn {
  transition: background-color 150ms ease, border-color 150ms ease;
}
.dsh-zp-neutral-btn:hover:not(:disabled) {
  background-color: ${UI_COLORS.hover} !important;
  border-color: ${UI_COLORS.selectedBorder} !important;
}
.dsh-zp-neutral-btn:active:not(:disabled) {
  background-color: ${UI_COLORS.selected} !important;
}
/* 插入方式菜单项：默认透明底，hover 与键盘聚焦同一套底色，pointer 与 Tab 走哪个都看得见。
   底色必须写在 class 里而不是内联 style —— 内联会盖掉下面这两条伪类规则。 */
/* 区块标题行最右的折叠箭头：常态透明，hover / 聚焦铺一层中性灰。
   底色写在 class 里而不是内联 style —— 内联会盖掉伪类规则。 */
.dsh-zp-section-toggle {
  background-color: transparent;
  transition: background-color 120ms ease;
}
.dsh-zp-section-toggle:hover {
  background-color: ${UI_COLORS.hover};
}
.dsh-zp-section-toggle:active {
  background-color: ${UI_COLORS.selected};
}
.dsh-zp-menu-item {
  background-color: transparent;
}
.dsh-zp-menu-item:hover:not(:disabled),
.dsh-zp-menu-item:focus-visible {
  background-color: ${UI_COLORS.hover};
}
.dsh-zp-tag {
  transition: background-color 150ms ease, border-color 150ms ease;
}
.dsh-zp-tag:hover {
  background-color: ${UI_COLORS.hover} !important;
  border-color: ${UI_COLORS.selectedBorder} !important;
}
.dsh-zp-tag.is-selected:hover {
  background-color: ${UI_COLORS.selected} !important;
  border-color: ${UI_COLORS.selectedBorder} !important;
}
.dsh-zp-tag.is-selected:active {
  background-color: ${UI_COLORS.selected} !important;
}
/* 帮助按钮：宿主 primary 默认色可能不是这支蓝，用 !important 钉住实心蓝底与 hover/active 加深。 */
:is(.dsh-zp-help-btn, .dsh-zp-primary-btn),
:is(.dsh-zp-help-btn, .dsh-zp-primary-btn):hover:not(:disabled),
:is(.dsh-zp-help-btn, .dsh-zp-primary-btn):active:not(:disabled) {
  color: #ffffff !important;
}
:is(.dsh-zp-help-btn, .dsh-zp-primary-btn):hover:not(:disabled) {
  background-color: #3659a5 !important;
  border-color: #3659a5 !important;
}
:is(.dsh-zp-help-btn, .dsh-zp-primary-btn):active:not(:disabled) {
  background-color: #2f4f96 !important;
  border-color: #2f4f96 !important;
}
/* 条目类型图标：蓝灰色为主，书 / 笔记 / 附件保留类别特征色。
   先给宿主文字色兜底，再用 light-dark() 做深浅两套；老浏览器退成墨色。 */
.dsh-zp-item-icon {
  color: var(--dsw-alias-label-primary, #3b3b3b);
  color: ${UI_COLORS.icon};
  opacity: 0.95;
}
.dsh-zp-item-icon.is-book {
  color: ${ACCENT};
}
.dsh-zp-item-icon.is-note {
  color: ${TREE_ORANGE};
}
.dsh-zp-item-icon.is-attachment {
  color: ${TREE_RED};
}
/* 列表子项：与条目图标共用描边与主题色，只给 PDF / 快照 / 网页 / 笔记分支。 */
.dsh-zp-item-icon.is-pdf {
  color: ${TREE_RED};
}
.dsh-zp-item-icon.is-snapshot {
  color: ${ACCENT};
}
.dsh-zp-item-icon.is-webpage {
  color: ${TREE_GREEN};
}
.dsh-zp-item-icon.is-read {
  opacity: 0.5;
  filter: grayscale(1);
}
.dsh-zp-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  /* 保留原有竖条结构，统一文字与强调色。 */
  padding: 2px 0;
  font-weight: 600;
  letter-spacing: 0;
  /* 老浏览器 / 宿主未声明 color-scheme 时退回主题文字色，仍可读。 */
  color: var(--dsw-alias-label-primary, CanvasText);
  color: ${UI_COLORS.text};
}
.dsh-zp-title-bar {
  flex: 0 0 auto;
  width: 3px;
  height: 12px;
  border-radius: 2px;
  background-image: ${TITLE_BAR_GRADIENT};
}
.dsh-zp-title-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 页面级刷新按钮进行中：只转图标，文字与宽度都保持不变。SVG 默认绕左上角转，center 必须显式写。 */
.dsh-zp-refresh-spin {
  transform-origin: center;
  animation: dsh-zp-refresh-rotate 900ms linear infinite;
}
@keyframes dsh-zp-refresh-rotate {
  to { transform: rotate(360deg); }
}
`.trim()

const THEME_STYLE_ID = 'dsh-plugin-zotero-theme'

/** 幂等：插件重载 / 多会话只留一份 <style>。 */
export function installTheme(): void {
  if (typeof document === 'undefined') return
  const existing = document.getElementById(THEME_STYLE_ID)
  if (existing) {
    if (existing.textContent !== THEME_CSS) existing.textContent = THEME_CSS
    return
  }
  const style = document.createElement('style')
  style.id = THEME_STYLE_ID
  style.textContent = THEME_CSS
  document.head.appendChild(style)
}
