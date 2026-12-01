import { useEffect, useState } from 'react'

export interface ListActionMessage {
  text: string
  at: number
}

export function ListActionNotice({ message, onExpired }: { message: ListActionMessage; onExpired?: () => void }) {
  const [expired, setExpired] = useState(() => Date.now() - message.at >= 5000)
  useEffect(() => {
    const timer = window.setTimeout(() => { setExpired(true); onExpired?.() }, Math.max(0, message.at + 5000 - Date.now()))
    return () => window.clearTimeout(timer)
  }, [message, onExpired])
  return expired ? null : <div className="list-action-notice" role="status">{message.text}</div>
}

/** The archived result is already confirmed; no user decision is required.
 * Start the existing five-second toast only in a visible document. If the
 * page is hidden before delivery, the durable notice is retained for resume. */
export function ArchivePriorityNotice({ count, onPresented }: { count: number; onPresented: () => void }) {
  const [message,setMessage]=useState<ListActionMessage>()
  useEffect(()=>{
    const update=()=>setMessage(document.visibilityState==='visible' ? {
      text:'Подтверждённый архив сохранён. Поздние противоречащие изменения не применены ('+count+').',
      at:Date.now(),
    }:undefined)
    update()
    document.addEventListener('visibilitychange',update)
    return ()=>document.removeEventListener('visibilitychange',update)
  },[count])
  return message ? <ListActionNotice key={message.at} message={message} onExpired={()=>{
    if(document.visibilityState==='visible')onPresented()
  }}/> : null
}
