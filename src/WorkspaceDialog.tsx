import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import { lockWorkspaceScroll, refreshWorkspaceScroll } from './workspace-scroll'

export function WorkspaceDialog({ label, className, onDismiss, children, initialFocusRef,
  open = true, motion = false, motionExit = false, ...inputHandlers }: {
  label: string
  className: string
  onDismiss: () => void
  children: ReactNode
  initialFocusRef?: RefObject<HTMLElement | null>
  open?: boolean
  motion?: boolean
  // Only an explicit, successful close may retain a visual exit. Context loss
  // or access revocation must hide the old contents immediately.
  motionExit?: boolean
} & Pick<ComponentProps<'dialog'>, 'onKeyDownCapture' | 'onPointerDownCapture'>) {
  const ref = useRef<HTMLDialogElement>(null)
  const lastChildren = useRef<ReactNode>(null)
  const [retainExit, setRetainExit] = useState(false)
  const exiting = !open && motion && motionExit && retainExit

  useLayoutEffect(() => {
    if (open && motion) {
      lastChildren.current = children
      if (!retainExit) setRetainExit(true)
    }
  }, [open, motion, children, retainExit])

  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.inert = !open
    if (open) {
      dialog.removeAttribute('aria-hidden')
      return
    }
    dialog.setAttribute('aria-hidden', 'true')
    if (!retainExit) return
    let current = true
    function clear() {
      if (!current) return
      lastChildren.current = null
      setRetainExit(false)
    }
    // The native modal has already closed in the previous layout-effect
    // cleanup. The exit is only presentation, never a delayed action.
    const animations = exiting ? dialog.getAnimations() : []
    if (!animations.length) {
      clear()
      return
    }
    void Promise.allSettled(animations.map(animation => animation.finished)).then(clear)
    // Also discard retained content if a browser suspends its animation.
    const timeout = window.setTimeout(clear, 250)
    return () => { current = false; window.clearTimeout(timeout) }
  }, [open, exiting, retainExit])

  useLayoutEffect(() => {
    if (!open) return
    const dialog = ref.current!
    const viewport = window.visualViewport
    const releaseBackground = lockWorkspaceScroll()
    function updateViewport() {
      if (!viewport) return
      dialog.style.setProperty('--visible-height', viewport.height + 'px')
      dialog.style.setProperty('--visible-top', viewport.offsetTop + 'px')
    }
    updateViewport()
    const focusTarget = initialFocusRef?.current
    const hasAutofocus = focusTarget?.hasAttribute('autofocus')
    focusTarget?.setAttribute('autofocus', '')
    dialog.showModal()
    if (!hasAutofocus) focusTarget?.removeAttribute('autofocus')
    if (focusTarget && document.activeElement !== focusTarget) focusTarget.focus({ preventScroll: true })
    // showModal/focus can change the visual viewport. Read the actual geometry
    // again, and update background and dialog in the same event turn.
    refreshWorkspaceScroll()
    updateViewport()
    viewport?.addEventListener('resize', updateViewport)
    viewport?.addEventListener('scroll', updateViewport)
    return () => {
      viewport?.removeEventListener('resize', updateViewport)
      viewport?.removeEventListener('scroll', updateViewport)
      dialog.close()
      releaseBackground()
    }
  }, [open, initialFocusRef])

  return <>
    {exiting && <div className="workspace-motion-exit-backdrop" aria-hidden="true"/>}
    <dialog {...inputHandlers} ref={ref} className={`workspace-dialog ${className}${motion ? ' workspace-motion' : ''}`}
      data-motion-exit={exiting ? '' : undefined} aria-label={label}
      onCancel={event => { event.preventDefault(); if (open) onDismiss() }}
      onClick={event => {
        if (!open || event.target !== event.currentTarget) return
        const bounds = event.currentTarget.getBoundingClientRect()
        if (event.clientX < bounds.left || event.clientX > bounds.right ||
            event.clientY < bounds.top || event.clientY > bounds.bottom) onDismiss()
      }}>
      {open ? children : exiting ? lastChildren.current : null}
    </dialog>
  </>
}
