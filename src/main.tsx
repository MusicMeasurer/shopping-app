import React from 'react'
import ReactDOM from 'react-dom/client'
import { registerSW } from 'virtual:pwa-register'
import { AuthenticatedApp } from './AuthenticatedApp'
import { createDeferredWorkspaceClient } from './data/cloud-client'
import { createStorage } from './data/storage'
import './style.css'
// Track the initiating input across programmatic dialog autofocus and focus
// restoration. Native focus-visible remains the default before interaction.
document.addEventListener('pointerdown', () => {
  document.documentElement.dataset.inputModality = 'pointer'
}, { capture: true, passive: true })
document.addEventListener('keydown', event => {
  if (['Tab', 'Enter', ' ', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key))
    document.documentElement.dataset.inputModality = 'keyboard'
}, { capture: true })
registerSW({ immediate: true })
const storage = createStorage()
const client = createDeferredWorkspaceClient()
function Bootstrap() {
  const [selection, setSelection] = React.useState<Awaited<ReturnType<typeof storage.restoreWorkspaceSelection>>>()
  const [blocked, setBlocked] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  React.useEffect(() => {
    let active = true
    let legacy: string | null = null
    try { legacy = sessionStorage.getItem('shopping-show-local-workspace') } catch { /* no legacy preference */ }
    const unsubscribe = storage.subscribeUpgradeBlocked(() => { if (active) setBlocked(true) })
    void storage.restoreWorkspaceSelection(legacy).then(value => {
      if (!active) return
      try { sessionStorage.removeItem('shopping-show-local-workspace') } catch { /* migration is in IndexedDB */ }
      setSelection(value)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false; unsubscribe() }
  }, [])
  if (!selection && (blocked || failed)) return <main><p role="alert">{blocked
    ? 'Другая открытая вкладка использует старую версию покупок и не даёт безопасно обновить хранилище. Закройте другие вкладки приложения, затем повторите открытие. Ваши покупки не удалены.'
    : 'Не удалось определить хранилище покупок. Изменения заблокированы.'}</p><button type="button" onClick={() => window.location.reload()}>Повторить открытие</button></main>
  if (!selection) return <main><p role="status">Открываем сохранённые покупки…</p></main>
  return <AuthenticatedApp storage={storage} client={client} initialWorkspace={selection} />
}
ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><Bootstrap /></React.StrictMode>)
