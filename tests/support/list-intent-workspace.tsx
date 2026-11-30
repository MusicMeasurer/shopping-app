import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { SupabaseClient } from '@supabase/supabase-js'
import { SyncWorkspace } from '../../src/SyncWorkspace'
import { projectIntentReview } from '../../src/list-intent-workspace'
import { createListIntentIntegration, type ListIntentReviewView } from '../../src/data/list-intent-integration'
import type { SyncWork } from '../../src/data/list-sync-ledger'
import type { Storage } from '../../src/data/storage'

export function mountListIntentWorkspace(storage:Storage,client:Pick<SupabaseClient,'rpc'|'from'>,accountId:string){
  const container=document.createElement('div')
  document.body.append(container)
  const root=createRoot(container)
  function Harness(){
    const [work,setWork]=useState<SyncWork>()
    const [view,setView]=useState<ListIntentReviewView>()
    const refresh=()=>void storage.readListSyncWork(accountId).then(rows=>setWork(rows.find(row=>row.listIntent)))
    useEffect(refresh,[])
    const row=work?.listIntent?projectIntentReview({id:work.id,listIds:work.listIds,state:work.phase,
      counted:true,title:'Завершение списка',description:'Требуется сверка.'},work.listIntent,view,true):undefined
    return <SyncWorkspace rows={row?[row]:[]} readiness="confirmed" onClose={()=>root.unmount()} onAction={async(id,action)=>{
      if(!work?.listIntent||work.id!==id)throw new Error('Missing reviewed operation')
      const integration=createListIntentIntegration(storage,client,accountId,()=>true,refresh)
      setView(await integration.actions.run(work.listIntent,work.listIds,action,view))
    }}/>
  }
  root.render(<Harness/>)
}
