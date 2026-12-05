// A native modal makes the background inert, but iOS can still pan the
// document when focusing a field. Freeze the document at its logical scroll
// position until the last workspace modal closes. The top-layer dialog is
// independent of the fixed body and follows the visual viewport.
type Point = { x: number; y: number }
let locked: (Point & { users: number }) | undefined

export function workspaceScrollPosition(): Point {
  return locked ? { x: locked.x, y: locked.y } : { x: window.scrollX, y: window.scrollY }
}

export function refreshWorkspaceScroll() {
  if (!locked) return
  const root = document.documentElement
  const viewport = window.visualViewport
  root.style.setProperty('--workspace-background-top', ((viewport?.offsetTop ?? 0) - locked.y) + 'px')
  root.style.setProperty('--workspace-background-left', ((viewport?.offsetLeft ?? 0) - locked.x) + 'px')
}

export function scrollWorkspaceTo(x: number, y: number) {
  if (locked) {
    locked.x = x
    locked.y = y
    refreshWorkspaceScroll()
  } else window.scrollTo({ left: x, top: y, behavior: 'instant' })
}

export function lockWorkspaceScroll(): () => void {
  const root = document.documentElement
  if (!locked) {
    locked = { ...workspaceScrollPosition(), users: 0 }
    root.style.setProperty('--workspace-background-width', root.clientWidth + 'px')
    refreshWorkspaceScroll()
    root.setAttribute('data-workspace-scroll-locked', '')
    // Resolve the fixed background layout before native modal focus/top-layer
    // changes; do not defer it to a separate rendering frame.
    document.body.getBoundingClientRect()
    window.visualViewport?.addEventListener('resize', refreshWorkspaceScroll)
    window.visualViewport?.addEventListener('scroll', refreshWorkspaceScroll)
  }
  locked.users++
  let released = false
  return () => {
    if (released || !locked) return
    released = true
    if (--locked.users > 0) return
    const { x, y } = locked
    locked = undefined
    window.visualViewport?.removeEventListener('resize', refreshWorkspaceScroll)
    window.visualViewport?.removeEventListener('scroll', refreshWorkspaceScroll)
    root.removeAttribute('data-workspace-scroll-locked')
    root.style.removeProperty('--workspace-background-width')
    root.style.removeProperty('--workspace-background-top')
    root.style.removeProperty('--workspace-background-left')
    // Restore synchronously before WorkspaceViewport reconciles changes to
    // anchored rows. A deferred scroll would overwrite that reconciliation.
    scrollWorkspaceTo(x, y)
  }
}
