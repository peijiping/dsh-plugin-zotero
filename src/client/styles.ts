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
.zp-chat-add { color: var(--dsw-alias-link-primary, #4167bc); font:inherit; padding:4px 8px; border:1px solid currentColor; background:transparent; border-radius:5px; cursor:pointer }
.zp-chat-add:disabled { opacity:.55 }
.zp-chat-scope {flex:1 0 100%; min-width:0; padding:8px; border:1px solid #8292ac55; border-radius:7px; max-height:35vh; overflow:auto}
.zp-chat-grid {display:grid;grid-template-columns:3fr 2fr;gap:10px;margin:6px 0}
.zp-chat-grid>div { max-height:16vh;overflow:auto;min-width:0 }
.zp-chat-grid label { display:block;overflow-wrap:anywhere;margin:4px 0;font-size:12px }
.zp-chat-feed { font-size:12px; padding:4px 12px; max-height:25vh; overflow:auto;flex-shrink:0;border-bottom:1px solid #8292ac33 }
.zp-chat-feed summary {cursor:pointer}
.zp-chat-feed div {margin:6px 0;overflow-wrap:anywhere}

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
  box-sizing: border-box;
  font: inherit; color: inherit; text-align: left; white-space: normal;
  margin-top: 10px; padding: 14px; border-radius: 10px;
  border: 1px solid ${UI_COLORS.border}; background: ${UI_COLORS.surface};
}
.zp-ev-card { position: relative; flex: 1; min-width: 0; }
.zp-ev-card-chat {
  position: absolute; top: 22px; right: 12px; z-index: 1;
  display: flex; flex-direction: column; align-items: flex-end; gap: 4px;
  max-width: calc(100% - 24px);
}
.zp-ev-card-chat .zp-chat-add {
  font-size: 12px; line-height: 1.4; padding: 2px 7px; white-space: nowrap;
  background: ${UI_COLORS.surface}; border-radius: 5px;
}
.zp-ev-card-chat .zp-chat-add:hover { background: ${UI_COLORS.selected}; }
.zp-ev-card-chat > small {
  background: ${UI_COLORS.surface}; color: ${UI_COLORS.muted};
  border: 1px solid ${UI_COLORS.border}; border-radius: 5px;
  padding: 2px 6px; font-size: 12px; line-height: 1.4; cursor: pointer;
}
.zp-ev-result-top { padding-right: 66px; }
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
.zp-ev button.zp-ev-usage {
  display: grid; grid-template-columns: minmax(0,1fr); width: 100%; box-sizing: border-box; text-align: left;
  white-space: normal; height: auto; color: ${ACCENT}; background: ${UI_COLORS.subtle}; margin-top: 6px;
  border: 1px solid ${UI_COLORS.border}; border-radius: 6px; padding: 6px 9px; font-size: 12px; line-height: 1.5;
}
.zp-ev button.zp-ev-usage:hover { background: ${UI_COLORS.selected}; }
.zp-ev-usage .zp-ev-line { color: ${UI_COLORS.muted}; }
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
  .zp-ev-card-chat { top: 18px; right: 8px; }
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
/* 精读与矩阵共用宿主浮层及文库配色。 */
.zp-work-modal[role=dialog] { width:min(1190px, 100vw - 32px); max-height:calc(100dvh - 32px); }
.zp-work { min-width:0; overflow:auto; max-height:calc(100dvh - 150px); line-height:1.6; overflow-wrap:anywhere; }
.zp-work.compact { max-height:none; }
.zp-work.zw-panel { flex:1; min-height:0; max-height:none; padding:4px 12px 12px; }
.zp-work.zw-panel input[type=search] { flex:1 1 150px; }
.zp-work.zw-panel input[type=file] { display:block; margin:4px 0 8px; }
.zp-work.zw-panel section .zw-bar :is(b, button.zw-title) { min-width:min(160px,100%); }
.zp-work.zw-panel section > .zw-bar button.zw-title {
  flex:1; padding:0; border:0; background:transparent; color:inherit;
  font-weight:700; text-align:left; line-height:inherit;
}
.zp-work.zw-panel section > .zw-bar button.zw-title:hover:enabled { background:transparent; color:${ACCENT}; }
.zp-work.zw-panel section > .zw-bar { gap:4px 6px; }
.zp-work.zw-panel section > .zw-bar button { font-size:12px; line-height:1.4; padding:2px 6px; border-radius:5px; }
.zp-work.zw-panel section > .zw-bar .zp-chat-add { padding:2px 6px; }
.zp-work .zw-editor { margin:0; padding:0; min-width:0; border:none; }
.zp-work .zw-bar, .zp-work-badges { display:flex; align-items:center; flex-wrap:wrap; gap:6px 9px; }
.zp-work .zw-bar { margin:6px 0 10px; }
.zp-work section, .zp-work article { padding:10px 0; border-top:1px solid ${UI_COLORS.divider}; }
.zp-work section > label { display:block; margin:5px 0; }
.zp-work section > label input { margin-right:6px; }
.zp-work .zw-templates [role=status] { margin-top:5px; color:light-dark(#197344,#73d6a0); }
.zp-work .zw-template-list { margin:8px 0; padding:6px 10px; background:${UI_COLORS.subtle}; border-radius:6px; }
.zp-work .zw-template-list .zw-bar { margin:4px 0; }
.zp-work .zw-templates select { max-width:min(100%, 300px); }
.zp-work .zw-method { padding-bottom:0; }
.zp-work .zw-method > label {
  display:flex; flex-wrap:wrap; align-items:center; gap:2px 8px; cursor:pointer;
  padding:6px 9px; border:1px solid ${UI_COLORS.border}; border-radius:6px;
}
.zp-work .zw-method > label:has(:checked) { background:${UI_COLORS.selected}; border-color:${UI_COLORS.selectedBorder}; }
.zp-work .zw-method input { margin:0; accent-color:${ACCENT}; }
.zp-work .zw-method small { flex:1 1 260px; }
.zp-work summary { color:${ACCENT}; cursor:pointer; }
.zp-work small { color:${UI_COLORS.muted}; font-size:12px; }
.zp-work [role=alert] { color:light-dark(#a03d41,#ffa6aa); }
.zp-work :is(button, select, input:not([type=checkbox],[type=radio]), textarea), .zp-work-badges button {
  font:inherit; color:inherit; max-width:100%; min-width:0; padding:5px 9px; border-radius:6px;
  border:1px solid ${UI_COLORS.border}; background:${UI_COLORS.surface}; box-sizing:border-box;
}
.zp-work :is(button,select), .zp-work-badges button { cursor:pointer; background:${UI_COLORS.subtle}; }
.zp-work button.link, .zp-work-badges button { background:transparent; color:${ACCENT}; border-color:transparent; padding:1px 3px; }
.zp-work-badges button { font-size:12px; }
.zp-work button:hover:enabled, .zp-work-badges button:hover { background:${UI_COLORS.hover}; border-color:${UI_COLORS.selectedBorder}; }
.zp-work button[aria-pressed=true] { background:${UI_COLORS.selected}; border-color:${UI_COLORS.focus}; }
.zp-work button.primary { background:${BRAND_BLUE}; color:white; border-color:transparent; }
.zp-work button.primary:hover:enabled { background:#35599f; }
.zp-work button:disabled { opacity:.5; cursor:default; }
.zp-work :focus-visible { outline:2px solid ${UI_COLORS.focus}; outline-offset:-2px; }
.zp-work textarea { display:block; width:100%; min-height:84px; resize:vertical; margin:6px 0; }
.zp-work :is(pre,blockquote) { white-space:pre-wrap; font:inherit; margin:8px 0; padding:10px; background:${UI_COLORS.subtle}; border-left:3px solid ${UI_COLORS.selectedBorder}; max-height:24dvh; overflow:auto; }
.zp-work .zw-split { display:grid; grid-template-columns:minmax(0,1fr) 325px; gap:14px; }
.zp-work :is(.zw-table,aside) { max-height:54dvh; min-width:0; overflow:auto; }
.zp-work aside { padding:0 10px; border-left:1px solid ${UI_COLORS.border}; }
.zp-work button.zw-field { display:block; text-align:left; width:100%; padding:10px 14px; margin:0 0 6px; background:${UI_COLORS.surface}; }
.zp-work .zw-field .zw-bar { justify-content:space-between; margin:0 0 4px; color:${ACCENT}; }
.zp-work table { border-spacing:0; width:100%; }
.zp-work :is(th,td) { text-align:left; vertical-align:top; min-width:165px; max-width:320px; padding:4px; border:solid ${UI_COLORS.divider}; border-width:0 1px 1px 0; }
.zp-work th { background:${UI_COLORS.subtle}; position:sticky; z-index:1; }
.zp-work thead th { top:0; z-index:2; }
.zp-work tr>:first-child { position:sticky; left:0; min-width:185px; background:${UI_COLORS.subtle}; }
.zp-work thead th:first-child { z-index:3; }
.zp-work td button { text-align:left; width:100%; border-color:transparent; background:transparent; }
.zp-work td small { display:block; }
@media(max-width:880px) {
  .zp-work .zw-split { grid-template-columns:minmax(0,1fr); }
  .zp-work .zw-table { max-height:32dvh; }
  .zp-work aside { border:0; padding:0; max-height:none; }
  .zp-work tr>:first-child { position:static; min-width:130px; }
}
.zp-work-modal[role=dialog]:has(.zw-card):not(.zm-positioned) {
  width:min(1280px,100vw - 32px); height:min(960px,100dvh - 20px); max-height:calc(100dvh - 20px);
}
.zp-work-modal[role=dialog] :has(.zw-card) {
  display:flex; flex-direction:column; flex:1; min-height:0; max-height:none;
}
.zp-work:has(.zw-card) { container-type:inline-size; overflow:auto; }
.zp-work .zw-card { display:flex; flex-direction:column; flex:1 0 auto; min-height:0; }
.zp-work .zw-card > .zw-bar { margin:0 0 9px; }
.zp-work .zw-card .zw-split {
  flex:1 0 240px; min-height:240px; grid-template-columns:minmax(0,1fr) clamp(345px,38%,460px);
  grid-template-rows:minmax(0,1fr);
}
.zp-work .zw-card :is(.zw-table,aside) { max-height:none; min-height:0; }
.zp-work .zw-card .zw-table > section:first-child { padding-top:0; border:0; }
.zp-work .zw-card .zw-field[aria-pressed=true] { background:${UI_COLORS.selected}; border-color:${UI_COLORS.focus}; }
.zp-work .zw-card .zw-inspector {
  font-size:14px; padding:0 4px 0 12px; border-left:1px solid ${UI_COLORS.border};
}
.zp-work .zw-inspector > :is(header,section) {
  padding:12px 14px; border:1px solid ${UI_COLORS.border}; border-radius:10px;
  background:${UI_COLORS.surface}; margin-bottom:10px;
}
.zp-work .zw-inspector > header { background:${UI_COLORS.selected}; border-color:${UI_COLORS.selectedBorder}; }
.zp-work .zw-field-heading { display:flex; align-items:center; justify-content:space-between; gap:8px; font-size:16px; }
.zp-work .zw-field-heading .zm-state { flex:none; margin:0; background:${UI_COLORS.surface}; }
.zp-work .zw-inspector h3 { margin:0 0 8px; font-size:15px; }
.zp-work .zw-inspector .zw-bar { margin:8px 0 0; gap:6px; }
.zp-work .zw-inspector button { font-size:13px; }
.zp-work .zw-inspector button.link { text-align:left; padding:3px 5px; }
.zp-work .zw-inspector blockquote { border-radius:0 6px 6px 0; line-height:1.75; }
.zp-work .zw-inspector details { margin-top:6px; }
.zp-work .zw-inspector details p { white-space:pre-wrap; margin:6px 0; }
.zp-work .zw-inspector textarea { min-height:110px; }
.zp-work .zw-inspector > section:last-child { margin-bottom:0; }
@container (max-width:740px) {
  .zp-work .zw-card .zw-split { grid-template-columns:minmax(0,1fr); grid-template-rows:minmax(145px,35%) minmax(0,1fr); flex-basis:430px; }
  .zp-work .zw-card .zw-inspector { border:0; padding:0; }
}
.zp-work .zm { font-size:13px; font-variant-numeric:tabular-nums; }
.zp-work .zm h2 { font-size:20px; margin:0 0 4px; line-height:1.4; }
.zp-work .zm h3 { font-size:15px; margin:6px 0; }
/* Let DSH's nested flex wrappers shrink so only the form scrolls, never the action bar. */
.zp-work-modal[role=dialog] :has(.zm-plan-body) { min-height:0; }
.zp-work.zm-plan-body { min-height:0; max-height:none; overflow:auto; }
.zp-work-modal[role=dialog] > :has(.zm-plan-footer) { flex-shrink:0; }
.zp-work.zm-plan-footer { width:100%; min-width:0; max-height:none; overflow:visible; margin:0; padding:0; border:0; }
.zp-work.zm-plan-footer .zw-bar { margin:0; }
.zp-work.zm-plan-footer button { flex:none; white-space:normal; overflow-wrap:anywhere; }
.zp-work.zm-plan-footer :is([role=alert],[role=status]) { max-height:14dvh; overflow:auto; margin-bottom:6px; }
.zp-work .zm .zm-wide { width:100%; display:block; margin-top:5px; }
.zp-work .zm-pick { max-height:42dvh; overflow:auto; }
.zp-work .zm-pick label { display:block; margin:7px 0; }
.zp-work .zm-materials { container-type:inline-size; }
.zp-work .zm-library { display:grid; grid-template-columns:minmax(160px,24%) minmax(0,1fr); gap:14px; }
.zp-work .zm-library nav { max-height:46dvh; overflow:auto; border-right:1px solid ${UI_COLORS.border}; padding-right:9px; }
.zp-work .zm-library nav button {
  display:block; width:100%; text-align:left; white-space:pre; overflow:hidden; text-overflow:ellipsis;
  background:transparent; border-color:transparent; margin-bottom:2px;
}
.zp-work .zm-library nav button[aria-pressed=true] { color:${ACCENT}; background:${UI_COLORS.selected}; }
.zp-work .zm-materials .zm-directory-select { display:none; }
@container (max-width:620px) {
  .zp-work .zm-library { display:block; }
  .zp-work .zm-library nav { display:none; }
  .zp-work .zm-materials .zm-directory-select { display:block; }
}
.zp-work .zm-materials input[type=search] { flex:1 1 220px; }
.zp-work .zm-materials select { max-width:min(100%,320px); }
.zp-work .zm-materials .zm-material {
  display:flex; align-items:flex-start; gap:8px; margin:2px 0; padding:7px 9px;
  background:${UI_COLORS.subtle}; border-radius:6px;
}
.zp-work .zm-materials label { cursor:pointer; }
.zp-work .zm-materials label:has(:checked) { background:${UI_COLORS.selected}; }
.zp-work .zm-materials label:hover { box-shadow:inset 0 0 0 1px ${UI_COLORS.selectedBorder}; }
.zp-work .zm-material input { margin:4px 0 0; accent-color:${ACCENT}; }
.zp-work .zm-material span { flex:1; min-width:0; white-space:pre-wrap; }
.zp-work .zm-material small { display:block; margin-top:2px; }
.zp-work .zm-note { background:${UI_COLORS.selected}; padding:11px 14px; margin:10px 0; border-radius:8px; white-space:pre-line; }
.zp-work .zm-summary { max-height:17dvh; overflow:auto; }
.zp-work .zm-tabs { margin:8px 0 14px; border-bottom:1px solid ${UI_COLORS.border}; }
.zp-work .zm-tabs button { border:0; border-bottom:2px solid transparent; border-radius:0; padding:8px; background:transparent; }
.zp-work .zm-tabs button[aria-pressed=true] { background:transparent; color:${ACCENT}; border-color:${ACCENT}; font-weight:600; }
.zp-work .zm-grid { border:1px solid ${UI_COLORS.border}; border-radius:9px; max-height:49dvh; }
.zp-work .zm-grid :is(th,td) { min-width:120px; padding:10px 12px; vertical-align:middle; border-right:0; }
.zp-work .zm-grid tr>:first-child { position:sticky; left:0; min-width:155px; max-width:220px; }
.zp-work .zm-grid tbody th { background:${UI_COLORS.surface}; }
.zp-work .zm-grid td:last-child { min-width:94px; max-width:118px; }
.zp-work .zm-grid tr[data-current=true]>* { background:${UI_COLORS.selected}; }
.zp-work .zm-grid tbody tr:hover>* { background:${UI_COLORS.hover}; }
.zp-work .zm-grid thead th { font-size:12px; color:${UI_COLORS.muted}; }
.zp-work .zm-grid tbody button { border-color:transparent; text-align:left; padding:1px 3px; }
.zp-work .zm-grid tbody th small,.zp-work .zm-grid td button span:not(.zm-track) { display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; font-weight:400; }
.zp-work .zm-grid .zm-num { font-size:15px; color:${ACCENT}; }
.zp-work .zm-state { display:inline-block; padding:2px 7px; margin-bottom:3px; border-radius:5px; font-size:12px; background:${UI_COLORS.subtle}; color:${UI_COLORS.muted}; }
.zp-work .zm-state.ok { color:light-dark(#216b59,#97dbc7); background:light-dark(#e6f5ef,#23493e); }
.zp-work .zm-state.wait { color:light-dark(#925714,#ffd395); background:light-dark(#fff2dd,#503e27); }
.zp-work .zm-track { position:relative; display:block; height:12px; background:linear-gradient(90deg,transparent 49.5%,${UI_COLORS.icon} 49.5%,${UI_COLORS.icon} 50.5%,transparent 50.5%); }
.zp-work .zm-track i { position:absolute; top:3px; height:6px; background:${ACCENT}; border-radius:2px; }
.zp-work-modal[role=dialog] :has(.zm-desk) { min-height:0; }
.zp-work-modal .zm-titlebar { cursor:move; touch-action:none; user-select:none; }
.zp-work-modal .zm-resize { position:absolute; z-index:6; touch-action:none; user-select:none; }
.zp-work-modal :is(.zm-n,.zm-s) { left:20px; right:20px; height:7px; }
.zp-work-modal :is(.zm-e,.zm-w) { top:20px; bottom:20px; width:7px; }
.zp-work-modal :is(.zm-nw,.zm-ne,.zm-sw,.zm-se) { width:20px; height:20px; }
.zp-work-modal :is(.zm-n,.zm-nw,.zm-ne) { top:0; }
.zp-work-modal :is(.zm-s,.zm-sw,.zm-se) { bottom:0; }
.zp-work-modal :is(.zm-w,.zm-nw,.zm-sw) { left:0; }
.zp-work-modal :is(.zm-e,.zm-ne,.zm-se) { right:0; }
.zp-work-modal .zm-se::after {
  content:''; position:absolute; inset:0 6px 6px 0;
  background:linear-gradient(135deg,transparent 45%,currentColor 45% 52%,transparent 52% 64%,currentColor 64% 71%,transparent 71%);
  color:${UI_COLORS.icon};
}
.zp-work-modal[role=dialog].zm-positioned { position:fixed; max-width:none; max-height:none; }
.zp-work-modal.zm-positioned :has(.zm-desk) { flex:1; }
.zm-positioned .zp-work { display:flex; flex-direction:column; }
.zm-positioned .zp-work .zm-desk { height:100%; }
.zp-work-modal[role=dialog]:has(.zm-expanded) {
  width:calc(100vw - 12px); max-width:calc(100vw - 12px); max-height:calc(100dvh - 12px);
}
.zp-work:has(.zm-desk) { max-height:none; overflow:hidden; container-type:inline-size; }
.zp-work .zm-desk { position:relative; display:flex; height:min(820px,100dvh - 152px); min-height:0; }
.zp-work .zm-expanded .zm-desk { height:calc(100dvh - 118px); }
.zp-work .zm-main { container-type:inline-size; min-width:0; flex:1; overflow:auto; }
.zp-work .zm-main .zm-grid { max-height:min(55dvh, 510px); }
.zp-work .zm-grid td:last-child { min-width:102px; }
.zp-work .zm-grid td button[aria-pressed=true] { border-color:${UI_COLORS.focus}; background:${UI_COLORS.surface}; }
.zp-work .zm-actions { display:flex; align-items:center; justify-content:space-between; gap:4px; }
.zp-work .zm-grid .zm-actions > button { width:auto; font-weight:600; white-space:nowrap; }
.zp-work .zm-grid .zm-actions > button:last-of-type { font-size:16px; padding-inline:6px; }
.zp-work .zm-more:not(:popover-open), .zp-work .zm-more:not([popover]) { display:none; }
.zp-work .zm-more {
  position:fixed; inset:auto; margin:0; width:180px; background:${UI_COLORS.surface}; color:inherit;
  padding:6px; max-height:calc(100dvh - 12px); overflow:auto; border-radius:8px;
  border:1px solid ${UI_COLORS.border}; box-shadow:0 6px 22px #0002;
}
.zp-work .zm-grid .zm-more button { padding:5px 8px; }
.zp-work .zm-more input { width:100%; margin-top:5px; }
@container (min-width: 470px) {
  .zp-work .zm-grid tr>:last-child { position:sticky; right:0; box-shadow:-1px 0 ${UI_COLORS.divider}; }
  .zp-work .zm-grid tbody tr:not([data-current=true]):not(:hover)>td:last-child { background:${UI_COLORS.surface}; }
}
@container (max-width: 540px) {
  .zp-work .zm-grid tr>:first-child { min-width:110px; max-width:125px; }
  .zp-work .zm-grid :is(th,td) { padding:6px; }
}
@container (max-width: 360px) {
  .zp-work .zm-grid tbody tr>:first-child { position:static; }
  .zp-work .zm-grid thead tr>:first-child { left:auto; }
}
.zp-work .zm-grip { cursor:col-resize; width:14px; flex:none; touch-action:none; display:grid; justify-content:center; }
.zp-work .zm-grip:before { content:''; width:1px; background:${UI_COLORS.border}; }
.zp-work .zm-grip:hover:before, .zp-work .zm-grip:active:before { background:${UI_COLORS.focus}; width:3px; }
.zp-work .zm-side, .zp-work aside.zm-review {
  display:flex; flex-direction:column; min-height:0; min-width:0; max-height:none; overflow:hidden; border:0; padding:0;
}
.zp-work .zm-side { min-width:345px; flex-shrink:0; padding:0 3px 0 6px; box-sizing:border-box; }
.zp-work aside.zm-review, .zp-work .zm-side-scroll { flex:1; }
.zp-work .zm-side-scroll { min-height:0; overflow:auto; padding-right:5px; overscroll-behavior:contain; }
.zp-work .zm-side-head { max-height:38%; overflow:auto; flex:none; }
.zp-work .zm-side-head .zw-bar { margin:0 0 8px; }
.zp-work .zm-side-head .zm-tabs {
  display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:3px;
  padding:3px; background:${UI_COLORS.subtle}; border:0; border-radius:8px;
}
.zp-work .zm-side-head .zm-tabs button { padding:5px 2px; border:1px solid transparent; border-radius:6px; }
.zp-work .zm-side-head .zm-tabs button[aria-pressed=true] {
  background:${UI_COLORS.surface}; border-color:${UI_COLORS.selectedBorder}; color:${ACCENT};
}
.zp-work .zm-side .zw-inspector { font-size:14px; padding-bottom:10px; }
.zp-work .zm-side .zw-inspector > section > select { width:100%; }
.zp-work .zm-side .zw-inspector > section > label > input:not([type=checkbox],[type=radio]) {
  display:block; width:100%; margin:4px 0 8px;
}
.zp-work .zm-side .zw-inspector > section > .zw-bar > input:not([type=checkbox],[type=radio]) { flex:1 1 144px; }
.zp-work .zm-side .zw-inspector > header p, .zp-work .zm-side .zw-inspector > section > p { margin:6px 0; }
.zp-work .zm-side-head:has(.zm-discard) > :not(.zm-discard) { display:none; }
.zp-work .zm-side-head .zm-discard { background:${UI_COLORS.subtle}; padding:8px; border-radius:6px; }
.zp-work .zm-side-head b { flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font-size:15px; }
.zp-work .zm-side-head select { flex:1 1 140px; }
.zp-work .zm-side .zm-side-actions {
  border-top:1px solid ${UI_COLORS.border}; margin:0; padding:9px 0 1px; flex:none;
  background:${UI_COLORS.surface}; max-height:48%; overflow:auto;
}
.zp-work .zm-side-actions .zw-bar { margin:0; justify-content:space-between; }
.zp-work .zm-side-actions .zw-bar + .zw-bar { margin-top:8px; }
.zp-work .zm-side-actions button { padding:5px 8px; }
.zp-work .zm-side-actions .primary { margin-left:auto; }
@container (max-width:820px) {
  .zp-work .zm-grip { display:none; }
  .zp-work .zm-side {
    position:absolute; inset:0 0 0 auto; z-index:5; background:${UI_COLORS.surface}; width:min(100%,460px);
    min-width:0; padding:0 2px 0 12px; box-shadow:-8px 0 20px #0002; border-left:1px solid ${UI_COLORS.border};
  }
}
@media(max-height:500px) {
  .zp-work .zm-side .zm-side-actions { padding-top:4px; }
  .zp-work .zm-side .zw-bar { gap:4px; margin-bottom:3px; }
  .zp-work .zm-side button { padding:3px 5px; }
}
@media(max-width:600px) {
  .zp-work .zm-grid tr>:first-child { min-width:105px; max-width:116px; }
  .zp-work .zm-grid :is(th,td) { padding:6px; }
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
