/**
 * Field and input: the container that groups a control with its hint, and the
 * single-line control itself.
 *
 * `Field` renders the container the caller already styles: a `div` with the
 * landmark role for a search row, or a `label` when its own text is the
 * accessible name of the control inside. `Input` renders the control with the
 * accessible name as a required prop, so a search box cannot ship unnamed.
 */
import type { KeyboardEvent, ReactElement, ReactNode, RefObject } from 'react'

/** Props of {@link Field}. */
export interface FieldProps {
  readonly children: ReactNode
  /** The class the owning stylesheet styles. */
  readonly className?: string
  /** Landmark role of the container; `search` for a search row. */
  readonly role?: 'search' | 'group'
  /** Accessible name of the group, when the container is a `group`. */
  readonly label?: string
  readonly testId?: string
  /** `label` when the container's text names the control it wraps. */
  readonly as?: 'div' | 'label'
}

/** Props of {@link Input}. */
export interface InputProps {
  /** Accessible name; required so an unlabelled field cannot ship. */
  readonly label: string
  readonly value: string
  readonly onValue: (value: string) => void
  readonly className?: string
  readonly testId?: string
  readonly placeholder?: string
  readonly type?: 'text' | 'search'
  readonly disabled?: boolean
  readonly inputRef?: RefObject<HTMLInputElement>
  readonly onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void
}

/**
 * Render the control container.
 * @param props - content, landmark role, element kind and the class the stylesheet owns.
 * @returns the container element.
 */
export function Field({ children, className, role, label, testId, as = 'div' }: FieldProps): ReactElement {
  if (as === 'label') {
    return (
      <label className={className} data-testid={testId}>
        {children}
      </label>
    )
  }
  return (
    <div className={className} role={role} aria-label={label} data-testid={testId}>
      {children}
    </div>
  )
}

/**
 * Render a labelled single-line input.
 * @param props - accessible name, value, change handler and state.
 * @returns the input element.
 */
export function Input({
  label,
  value,
  onValue,
  className,
  testId,
  placeholder,
  type = 'text',
  disabled = false,
  inputRef,
  onKeyDown,
}: InputProps): ReactElement {
  return (
    <input
      ref={inputRef}
      type={type}
      className={className}
      data-testid={testId}
      aria-label={label}
      placeholder={placeholder}
      value={value}
      disabled={disabled}
      onChange={(event) => { onValue(event.target.value) }}
      onKeyDown={onKeyDown}
    />
  )
}
