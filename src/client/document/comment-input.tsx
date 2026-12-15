/**
 * 批注与回复的多行输入框：随内容长高（最多约 6 行），回车发送，Shift+回车换行。
 * 粘贴文字按原样进框；粘贴图片由外层的附件处理接走。
 */
import { useLayoutEffect, useRef, type ReactElement, type RefObject } from 'react'

export interface CommentInputProps {
  readonly label: string
  readonly className: string
  readonly testId?: string
  readonly placeholder?: string
  readonly value: string
  readonly disabled?: boolean
  readonly inputRef?: RefObject<HTMLTextAreaElement>
  readonly onValue: (value: string) => void
  readonly onSubmit: () => void
  readonly onFocus?: () => void
}

export function CommentInput({
  label, className, testId, placeholder, value, disabled, inputRef, onValue, onSubmit, onFocus,
}: CommentInputProps): ReactElement {
  const own = useRef<HTMLTextAreaElement>(null)
  const ref = inputRef ?? own

  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return
    element.style.height = 'auto'
    if (value !== '') element.style.height = `${element.scrollHeight}px`
  }, [value, ref])

  return (
    <textarea
      ref={ref}
      rows={1}
      className={`${className} cwl-comment-input`}
      aria-label={label}
      data-testid={testId}
      placeholder={placeholder}
      value={value}
      disabled={disabled}
      onFocus={onFocus}
      onChange={(event) => onValue(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
        event.preventDefault()
        onSubmit()
      }}
    />
  )
}
