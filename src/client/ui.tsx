/** 共用按钮与分区标题：统一视觉样式，透传宿主尺寸、属性和事件。 */

import type { CSSProperties, ReactElement, ReactNode } from 'react'

import { Button as HostButton } from '@deepseek-ai/dsh-client-ui-primitives'

import { PRIMARY_BUTTON_CLASS, PRIMARY_BUTTON_STYLE, SECTION_TITLE_CLASS, SOFT_BUTTON_CLASS, SOFT_BUTTON_STYLE } from './styles'

type HostButtonProps = Parameters<typeof HostButton>[0]

/** 与宿主 Button 同签名；自动套上浅底描边，保留调用方自己的紧凑尺寸。 */
export function Button({ className, variant, style, ...rest }: HostButtonProps): ReactElement {
  if (variant === 'primary') {
    return <HostButton {...rest} variant="primary" className={[PRIMARY_BUTTON_CLASS, className].filter(Boolean).join(' ')} style={{ ...PRIMARY_BUTTON_STYLE, ...style }} />
  }
  const merged = [SOFT_BUTTON_CLASS, className].filter((part): part is string => Boolean(part)).join(' ')
  return (
    <HostButton
      {...rest}
      variant={variant}
      className={merged}
      style={{ ...SOFT_BUTTON_STYLE, ...style }}
    />
  )
}

/** 无底色的分区标题（渐变竖条 + 蓝字）；文字过长时省略号截断。 */
export function SectionTitle({
  children,
  title,
  style,
}: {
  children: ReactNode
  title?: string
  style?: CSSProperties
}): ReactElement {
  return (
    <span className={SECTION_TITLE_CLASS} title={title} style={{ fontSize: 13, ...style }}>
      <span className="dsh-zp-title-bar" />
      <strong className="dsh-zp-title-text">{children}</strong>
    </span>
  )
}
