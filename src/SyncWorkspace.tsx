import { useEffect, useRef, useState } from 'react'
import { WorkspaceDialog } from './WorkspaceDialog'
import { SyncIndicatorIcon, syncIndicatorLabels } from './SyncIndicator'
import { firstSyncTarget, nextSyncTarget, orderedSyncRows, syncEmptySuccess, syncGroups, syncOperationCount, type SyncEntry, type SyncReadiness, type SyncRow } from './sync-workspace-model'
import './SyncWorkspace.css'

// One full-screen view of a single account's inventory. The caller mounts it
// with an account key, supplies confirmed readiness and owns all mutations.
export function SyncWorkspace({ rows, readiness, entry, onClose, onAction, busy = false, actionError, accountRecovery }: {
  rows: readonly SyncRow[]; readiness: SyncReadiness; entry?: SyncEntry; onClose: () => void
  onAction: (rowId: string, actionId: string, input?:string) => Promise<void>; busy?: boolean; actionError?: string; accountRecovery?: { label: string; status?: string; run: () => void }
}) {
  const ordered = orderedSyncRows(rows)
  const [expanded, setExpanded] = useState<string>()
  const [running, setRunning] = useState(false)
  const [localError, setLocalError] = useState(false)
  const [nameEdit,setNameEdit]=useState<{rowId:string;actionId:string;value:string}>()
  const runningRef = useRef(false)
  const nodes = useRef(new Map<string, HTMLButtonElement>())
  const initialized = useRef(false)
  const previous = useRef<readonly SyncRow[]>([])
  const emptySuccess = syncEmptySuccess(rows, readiness) && !busy && !running && !actionError && !localError
  useEffect(() => {
    let target: string | undefined
    if (!initialized.current && rows.length > 0) {
      initialized.current = true
      target = firstSyncTarget(rows, entry)
    } else if (expanded && !rows.some(row => row.id === expanded)) {
      target = nextSyncTarget(previous.current, rows, expanded)
    } else {
      previous.current = rows
      return
    }
    previous.current = rows
    setExpanded(target)
    if (target) {
      const button = nodes.current.get(target)
      button?.scrollIntoView({ block: 'center' })
      button?.focus({ preventScroll: true })
    }
  }, [rows, readiness, entry, expanded])
  async function act(rowId: string, actionId: string, input?:string) {
    if (busy || runningRef.current) return
    runningRef.current = true
    setRunning(true)
    setLocalError(false)
    try { await onAction(rowId, actionId,input);setNameEdit(undefined) }
    catch { setLocalError(true) }
    finally { runningRef.current = false; setRunning(false) }
  }
  return <WorkspaceDialog label="Синхронизация" className="sync-workspace" onDismiss={onClose}>
    <header className="sync-workspace-heading">
      <h2>Синхронизация</h2><span aria-label="Незавершённые операции">{syncOperationCount(rows) || ''}</span>
      <button type="button" onClick={onClose} aria-label="Закрыть синхронизацию">×</button>
    </header>
    {(actionError || localError) && <p role="alert">{actionError || 'Не удалось выполнить действие. Проверьте состояние операции.'}</p>}
    {accountRecovery?.status ? <p role="status">{accountRecovery.status}</p>
      : readiness === 'offline' && <p role="status">Нет связи. Доступны сохранённые операции.</p>}
    {accountRecovery && !emptySuccess &&
      <button type="button" onClick={accountRecovery.run}>{accountRecovery.label}</button>}
    {emptySuccess ? <div className="sync-workspace-empty" role="status"><SyncIndicatorIcon state="success"/><strong>Все данные синхронизированы</strong></div>
      : rows.length === 0 ? !accountRecovery?.status && <p role="status">{readiness === 'loading' ? 'Загрузка операций…' : readiness === 'offline' ? 'Нет связи с сервером.' : 'Проверяем актуальность данных…'}</p> :
      syncGroups.map(group => {
        const members = ordered.filter(row => (group.states as readonly string[]).includes(row.state))
        if (!members.length) return null
        return <div key={group.key} className="sync-workspace-group" role="group" aria-label={group.label}>
          <h3>{group.label}</h3>
          {members.map(row => <article key={row.id} className="sync-workspace-row">
            <button type="button" ref={node => { if (node) nodes.current.set(row.id,node); else nodes.current.delete(row.id) }}
              aria-expanded={expanded === row.id} onClick={() => setExpanded(current => current === row.id ? undefined : row.id)}>
              <span className="sync-workspace-icon" role="img" aria-label={syncIndicatorLabels[row.state]}><SyncIndicatorIcon state={row.state}/></span>
              <span><strong>{row.title}</strong>{row.context && <small>{row.context}</small>}<small>{row.description}</small></span>
              <span aria-hidden="true">{expanded === row.id ? '⌃' : '⌄'}</span>
            </button>
            {expanded === row.id && <div className="sync-workspace-details">
              {row.details?.map((detail,index) => <div key={index}><small>{detail.label}</small><div>{detail.value}</div></div>)}
              {row.children?.map(child => <div className="sync-workspace-child" key={child.id}><span>{child.title}</span><small>{child.status}</small></div>)}
              {row.actions?.map(action => action.nameInput&&nameEdit?.rowId===row.id&&nameEdit.actionId===action.id?
                <form key={action.id} onSubmit={event=>{event.preventDefault();if(!action.disabled&&nameEdit.value.trim())void act(row.id,action.id,nameEdit.value.trim())}}>
                  <label>Новое имя<input value={nameEdit.value} maxLength={120} required
                    disabled={busy||running||action.disabled} onChange={event=>setNameEdit({...nameEdit,value:event.target.value})}/></label>
                  <button type="submit" disabled={busy||running||action.disabled||!nameEdit.value.trim()}>Сохранить</button>
                  <button type="button" disabled={running} onClick={()=>setNameEdit(undefined)}>Отмена</button>
                </form>:<button key={action.id} type="button" disabled={busy || running || action.disabled}
                  onClick={()=>action.nameInput?setNameEdit({rowId:row.id,actionId:action.id,value:action.nameInput.initial}):void act(row.id,action.id)}>{action.label}</button>)}
            </div>}
          </article>)}
        </div>
      })}
  </WorkspaceDialog>
}
