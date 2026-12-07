// Managed SC acceptance: run only after separate cutover approval.
// Ordinary A/B credentials, unique fixtures, no administrator keys.
import 'fake-indexeddb/auto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import { createStorage } from './storage'
import { fetchCloudArchive } from './cloud-archive'
import { flushScOrdinary } from './sc-ordinary-sync'
import { pullSemanticAccountFeed } from './sync-event-runtime'
import type { ScCommand, ScPatch } from './sc-ordinary-contract'

const env = (globalThis as typeof globalThis & { process?: { env: Record<string,string|undefined> } }).process?.env ?? {}
const lab='https://gmrqeubhotjpmtwokfeq.supabase.co'
const id=()=>crypto.randomUUID()
const active=()=>true
const command=(kind:ScCommand['kind'],list_id:string,patch:ScPatch,item_id?:string):ScCommand=>({
  operation_id:id(),kind,list_id,changed_at:new Date().toISOString(),patch,...(item_id?{item_id}:{})
})

describe.skipIf(env.E4_SC_HOSTED!=='true')('managed SC protocol 3 on schema 065',()=>{
  it('proves guarded HTTP, durable exact replay, feed, immutable archive and A/B isolation',async()=>{
    const {E3_LAB_URL:url,E3_LAB_PUBLISHABLE_KEY:key,E3_USER_A_EMAIL:emailA,E3_USER_A_PASSWORD:passA,
      E3_USER_B_EMAIL:emailB,E3_USER_B_PASSWORD:passB}=env
    if(url!==lab||!key?.startsWith('sb_publishable_')||!emailA||!passA||!emailB||!passB||emailA===emailB)
      throw new Error('Pinned lab and distinct test accounts required')
    const options={auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}}
    const a=createClient(url,key,options),b=createClient(url,key,options),anon=createClient(url,key,options)
    const run=id(),listId=id(),otherList=id(),itemId=id(),operationId=id()
    const label='SC CI '+run
    const nameA=label+' offline',nameB=label+' independent'
    let aId='',bId='',ready=false
    let storage:ReturnType<typeof createStorage>|undefined
    const cleanupFailures:string[]=[]
    async function owner(client:SupabaseClient,email:string,password:string){
      const login=await client.auth.signInWithPassword({email,password})
      if(login.error)throw new Error('Test login failed: '+login.error.name)
      const verified=await client.auth.getUser()
      if(verified.error||!verified.data.user||verified.data.user.id!==login.data.user?.id)
        throw new Error('Unverified test account')
      return verified.data.user.id
    }
    const args=(account:string,operations:readonly ScCommand[],version=3)=>({
      p_account:account,p_protocol:version,p_operations:operations
    })
    async function rpc(client:SupabaseClient,method:string,params:Record<string,unknown>){
      const result=await client.rpc(method,params)
      if(result.error)throw new Error(method+' failed: '+result.error.code)
      return result.data
    }
    const refusal=(error:{code:string}|null)=>expect(['42501','PGRST202']).toContain(error?.code)
    async function cleanup(client:SupabaseClient,account:string,list:string,name:string){
      const row=await client.from('shopping_lists').select('id,owner_id,name,deleted_at').eq('id',list).maybeSingle()
      if(row.error)throw new Error('Cannot verify fixture ownership')
      if(!row.data||row.data.deleted_at)return
      if(row.data.owner_id!==account||row.data.id!==list||row.data.name!==name)
        throw new Error('Refusing to delete nonfixture list')
      const result=await rpc(client,'push_e4_account_changes_v3',args(account,[command('list.delete',list,{})]))
      expect(result).toMatchObject({status:'ok',results:[{outcome:'applied',list_id:list}]})
      const remaining=await client.from('shopping_lists').select('id').eq('id',list).is('deleted_at',null)
      expect(remaining.error).toBeNull()
      expect(remaining.data).toEqual([])
      const items=await client.from('shopping_items').select('id').eq('list_id',list).is('deleted_at',null)
      expect(items.error).toBeNull()
      expect(items.data).toEqual([])
    }
    try{
      aId=await owner(a,emailA,passA);bId=await owner(b,emailB,passB)
      expect(aId).not.toBe(bId)
      // No domain writes until both ordinary sessions prove the 065 surface.
      for(const [client,account] of [[a,aId],[b,bId]] as const){
        const legacy=await client.rpc('complete_e4_list',{p_operation:id(),p_list:id(),p_expected_revision:0,p_mode:'delete_list'})
        expect(legacy.error).toMatchObject({code:'55000',message:'No matching historical completion receipt'})
        refusal((await client.rpc('push_e4_account_changes',{p_account:account,p_operations:[]})).error)
        expect(await rpc(client,'push_e4_account_changes_v3',args(account,[],2))).toEqual({status:'update_required',results:[]})
      }
      refusal((await anon.rpc('push_e4_account_changes_v3',args(aId,[],2))).error)
      expect((await b.rpc('push_e4_account_changes_v3',args(aId,[],2))).error).toMatchObject({code:'42501'})
      ready=true
      console.log('SC fixture run:',run)
      const probe=command('list.create',listId,{name:nameA,symbol:'🛒'})
      for(const version of [1,2,9]){
        expect(await rpc(a,'push_e4_account_changes_v3',args(aId,[probe],version))).toEqual({status:'update_required',results:[]})
      }
      expect(await rpc(a,'push_e4_account_changes_v3',{...args(aId,[probe]),p_operations:[probe,{kind:'cloud-add'}]}))
        .toEqual({status:'update_required',results:[]})
      const absent=await a.from('shopping_lists').select('id').eq('id',listId)
      expect(absent.error).toBeNull();expect(absent.data).toEqual([])

      // Independent B fixture; A must not see or mutate it.
      expect(await rpc(b,'push_e4_account_changes_v3',args(bId,[command('list.create',otherList,{name:nameB,symbol:'🛒'})])))
        .toMatchObject({status:'ok',results:[{outcome:'applied',list_id:otherList}]})
      const cross=await a.from('shopping_lists').select('id').eq('id',otherList)
      expect(cross.error).toBeNull();expect(cross.data).toEqual([])
      expect(await rpc(a,'push_e4_account_changes_v3',args(aId,[command('list.update',otherList,{name:nameB+' forbidden'})])))
        .toMatchObject({status:'ok',results:[{outcome:'error',code:'42501'}]})

      const dbName='sc-hosted-'+run
      storage=createStorage(dbName,true)
      await storage.migrateLegacyGuestToProfile();await storage.markGuestCutoverReady()
      await storage.ensureVerifiedAccountProfile(aId)
      expect(await pullSemanticAccountFeed(a,storage,aId,active,undefined,true)).toBe(true)
      const cursor=await storage.readAccountFeedPosition(aId)
      await storage.saveAccountDraftList(aId,{id:listId,name:nameA,kind:'permanent',symbol:'🛒',createdAt:Date.now()})
      const item={id:itemId,listId,name:'SC fixture purchase',quantity:2,unit:'л',purchased:true,createdAt:Date.now()}
      await storage.saveScItemChanges(aId,[item])
      // Fake IndexedDB can enqueue both operations in the same millisecond.
      // Set the explicit test completion clock strictly after its own children.
      const queued=await storage.readScQueue(aId)
      const completionAt=Math.max(Date.now(),...queued.filter(w=>w.localListId===listId).map(w=>Date.parse(w.state.wire.changed_at)+1))
      await storage.queueScComposition({accountId:aId,localListId:listId,remoteListId:listId,name:nameA,
        mode:'marked_only',operationId,createdAt:completionAt,localKind:'permanent'},true,[item])
      const attempts:unknown[]=[]
      let dropped=false
      const transport={
        from:a.from.bind(a),
        rpc:async(method:string,params:Record<string,unknown>)=>{
          const response=await a.rpc(method,params)
          if(method==='push_e4_account_changes_v3'&&(params.p_operations as ScCommand[]).some(op=>op.kind==='list.complete')){
            attempts.push(params.p_operations)
            if(!dropped&&!response.error){
              expect(response.data).toMatchObject({status:'ok',results:[{outcome:'applied',operation_id:operationId}]})
              dropped=true
              throw new Error('SC committed response dropped')
            }
          }
          return response
        }
      } as never
      await expect(flushScOrdinary(storage,transport,aId,active,()=>{},listId)).rejects.toThrow('SC committed response dropped')
      expect(dropped).toBe(true)
      expect((await storage.readScQueue(aId)).filter(w=>w.localListId===listId)).toHaveLength(1)
      await storage.close();storage=createStorage(dbName,true)
      await flushScOrdinary(storage,transport,aId,active,()=>{},listId)
      expect(attempts).toHaveLength(2);expect(attempts[1]).toEqual(attempts[0])
      expect((await storage.readScQueue(aId)).filter(w=>w.localListId===listId)).toEqual([])
      expect((await storage.readAccountDraftLists(aId)).filter(w=>w.id===listId)).toEqual([])
      const completed=await a.from('e4_archive_items').select('source_item_id,name,quantity,unit').eq('source_item_id',itemId)
      expect(completed.error).toBeNull()
      expect(completed.data).toEqual([{source_item_id:itemId,name:'SC fixture purchase',quantity:2,unit:'л'}])
      const otherArchive=await b.from('e4_archive_items').select('source_item_id').eq('source_item_id',itemId)
      expect(otherArchive.error).toBeNull();expect(otherArchive.data).toEqual([])
      expect((await a.from('shopping_lists').update({name:nameA+' forbidden'}).eq('id',listId)).error).toBeTruthy()
      expect(await pullSemanticAccountFeed(a,storage,aId,active,undefined,true)).toBe(true)
      const next=await storage.readAccountFeedPosition(aId)
      expect(cursor).toBeDefined();expect(next).toBeDefined();expect(BigInt(next!)).toBeGreaterThan(BigInt(cursor!))
      expect((await storage.readAccountItems(aId)).some(i=>i.id===itemId)).toBe(false)
      const imported={p_account:aId,p_protocol:3,p_operation:id(),p_snapshot:{source_key:label+' historical',source_list_id:id(),
        name:label+' historical',completed_at:new Date().toISOString(),items:[{name:'SC historical fixture',quantity:null,unit:null}]}}
      expect(await rpc(a,'import_sc_archive_v3',{...imported,p_protocol:2})).toEqual({status:'update_required'})
      const receipt=await rpc(a,'import_sc_archive_v3',imported)
      expect(receipt).toMatchObject({status:'ok',operation_id:imported.p_operation,source_key:imported.p_snapshot.source_key})
      expect(await rpc(a,'import_sc_archive_v3',imported)).toEqual(receipt)
      const history=await a.from('e4_archive_items').select('source_item_id,name').eq('completion_id',receipt.archive_id)
      expect(history.error).toBeNull();expect(history.data).toEqual([{source_item_id:null,name:'SC historical fixture'}])
      const foreignHistory=await b.from('e4_archive_items').select('source_item_id').eq('completion_id',receipt.archive_id)
      expect(foreignHistory.error).toBeNull();expect(foreignHistory.data).toEqual([])
      const foreignWrite=await b.rpc('import_sc_archive_v3',imported)
      expect(foreignWrite.error).toMatchObject({code:'42501'})
      // Exercise the production read adapter and actual SDK Authorization
      // override on ordinary A/B sessions, not just a mocked query builder.
      const aSession=(await a.auth.getSession()).data.session
      const bSession=(await b.auth.getSession()).data.session
      if(!aSession||!bSession)throw new Error('Missing fixture sessions')
      const scoped=await fetchCloudArchive(b,true,{ownerId:aId,accessToken:aSession.access_token,isCurrent:active})
      expect(scoped.find(row=>row.id===receipt.archive_id)?.items).toEqual([{name:'SC historical fixture',quantity:null,unit:null,ordinal:0}])
      const foreign=await fetchCloudArchive(a,true,{ownerId:aId,accessToken:bSession.access_token,isCurrent:active})
      expect(foreign).toEqual([])
      console.log('SC HTTP: incompatible protocol, exact replay, feed, archive and A/B passed; historical fixtures retained by design')
    }finally{
      if(storage)await storage.close()
      if(ready){
        for(const [client,account,list,name] of [[a,aId,listId,nameA],[b,bId,otherList,nameB]] as const){
          try{await cleanup(client,account,list,name)}catch{cleanupFailures.push(list)}
        }
      }
      await Promise.allSettled([a.auth.signOut({scope:'local'}),b.auth.signOut({scope:'local'})])
      if(cleanupFailures.length)throw new Error('Scoped fixture cleanup incomplete: '+cleanupFailures.join(','))
    }
  },120_000)
})
