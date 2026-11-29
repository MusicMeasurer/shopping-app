import 'fake-indexeddb/auto'
import { expect,it,vi } from 'vitest'
import { createStorage } from './storage'
import { createItem } from '../domain/shopping'
import { makeSavedListIntent,type ListOrigin } from './list-intent-origin'
import { createListIntentWorker } from './list-intent-worker'

async function fixture(){
  const name='v2-worker-'+crypto.randomUUID(),accountId=crypto.randomUUID(),localListId='groceries',
    remoteListId=crypto.randomUUID(),operationId=crypto.randomUUID()
  const db=createStorage(name),item={...createItem(localListId,'Milk'),purchased:true}
  await db.bindAccountList(accountId,localListId,remoteListId)
  await db.cacheAccountListMetadata(accountId,[{id:remoteListId,ownerId:accountId,name:'Groceries',kind:'permanent',position:0,revision:2}])
  await db.saveAccountItem(accountId,item)
  await db.recordAccountItemVersion(accountId,remoteListId,item.id,1)
  const origin:ListOrigin={ownerId:accountId,listId:remoteListId,marker:crypto.randomUUID(),issuedAt:new Date().toISOString(),
    snapshot:{kind:'permanent',name:'Groceries',revision:2,items:[{id:item.id,version:1,name:item.name,purchased:true,
      quantity:null,unit:null,createdAt:new Date(item.createdAt).toISOString()}]}}
  expect(await db.cacheAccountListOrigins(accountId,[origin])).toBe(true)
  const saved=await makeSavedListIntent(origin,operationId,'all_purchased')
  const request={accountId,operationId,localListId,remoteListId,name:'Groceries',mode:'all_purchased' as const,createdAt:100}
  const key={accountId,operationId,localListId,remoteListId,kind:'completion' as const}
  await db.queueAccountCompletion(request,false,saved)
  const envelope=(state:'cancelled'|'done'|'partial',effects:number)=>({operation_id:saved.identity.operationId,state,effects,
    terminal_at:state==='partial'?null:new Date().toISOString(),objects:[],lists:[],conflicts:[],decisions:[]})
  return {db,name,item,key,saved,envelope,request}
}
it('recovers a lost reply across restart and cancels using the original server fence',async()=>{
  const {db,name,item,key,saved,envelope}=await fixture()
  const rpc=vi.fn().mockImplementationOnce(async()=>{
    // The local claim must be durable before the first network send.
    expect((await db.readAccountCompletionRequests(key.accountId))[0].v2?.command).toEqual({action:'apply'})
    throw new Error('lost response')
  })
  let worker=createListIntentWorker(db,{rpc} as never,key.accountId,()=>true)
  await expect(worker.advance(key)).rejects.toThrow('lost response')
  await db.close()
  const again=createStorage(name)
  rpc.mockResolvedValueOnce({data:{operation_id:saved.identity.operationId,state:'unknown'},error:null})
  rpc.mockResolvedValueOnce({data:envelope('cancelled',0),error:null})
  worker=createListIntentWorker(again,{rpc} as never,key.accountId,()=>true)
  expect(await worker.advance(key)).toMatchObject({kind:'saved',state:{unknown:true,command:{action:'apply'}}})
  expect(await worker.cancel(key)).toEqual({kind:'cancelled'})
  const args={p_marker:saved.identity.marker,p_operation:saved.identity.operationId}
  expect(rpc.mock.calls).toEqual([
    ['apply_e4_list_intent_v2',{...args,p_payload:saved.payload}],
    ['inspect_e4_list_receipt_v2',{...args,p_nonce:saved.identity.nonce}],
    ['cancel_e4_list_intent_v2',{...args,p_payload:saved.payload}],
  ])
  expect(await again.readAccountItems(key.accountId)).toEqual([item])
  expect(await again.readAccountCompletionRequests(key.accountId)).toEqual([])
  await again.close()
})
it('keeps done receipt durable, avoids stale account replies and never claims cancellation of partial results',async()=>{
  const {db,name,key,saved,envelope}=await fixture()
  let active=true
  const rpc=vi.fn().mockImplementationOnce(async()=>{
    active=false
    return {data:envelope('partial',1),error:null}
  })
  let worker=createListIntentWorker(db,{rpc} as never,key.accountId,()=>active)
  await expect(worker.advance(key)).rejects.toThrow('Аккаунт изменился')
  expect((await db.readAccountCompletionRequests(key.accountId))[0].v2?.receipt).toBeUndefined()
  await db.close()
  const again=createStorage(name)
  active=true
  rpc.mockResolvedValueOnce({data:envelope('partial',1),error:null})
  worker=createListIntentWorker(again,{rpc} as never,key.accountId,()=>active)
  expect(await worker.advance(key)).toMatchObject({kind:'saved',state:{receipt:{state:'partial'},command:undefined}})
  await expect(worker.cancel(key)).rejects.toThrow()
  rpc.mockResolvedValueOnce({data:envelope('done',1),error:null})
  expect(await worker.advance(key)).toMatchObject({kind:'saved',state:{receipt:{state:'done'}}})
  expect(await worker.advance(key)).toMatchObject({kind:'saved',state:{receipt:{state:'done'}}})
  expect(rpc).toHaveBeenCalledTimes(3)
  expect(await again.hasAccountSyncWork(key.accountId)).toBe(true)
  expect((await again.readAccountCompletionRequests(key.accountId))[0].v2?.saved).toEqual(saved)
  await again.close()
})
it('cancels unsent locally without any network request',async()=>{
  const {db,key,item}=await fixture()
  const rpc=vi.fn()
  const worker=createListIntentWorker(db,{rpc} as never,key.accountId,()=>true)
  expect(await worker.cancel(key)).toEqual({kind:'cancelled'})
  expect(await worker.advance(key)).toEqual({kind:'stale'})
  expect(rpc).not.toHaveBeenCalled()
  expect(await db.readAccountItems(key.accountId)).toEqual([item])
  await db.close()
})
