// Explicitly dispatched against the pinned managed lab after approved cutover.
import 'fake-indexeddb/auto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import { createCloudList } from './e4-cloud-list-create'
import { captureListOrigin, captureMergeOrigins, createListIntentTransport, listIntentIdentity, makeSavedListIntent } from './list-intent-origin'
import { createListIntentWorker } from './list-intent-worker'
import { createStorage } from './storage'

const env = (globalThis as typeof globalThis & { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}
const lab = 'https://gmrqeubhotjpmtwokfeq.supabase.co'
const active = () => true
const id = () => crypto.randomUUID()

describe.skipIf(env.E4_V2_HOSTED !== 'true')('managed v2 recovery', () => {
  it('exercises consented disposable lists with ordinary A/B credentials', async () => {
    const { E3_LAB_URL:url, E3_LAB_PUBLISHABLE_KEY:key, E3_USER_A_EMAIL:emailA, E3_USER_A_PASSWORD:passA,
      E3_USER_B_EMAIL:emailB, E3_USER_B_PASSWORD:passB } = env
    if (url !== lab || !key?.startsWith('sb_publishable_') || !emailA || !passA || !emailB || !passB)
      throw new Error('Pinned lab and distinct test credentials required')
    const options = { auth: { persistSession:false, autoRefreshToken:false, detectSessionInUrl:false } }
    const a=createClient(url,key,options), b=createClient(url,key,options), anon=createClient(url,key,options)
    const fixtures = new Set<string>()
    async function owner(client:SupabaseClient,email:string,password:string){
      const login=await client.auth.signInWithPassword({email,password})
      if(login.error) throw login.error
      const result=await client.auth.getUser()
      if(result.error||!result.data.user||result.data.user.id!==login.data.user?.id) throw new Error('Unverified test account')
      return result.data.user.id
    }
    const aId=await owner(a,emailA,passA)
    const transport=createListIntentTransport(a,aId,active)
    const origin=(listId:string)=>captureListOrigin(a,aId,listId,active)
    const run=id()
    async function fixture(label:string,kind:'permanent'|'oneoff'='permanent'){
      const list=await createCloudList(a,aId,id(),`v2 CI ${run} ${label}`,kind)
      fixtures.add(list.id)
      return list
    }
    async function item(listId:string,name:string){
      const itemId=id()
      const result=await a.rpc('apply_e4_item_change',{p_operation:id(),p_list:listId,p_action:'add',p_item:itemId,
        p_name:name,p_purchased:true,p_expected_version:null,p_quantity:2,p_unit:'l'})
      if(result.error)throw result.error
      return itemId
    }
    try{
      const bId=await owner(b,emailB,passB)
      expect(aId).not.toBe(bId)
      // No fixture writes before both accounts prove phase and effective access.
      for (const [client,ownerId] of [[a,aId],[b,bId]] as const) {
        const {marker,operationId,nonce}=await listIntentIdentity({ownerId,listId:id(),marker:id()},id())
        const args={p_marker:marker,p_operation:operationId,p_nonce:nonce}
        const probe=await client.rpc('inspect_e4_list_receipt_v2',args)
        if(probe.error)throw new Error('Authenticated v2 read gate failed: '+probe.error.code)
        expect(probe.data).toMatchObject({operation_id:operationId,state:'unknown'})
        expect((await anon.rpc('inspect_e4_list_receipt_v2',args)).error).toBeTruthy()
        const legacy=await client.rpc('complete_e4_list',{p_operation:id(),p_list:id(),p_expected_revision:0,p_mode:'delete_list'})
        expect(legacy.error).toMatchObject({code:'55000',message:'Legacy operation cannot execute after protocol transition'})
      }
      console.log('v2 fixture run:',run)

      const complete=await fixture('completion','oneoff')
      const archived=await item(complete.id,'Milk')
      const snapshot=await origin(complete.id)
      const nonce=id(), key={accountId:aId,localListId:complete.id,remoteListId:complete.id,operationId:nonce,kind:'completion' as const}
      const saved=await makeSavedListIntent(snapshot,nonce,'all_purchased')
      expect((await b.rpc('capture_e4_list_origin_v2',{p_list:complete.id})).error).toMatchObject({code:'42501'})
      const dbName='v2-hosted-'+run
      let storage=createStorage(dbName)
      try{
        await storage.bindAccountList(aId,complete.id,complete.id)
        await storage.cacheAccountListMetadata(aId,[{...complete,revision:snapshot.snapshot.revision}])
        const actual=snapshot.snapshot.items.find(row=>row.id===archived)!
        await storage.importRemoteOnlyBatch(aId,complete.id,[{item:{id:archived,listId:complete.id,name:actual.name,
          purchased:actual.purchased,quantity:actual.quantity??undefined,unit:actual.unit??undefined,createdAt:Date.parse(actual.createdAt)},version:actual.version}])
        expect(await storage.cacheAccountListOrigins(aId,[snapshot])).toBe(true)
        await storage.queueAccountCompletion({...key,name:complete.name,createdAt:Date.now(),mode:'all_purchased'},false,saved)
        const lost={rpc:async(method:string,args:Record<string,unknown>)=>{
          const response=await a.rpc(method,args)
          if(method==='apply_e4_list_intent_v2'&&!response.error)throw new Error('intent reply dropped after commit')
          return response
        }} as never
        await expect(createListIntentWorker(storage,lost,aId,active).advance(key)).rejects.toThrow('intent reply dropped')
        expect(await storage.hasAccountSyncWork(aId)).toBe(true)
        await storage.close()
        storage=createStorage(dbName)
        const worker=createListIntentWorker(storage,a,aId,active)
        await worker.advance(key)
        const done=await transport.inspect(saved)
        expect(done.state).toBe('done')
        expect(await transport.apply(saved)).toEqual(done)
        const archive=await a.from('e4_archive_items').select('source_item_id').eq('source_item_id',archived)
        expect(archive.error).toBeNull()
        expect(archive.data).toEqual([{source_item_id:archived}])
      }finally{await storage.close()}

      const cancel=await fixture('cancel')
      await item(cancel.id,'Bread')
      const cancelled=await makeSavedListIntent(await origin(cancel.id),id(),'all_purchased')
      expect((await transport.cancel(cancelled)).state).toBe('cancelled')
      expect((await transport.apply(cancelled)).state).toBe('cancelled')

      const source=await fixture('merge source'), target=await fixture('merge target')
      await item(source.id,'Eggs')
      await item(target.id,'Coffee')
      const pair=await captureMergeOrigins(a,aId,source.id,target.id,active)
      const merge=await makeSavedListIntent(pair.source,id(),'merge',{target:pair.target,choices:{}})
      const merged=await transport.apply(merge)
      expect(merged.state).toBe('done')
      expect(await transport.apply(merge)).toEqual(merged)

      const blocked=await fixture('fence')
      await item(blocked.id,'Flour')
      const uncertain=await makeSavedListIntent(await origin(blocked.id),id(),'all_purchased')
      expect((await transport.inspect(uncertain)).state).toBe('unknown')
      expect((await transport.fence(uncertain)).fence?.operationId).toBe(uncertain.identity.operationId)
      await expect(transport.apply(uncertain)).rejects.toMatchObject({code:'55000',message:'List intent is permanently fenced'})

      const partial=await fixture('partial')
      const changed=await item(partial.id,'Apples')
      await item(partial.id,'Pears')
      const pending=await makeSavedListIntent(await origin(partial.id),id(),'all_purchased')
      const update=await a.rpc('apply_e4_item_change',{p_operation:id(),p_list:partial.id,p_action:'update',p_item:changed,
        p_name:'Ripe apples',p_purchased:true,p_expected_version:1,p_quantity:2,p_unit:'l'})
      if(update.error)throw update.error
      const part=await transport.apply(pending)
      if(part.state!=='partial')throw new Error('Expected partial completion')
      expect(await transport.cancel(pending)).toEqual(part)
      const issue=part.conflicts.find(row=>row.subject_id===changed)
      if(!issue||typeof issue.conflict_id!=='string'||typeof issue.revision!=='number')throw new Error('Missing partial conflict')
      expect((await transport.resolve(pending,{conflictId:issue.conflict_id,revision:issue.revision,nonce:id(),
        choice:'archive',details:{}})).state).toBe('done')

      const late=await fixture('late')
      const gone=await item(late.id,'Oil')
      const intended=await makeSavedListIntent(await origin(late.id),id(),'all_purchased')
      const deletion=await a.rpc('apply_item_change',{p_operation:id(),p_list:late.id,p_action:'delete',p_item:gone,
        p_name:null,p_purchased:null,p_expected_version:1})
      if(deletion.error)throw deletion.error
      const conflict=await transport.apply(intended)
      if(conflict.state!=='conflict')throw new Error('Expected archived-versus-deleted purchase conflict')
      const choice=conflict.conflicts.find(row=>row.subject_id===gone)
      if(!choice||typeof choice.conflict_id!=='string'||typeof choice.revision!=='number')throw new Error('Missing fixture conflict')
      const decision={conflictId:choice.conflict_id,revision:choice.revision,nonce:id(),choice:'restore_purchase',details:{}}
      const restored=await transport.resolve(intended,decision)
      expect(restored.state).toBe('done')
      expect(await transport.resolve(intended,decision)).toEqual(restored)
      const items=await a.from('shopping_items').select('id').eq('list_id',late.id).is('deleted_at',null)
      expect(items.error).toBeNull()
      expect(items.data).toHaveLength(1)
      expect(items.data?.[0].id).not.toBe(gone)
      const ordered=await fixture('ordered')
      const equivalent=await item(ordered.id,'Sugar')
      const order={p_operation:id(),p_list:ordered.id,p_item:id(),p_name:' sugar ',p_purchased:true,p_quantity:2,p_unit:'l',
        p_created_at:new Date().toISOString()}
      const first=await a.rpc('add_e4_late_purchase_v2',order)
      if(first.error)throw first.error
      expect(first.data).toMatchObject({outcome:'equivalent',equivalent_item_id:equivalent})
      expect((await a.rpc('add_e4_late_purchase_v2',order)).data).toEqual(first.data)
      expect((await a.rpc('add_e4_late_purchase_v2',{...order,p_quantity:3})).error).toMatchObject({code:'22023'})
      const added=await a.rpc('add_e4_late_purchase_v2',{...order,p_operation:id(),p_item:id(),p_quantity:3})
      expect(added.error).toBeNull()
      expect(added.data).toMatchObject({outcome:'added'})
    }finally{
      const cleanup=await Promise.allSettled([...fixtures].map(async listId=>{
        const list=await a.from('shopping_lists').select('id,deleted_at').eq('id',listId).maybeSingle()
        if(list.error)throw list.error
        if(!list.data||list.data.deleted_at)return
        const saved=await makeSavedListIntent(await origin(listId),id(),'delete_list')
        if((await transport.apply(saved)).state!=='done')throw new Error('Fixture cleanup incomplete')
      }))
      cleanup.forEach((result,index)=>{if(result.status==='rejected')console.error('Unclean fixture:',[...fixtures][index])})
      await Promise.allSettled([a.auth.signOut({scope:'local'}),b.auth.signOut({scope:'local'})])
      if(cleanup.some(result=>result.status==='rejected'))throw new Error('Some generated fixtures require scoped cleanup')
    }
  },120_000)
})
