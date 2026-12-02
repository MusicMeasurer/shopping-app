import { useLayoutEffect, useRef, type ComponentProps, type ReactNode, type RefObject } from 'react'

export function WorkspaceDialog({ label, className, onDismiss, children, initialFocusRef, ...inputHandlers }: {
  label: string
  className: string
  onDismiss: () => void
  children: ReactNode
  initialFocusRef?: RefObject<HTMLElement | null>
} & Pick<ComponentProps<'dialog'>, 'onKeyDownCapture' | 'onPointerDownCapture'>) {
  const ref = useRef<HTMLDialogElement>(null)

  useLayoutEffect(() => {
    const dialog = ref.current!
    const viewport = window.visualViewport
    let viewportFrame = 0
    function updateViewport() {
      if (!viewport) return
      dialog.style.setProperty('--visible-height', viewport.height + 'px')
      dialog.style.setProperty('--visible-top', viewport.offsetTop + 'px')
    }
    function scheduleViewportUpdate() {
      if (viewportFrame) return
      viewportFrame = requestAnimationFrame(() => { viewportFrame = 0; updateViewport() })
    }
    updateViewport()
    const focusTarget = initialFocusRef?.current
    const hasAutofocus = focusTarget?.hasAttribute('autofocus')
    focusTarget?.setAttribute('autofocus', '')
    dialog.showModal()
    if (!hasAutofocus) focusTarget?.removeAttribute('autofocus')
    if (focusTarget && document.activeElement !== focusTarget) focusTarget.focus({ preventScroll: true })
    viewport?.addEventListener('resize', scheduleViewportUpdate)
    viewport?.addEventListener('scroll', scheduleViewportUpdate)
    return () => {
      viewport?.removeEventListener('resize', scheduleViewportUpdate)
      viewport?.removeEventListener('scroll', scheduleViewportUpdate)
      cancelAnimationFrame(viewportFrame)
      dialog.close()
    }
  }, [initialFocusRef])

  return <dialog {...inputHandlers} ref={ref} className={`workspace-dialog ${className}`} aria-label={label}
    onCancel={event => { event.preventDefault(); onDismiss() }}
    onClick={event => {
      if (event.target !== event.currentTarget) return
      const bounds = event.currentTarget.getBoundingClientRect()
      if (event.clientX < bounds.left || event.clientX > bounds.right ||
          event.clientY < bounds.top || event.clientY > bounds.bottom) onDismiss()
    }}>
    {children}
  </dialog>
}
