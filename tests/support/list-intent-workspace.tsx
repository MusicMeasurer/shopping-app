import { createAccountSync } from '../../src/data/account-sync'
import { App } from '../../src/App'
import { PurchaseHistory } from '../../src/PurchaseHistory'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { SupabaseClient } from '@supabase/supabase-js'
import { SyncWorkspace } from '../../src/SyncWorkspace'
import { projectIntentReview, projectLegacyIntentReview } from '../../src/list-intent-workspace'
import { createListIntentIntegration, type ListIntentReviewView, type LegacyListIntentReviewView } from '../../src/data/list-intent-integration'
import type { SyncWork } from '../../src/data/list-sync-ledger'
import type { Storage } from '../../src/data/storage'

export function mountListIntentWorkspace(storage:Storage,client:Pick<SupabaseClient,'rpc'|'from'>,accountId:string){
  const container=document.createElement('div')
  document.body.append(container)
  const root=createRoot(container)
  function Harness(){
    const [work,setWork]=useState<SyncWork>()
    const [view,setView]=useState<ListIntentReviewView>()
    const [legacy,setLegacy]=useState<LegacyListIntentReviewView>()
    const refresh=()=>void storage.readListSyncWork(accountId).then(rows=>setWork(rows.find(row=>row.listIntent||row.legacyReview)))
    useEffect(refresh,[])
    const base=work&&{id:work.id,listIds:work.listIds,state:work.phase,
      counted:true,title:'Завершение списка',description:'Требуется сверка.'}
    const row=base&&work?.listIntent?projectIntentReview(base,work.listIntent,view,true):
      base&&work?.legacyReview?projectLegacyIntentReview(base,legacy,true):undefined
    return <SyncWorkspace rows={row?[row]:[]} readiness="confirmed" onClose={()=>root.unmount()} onAction={async(id,action,input)=>{
      if(work?.id!==id)throw new Error('Missing reviewed operation')
      const integration=createListIntentIntegration(storage,client,accountId,()=>true,refresh)
      if(work.legacyReview&&action==='legacy-intent-review'){
        setLegacy(await integration.actions.reviewLegacy?.(work.legacyReview))
      }else if(work.listIntent){
        setView(await integration.actions.run(work.listIntent,work.listIds,action,view,input))
      }else throw new Error('Missing reviewed operation')
    }}/>
  }
  root.render(<Harness/>)
}

/** Actual application workspace in a controlled browser test, no live cloud. */
export async function mountArchivePriorityApp(storage:Storage,accountId:string,lists:{id:string;name:string;kind:'permanent'|'oneoff'}[]){
  const archive=await storage.readAccountArchive(accountId)
  const container=document.createElement('div')
  document.body.replaceChildren(container)
  createRoot(container).render(<App storage={storage} accountId={accountId} accountCloudLists={lists}
    cloudBoundLists={Object.fromEntries(lists.map(row=>[row.id,row.id]))}
    cloudArchive={<PurchaseHistory snapshots={archive}/>} cloudArchiveCount={archive?.length??0}/>)
}

// Browser transport to an allowlisted RPC bridge in the disposable SQL
// runner. Archive reads keep the actual production adapter and validation.
export function makeRecoverySqlClient():Pick<SupabaseClient,'rpc'|'from'>{
  const bridge=window as unknown as {
    recoveryRpc(method:string,args:Record<string,unknown>):Promise<unknown>
    recoveryArchive(table:string,ids:string[],start:number,end:number):Promise<unknown>
  }
  return {rpc:(method:string,args:Record<string,unknown>)=>bridge.recoveryRpc(method,args),
    from:(table:string)=>{
      let ids:string[]=[]
      const query={select:()=>query,eq:()=>query,in:(_column:string,values:string[])=>{ids=values;return query},
        order:()=>query,range:(start:number,end:number)=>bridge.recoveryArchive(table,ids,start,end)}
      return query
    }} as never
}

export function mountNameConflictApp(storage:Storage,client:Pick<SupabaseClient,'rpc'|'from'>,accountId:string,
  lists:{id:string;name:string;kind:'permanent'|'oneoff'}[]){
  const container=document.createElement('div')
  document.body.replaceChildren(container)
  function Harness(){
    const [revision,setRevision]=useState(0)
    return <App storage={storage} accountId={accountId} accountCloudLists={lists}
      cloudBoundLists={Object.fromEntries(lists.map(row=>[row.id,row.id]))} refreshRevision={revision}
      onResolveItemName={async decision=>{
        const listId=decision.change.listId
        await createAccountSync(storage,client,{accountId,localListId:listId,remoteListId:listId,isActive:()=>true}).resolveItemName(decision)
        setRevision(n=>n+1)
      }}/>
  }
  createRoot(container).render(<Harness/>)
}
