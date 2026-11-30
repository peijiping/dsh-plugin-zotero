/**
 * 右栏共用配色中心。
 *
 * 颜色分两类：
 * - 分类树图标用固定的 Zotero 色（蓝 / 绿 / 橙 / 红），深浅主题下都保持彩色；
 *   条目类型图标反过来：主体是随主题的近黑墨色，只给书 / 笔记 / 附件留官方特征色；
 * - 按钮用半透明底色叠在宿主背景上；标题不铺底色，只靠渐变竖条与文字色点缀。
 *   文字取宿主主题变量，避免写死亮/暗两套值。伪类（hover / active /
 *   disabled）没法写进内联 style，统一放在 {@link THEME_CSS}，由客户端入口注入一次。
 */

import type { CSSProperties } from 'react'

import type { ZoteroChildKind } from '../zotero/types'

/** 蓝色高亮色（详情面板的区块标题、当前附件标记等旧调用）。 */
export const ACCENT = '#508cff'

/** Zotero 风格的图标色：固定彩色，不随主题变。 */
export const TREE_BLUE = '#3b7de0'
export const TREE_GREEN = '#2f9e63'
export const TREE_ORANGE = '#e0872f'
export const TREE_RED = '#dc5a55'
export const TREE_PURPLE = '#8a63e8'
/** 中性灰：最近阅读的时钟图标（Zotero 左栏的时钟也是灰色）。 */
export const TREE_GRAY = '#6f7a86'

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

/** 标题的蓝→紫点缀。 */
export const TITLE_BAR_GRADIENT = `linear-gradient(180deg, #4a86e8 0%, ${TREE_PURPLE} 100%)`

/**
 * 所有按钮的常态配色：浅蓝底 + 蓝色线条轮廓。
 *
 * 用内联样式而非 CSS 类覆盖宿主 Button 的默认 background/border（内联优先级
 * 更高）；hover 等伪类交给 {@link THEME_CSS} 的 `.dsh-zp-soft-btn` 规则。
 * 文字取宿主主题变量，深浅色都可读；主色只体现在底、框、图标上。
 */
export const SOFT_BUTTON_STYLE: CSSProperties = {
  color: 'var(--dsw-alias-label-primary, CanvasText)',
  background: 'rgba(74,134,232,0.10)',
  border: '1px solid rgba(74,134,232,0.45)',
  boxShadow: '0 1px 1px rgba(31,64,128,0.05)',
  boxSizing: 'border-box',
}

/** 选中 / 激活态：同一套描边，底色与边框加深。 */
export const SOFT_BUTTON_ACTIVE_STYLE: CSSProperties = {
  ...SOFT_BUTTON_STYLE,
  background: 'rgba(74,134,232,0.24)',
  border: '1px solid rgba(74,134,232,0.85)',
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
  background: 'rgba(127,127,127,0.12)',
  border: '1px solid rgba(127,127,127,0.40)',
  boxShadow: 'none',
  boxSizing: 'border-box',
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
  background: ACCENT,
  border: `1px solid ${ACCENT}`,
  boxShadow: '0 1px 3px rgba(31,64,128,0.28)',
  boxSizing: 'border-box',
  fontWeight: 600,
  whiteSpace: 'nowrap',
}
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

/**
 * 标签胶囊的配色，与蓝色系操作按钮分开：
 * 默认**完全无底色**（只留中性灰细描边），选中照 Zotero 标签选择器用
 * **深灰底 + 白字**——全站已经够蓝了，标签选中不再掺蓝。
 * 不复用 `.dsh-zp-soft-btn`，否则它 hover 的 !important 会改掉选中底色。
 */
export const TAG_IDLE_STYLE: CSSProperties = {
  color: 'var(--dsw-alias-label-primary, CanvasText)',
  background: 'transparent',
  border: '1px solid rgba(127,127,127,0.34)',
  boxSizing: 'border-box',
}

/** Zotero 风格的选中标签高亮：深灰 #5a5a5a + 白字。 */
export const TAG_SELECTED_STYLE: CSSProperties = {
  color: '#ffffff',
  background: '#5a5a5a',
  border: '1px solid #4f4f4f',
  fontWeight: 600,
  boxSizing: 'border-box',
}

/**
 * 「全部 / 任一」这类模式开关的选中态：与全站按钮同族（浅蓝底 + 蓝描边），
 * 只把底色加深一档，不用实心色，也不改文字色。
 */
export const MODE_BUTTON_ACTIVE_STYLE: CSSProperties = {
  ...SOFT_BUTTON_ACTIVE_STYLE,
  background: 'rgba(74,134,232,0.32)',
  border: '1px solid rgba(74,134,232,0.9)',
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
  border: 1px solid rgba(127,127,127,.35);
  border-radius: 8px;
  background-color: var(--dsw-alias-background-primary, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  font: inherit;
  cursor: pointer;
  transition: border-color .15s, box-shadow .15s;
}
.dsh-zp-list-fulltext-select:hover {
  border-color: var(--dsw-alias-link, LinkText);
}
.dsh-zp-list-fulltext-select:focus-visible {
  outline: 2px solid var(--dsw-alias-link, LinkText);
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
  transition: background-color 120ms ease, border-color 120ms ease;
}
.dsh-zp-soft-btn:hover:not(:disabled) {
  background-color: rgba(74, 134, 232, 0.20) !important;
  border-color: rgba(74, 134, 232, 0.78) !important;
}
.dsh-zp-soft-btn.is-active:hover:not(:disabled) {
  background-color: rgba(74, 134, 232, 0.42) !important;
}
.dsh-zp-soft-btn:active:not(:disabled) {
  background-color: rgba(74, 134, 232, 0.26) !important;
}
.dsh-zp-soft-btn.is-active:active:not(:disabled) {
  background-color: rgba(74, 134, 232, 0.46) !important;
}
.dsh-zp-soft-btn:disabled {
  opacity: 0.55 !important;
  cursor: default;
}
/* 中性灰按钮（复制 / 翻译）：hover / active 只加深灰底，不掺蓝。 */
.dsh-zp-neutral-btn {
  transition: background-color 120ms ease, border-color 120ms ease;
}
.dsh-zp-neutral-btn:hover:not(:disabled) {
  background-color: rgba(127, 127, 127, 0.22) !important;
  border-color: rgba(127, 127, 127, 0.60) !important;
}
.dsh-zp-neutral-btn:active:not(:disabled) {
  background-color: rgba(127, 127, 127, 0.30) !important;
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
  background-color: rgba(127, 127, 127, 0.16);
}
.dsh-zp-section-toggle:active {
  background-color: rgba(127, 127, 127, 0.26);
}
.dsh-zp-menu-item {
  background-color: transparent;
}
.dsh-zp-menu-item:hover:not(:disabled),
.dsh-zp-menu-item:focus-visible {
  background-color: rgba(127, 127, 127, 0.16);
  outline: none;
}
.dsh-zp-tag {
  transition: background-color 120ms ease, border-color 120ms ease;
}
.dsh-zp-tag:hover {
  background-color: rgba(127, 127, 127, 0.10) !important;
  border-color: rgba(127, 127, 127, 0.60) !important;
}
.dsh-zp-tag.is-selected:hover {
  background-color: #4b4b4b !important;
  border-color: #404040 !important;
}
.dsh-zp-tag.is-selected:active {
  background-color: #404040 !important;
}
/* 帮助按钮：宿主 primary 默认色可能不是这支蓝，用 !important 钉住实心蓝底与 hover/active 加深。 */
.dsh-zp-help-btn,
.dsh-zp-help-btn:hover:not(:disabled),
.dsh-zp-help-btn:active:not(:disabled) {
  color: #ffffff !important;
}
.dsh-zp-help-btn:hover:not(:disabled) {
  background-color: #3f7cf0 !important;
  border-color: #3f7cf0 !important;
}
.dsh-zp-help-btn:active:not(:disabled) {
  background-color: #3669d6 !important;
  border-color: #3669d6 !important;
}
/* 条目类型图标：近黑墨色为主，只有书 / 笔记 / 附件留 Zotero 特征色。
   先给宿主文字色兜底，再用 light-dark() 做深浅两套；老浏览器退成墨色。 */
.dsh-zp-item-icon {
  color: var(--dsw-alias-label-primary, #3b3b3b);
  color: light-dark(#3b3b3b, #d0d0d0);
  opacity: 0.95;
}
.dsh-zp-item-icon.is-book {
  color: light-dark(#4072e5, #8eaef5);
}
.dsh-zp-item-icon.is-note {
  color: light-dark(#b87b06, #eeb23c);
}
.dsh-zp-item-icon.is-attachment {
  color: light-dark(#d32f3c, #f0727a);
}
/* 列表子项：与条目图标共用描边与主题色，只给 PDF / 快照 / 网页 / 笔记分支。 */
.dsh-zp-item-icon.is-pdf {
  color: light-dark(#d32f3c, #f0727a);
}
.dsh-zp-item-icon.is-snapshot {
  color: light-dark(#4072e5, #8eaef5);
}
.dsh-zp-item-icon.is-webpage {
  color: light-dark(#2f9e63, #6ec79a);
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
  /* 无底色、无描边：只靠渐变竖条与文字色点缀，避免标题变成色块。 */
  padding: 2px 0;
  font-weight: 700;
  letter-spacing: 0.1px;
  /* 老浏览器 / 宿主未声明 color-scheme 时退回主题文字色，仍可读。 */
  color: var(--dsw-alias-label-primary, CanvasText);
  color: light-dark(#2456ad, #aacaff);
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
  if (typeof document === 'undefined' || document.getElementById(THEME_STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = THEME_STYLE_ID
  style.textContent = THEME_CSS
  document.head.appendChild(style)
}
