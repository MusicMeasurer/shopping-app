import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { build } from 'vite'
import type { flushAccountBatch } from '../src/data/account-batch'
import type { createStorage } from '../src/data/storage'
import type { createListIntentWorker } from '../src/data/list-intent-worker'
import type { mountListIntentWorkspace, mountArchivePriorityApp } from './support/list-intent-workspace'
import type { makeSavedListIntent, captureListOrigin } from '../src/data/list-intent-origin'

declare global {
  interface Window {
    recovery: {
      createStorage: typeof createStorage
      flushAccountBatch: typeof flushAccountBatch
      createListIntentWorker: typeof createListIntentWorker
      makeSavedListIntent: typeof makeSavedListIntent
      captureListOrigin: typeof captureListOrigin
      mountListIntentWorkspace: typeof mountListIntentWorkspace
      mountArchivePriorityApp: typeof mountArchivePriorityApp
    }
    recoveryRpc(method:string,args:Record<string,unknown>):Promise<{data:unknown;error:null|string}>
  }
}

async function buildRecoveryHarness(){
  const bundle=await build({
    configFile:false,logLevel:'error',esbuild:{jsx:'automatic'},define:{'process.env.NODE_ENV':'"production"','import.meta.env.VITE_SYNC_EVENTS':'"true"'},
    plugins:[{name:'list-intent-recovery-test',resolveId(id){if(id==='recovery-test'||id.endsWith('/recovery-test'))return '\0recovery-test'},
      load(id){if(id==='\0recovery-test')return `
        import {createStorage} from '/src/data/storage'
        import {flushAccountBatch} from '/src/data/account-batch'
        import {createListIntentWorker} from '/src/data/list-intent-worker'
        import {makeSavedListIntent,captureListOrigin} from '/src/data/list-intent-origin'
        import {mountListIntentWorkspace,mountArchivePriorityApp} from '/tests/support/list-intent-workspace'
        window.recovery={createStorage,flushAccountBatch,createListIntentWorker,makeSavedListIntent,captureListOrigin,mountListIntentWorkspace,mountArchivePriorityApp}
      `}}],
    build:{write:false,lib:{entry:'recovery-test',name:'RecoveryTest',formats:['iife']}},
  })
  const output=(Array.isArray(bundle)?bundle:[bundle]).flatMap(result=>'output' in result?result.output:[])
  const chunk=output.find(row=>row.type==='chunk'&&row.isEntry)
  if(!chunk||chunk.type!=='chunk')throw new Error('Missing test bundle')
  return chunk.code
}

test('a claimed operation stays locked after a lost fence reply until reviewed in WebKit IndexedDB', async ({page})=>{
  const realSQL=process.env.SYNC049_PSQL==='1'
  const accountId=randomUUID(),listId=randomUUID(),marker=randomUUID(),localListId='groceries'
  const key={accountId,localListId,remoteListId:listId,operationId:randomUUID(),kind:'completion' as const}
  const dbName='candidate-049-'+randomUUID(),fencedAt=new Date().toISOString()
  let revision=1,loseFenceReply=true
  const requests:string[]=[]
  const literal=(v:unknown)=>"'"+String(v).replaceAll("'","''")+"'"
  function sql(input:string):string{
    if(!realSQL||process.env.PGDATABASE!=='shoppingapp_recovery_ci'||!['localhost','127.0.0.1'].includes(process.env.PGHOST??''))
      throw new Error('This test requires the disposable PostgreSQL database')
    return execFileSync('psql',['-X','-qAt','-v','ON_ERROR_STOP=1'],{input,encoding:'utf8',timeout:5000}).trim()
  }
  if(realSQL)sql(`INSERT INTO auth.users(id) VALUES ('${accountId}');
    INSERT INTO public.shopping_lists(id,owner_id,name) VALUES ('${listId}','${accountId}','Groceries');`)
  function server(method:string,args:Record<string,unknown>){
    const parameters:Record<string,string[]>={
      capture_e4_list_origin_v2:['p_list'],inspect_e4_list_receipt_v2:['p_marker','p_operation','p_nonce'],
      fence_e4_list_intent_v2:['p_marker','p_operation','p_payload'],inspect_e4_removal_v2:['p_marker','p_list','p_item'],
      snapshot_e4_account_changes:['p_account'],apply_e4_list_intent_v2:['p_marker','p_operation','p_payload'],
    }
    if(!Object.hasOwn(parameters,method))throw new Error('Unexpected server call '+method)
    const call=parameters[method].map(name=>args[name]===null?'null':literal(name==='p_payload'?JSON.stringify(args[name]):args[name]))
    return JSON.parse(sql(`DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','${accountId}',false); END $$;
      SELECT public.${method}(${call.join(',')});`))
  }
  await page.exposeFunction('recoveryRpc',(method:string,args:Record<string,unknown>)=>{
    requests.push(method)
    if(method==='apply_e4_list_intent_v2')return {data:null,error:'apply response lost'}
    const list={id:listId,owner_id:accountId,name:revision===1?'Groceries':'Renamed',kind:'permanent',position:0,revision}
    const unknown={operation_id:args.p_operation,state:'unknown'}
    const mock:Record<string,unknown>={
      capture_e4_list_origin_v2:{owner_id:accountId,list_id:listId,marker,issued_at:fencedAt,
        snapshot:{kind:'permanent',name:'Groceries',revision:1,items:[]}},
      inspect_e4_list_receipt_v2:unknown,inspect_e4_removal_v2:{status:'unknown'},
      fence_e4_list_intent_v2:{status:'fenced',owner_id:accountId,operation_id:args.p_operation,
        source:(args.p_payload as {source:unknown}|undefined)?.source,target:null,fenced_at:fencedAt,receipt:unknown},
      snapshot_e4_account_changes:{position:String(revision),lists:[list],items:[]},
    }
    const data=realSQL?server(method,args):mock[method]
    if(method==='fence_e4_list_intent_v2'&&loseFenceReply){loseFenceReply=false;return {data:null,error:'fence response lost'}}
    return {data,error:null}
  })

  const script=await buildRecoveryHarness()
  try{
    await page.goto('/shopping-app/')
    await page.addScriptTag({content:script})
    const staged=await page.evaluate(async({key,dbName})=>{
      const {createStorage,createListIntentWorker,makeSavedListIntent,captureListOrigin}=window.recovery
      const storage=createStorage(dbName),rpc={rpc:window.recoveryRpc} as never
      const origin=await captureListOrigin(rpc,key.accountId,key.remoteListId,()=>true)
      await storage.bindAccountList(key.accountId,key.localListId,key.remoteListId)
      await storage.cacheAccountListMetadata(key.accountId,[{id:key.remoteListId,ownerId:key.accountId,
        name:origin.snapshot.name,kind:origin.snapshot.kind,position:0,revision:origin.snapshot.revision}])
      if(!await storage.cacheAccountListOrigins(key.accountId,[origin]))throw new Error('Origin did not persist')
      const saved=await makeSavedListIntent(origin,key.operationId,'all_purchased')
      await storage.queueAccountCompletion({...key,mode:'all_purchased',name:origin.snapshot.name,createdAt:1},false,saved)
      const worker=createListIntentWorker(storage,rpc,key.accountId,()=>true)
      let applyError:unknown,fenceError:unknown
      try{await worker.advance(key)}catch(error){applyError=error}
      const first=await worker.reviewClaimed(key)
      if(!first)throw new Error('Missing pre-fence review')
      const early=await worker.confirmClaimedReview(key,first,'accept-current')
      try{await worker.fenceClaimed(key,first.generation)}catch(error){fenceError=error}
      await storage.close()
      return {applyError,fenceError,early,generation:first.generation,saved}
    },{key,dbName})
    expect(staged).toMatchObject({applyError:'apply response lost',fenceError:'fence response lost',early:false})
    await page.reload()
    await page.addScriptTag({content:script})
    revision=2
    if(realSQL)sql(`UPDATE public.shopping_lists SET name='Renamed',revision=revision+1 WHERE id='${listId}';`)
    const recovered=await page.evaluate(async({key,dbName,generation})=>{
      const oldClient=await new Promise<string>((resolve,reject)=>{
        const request=indexedDB.open(dbName,21)
        request.onerror=()=>resolve(request.error?.name??'unknown')
        request.onsuccess=()=>{request.result.close();reject(new Error('Old client opened the new database'))}
        request.onblocked=()=>reject(new Error('Unexpected upgrade block'))
      })
      const storage=window.recovery.createStorage(dbName)
      const worker=window.recovery.createListIntentWorker(storage,{rpc:window.recoveryRpc} as never,key.accountId,()=>true)
      const result=await worker.fenceClaimed(key,generation)
      const review=await worker.reviewClaimed(key)
      if(!review)throw new Error('Missing fenced review')
      const lockedBefore=await storage.hasAccountSyncWork(key.accountId)
      window.recovery.mountListIntentWorkspace(storage,{rpc:window.recoveryRpc} as never,key.accountId)
      return {oldClient,result,review,lockedBefore}
    },{key,dbName,generation:staged.generation})
    expect(recovered).toMatchObject({oldClient:'VersionError',result:{kind:'saved',state:{fence:{operationId:staged.saved.identity.operationId}}},
      review:{receipt:{state:'unknown'},comparison:[{current:{name:'Renamed'}}]},lockedBefore:true})
    const workspace=page.getByRole('dialog',{name:'Синхронизация'})
    await expect(workspace.getByRole('button',{name:'Принять состояние из облака'})).toHaveCount(0)
    await workspace.getByRole('button',{name:'Сверить с облаком'}).click()
    await expect(workspace.getByText('Неизвестен',{exact:true})).toBeVisible()
    await expect(workspace.getByText('Renamed · постоянный',{exact:true})).toBeVisible()
    await workspace.getByRole('button',{name:'Принять состояние из облака'}).click()
    await expect(workspace.getByText('Все данные синхронизированы')).toBeVisible()
    const after=await page.evaluate(async({key,dbName,review})=>{
      const storage=window.recovery.createStorage(dbName)
      const worker=window.recovery.createListIntentWorker(storage,{rpc:window.recoveryRpc} as never,key.accountId,()=>true)
      const acceptedTwice=await worker.confirmClaimedReview(key,review,'accept-current')
      const mappings=await storage.readAccountListMappings(key.accountId)
      const lockedAfter=await storage.hasAccountSyncWork(key.accountId)
      await storage.close()
      return {acceptedTwice,mappings,lockedAfter}
    },{key,dbName,review:recovered.review})
    expect(after).toMatchObject({acceptedTwice:false,lockedAfter:false,mappings:[{metadata:{name:'Renamed'}}]})
    expect(requests.filter(method=>method==='apply_e4_list_intent_v2')).toHaveLength(1)
    if(realSQL){
      const identity=staged.saved.identity
      expect(()=>server('apply_e4_list_intent_v2',{p_marker:identity.marker,p_operation:identity.operationId,
        p_payload:staged.saved.payload})).toThrow('List intent is permanently fenced')
    }
  }finally{
    if(realSQL)sql(`DELETE FROM public.shopping_lists WHERE owner_id='${accountId}'; DELETE FROM auth.users WHERE id='${accountId}';`)
  }
})


test('a lost late-purchase receipt replays after reload without a second purchase', async ({page})=>{
  const realSQL=process.env.SYNC049_PSQL==='1'
  const accountId=randomUUID(),listId=randomUUID(),existingId=randomUUID(),itemId=randomUUID(),operationId=randomUUID()
  const dbName='candidate-051-'+randomUUID(),localListId='groceries',createdAt=Date.parse('2026-01-01T00:00:00Z')
  const fixture={accountId,listId,existingId,itemId,operationId,dbName,localListId,createdAt}
  const requests:Record<string,unknown>[]=[]
  function sql(input:string):string{
    if(process.env.PGDATABASE!=='shoppingapp_recovery_ci'||!['localhost','127.0.0.1'].includes(process.env.PGHOST??''))
      throw new Error('This test requires the disposable PostgreSQL database')
    return execFileSync('psql',['-X','-qAt','-v','ON_ERROR_STOP=1'],{input,encoding:'utf8',timeout:5000}).trim()
  }
  const actor=`DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','${accountId}',false); END $$;`
  if(realSQL)sql(`INSERT INTO auth.users(id) VALUES ('${accountId}');
    INSERT INTO public.shopping_lists(id,owner_id,name) VALUES ('${listId}','${accountId}','Groceries');
    ${actor} SELECT public.apply_e4_item_change(gen_random_uuid(),'${listId}','add','${existingId}','MILK',false,null,2,'l');`)
  const script=await buildRecoveryHarness()
  await page.exposeFunction('recoveryRpc',(method:string,args:Record<string,unknown>)=>{
    expect(method).toBe('add_e4_late_purchase_v2')
    requests.push(args)
    const literal=(value:unknown)=>value===null?'null':"'"+String(value).replaceAll("'","''")+"'"
    const names=['p_operation','p_list','p_item','p_name','p_purchased','p_quantity','p_unit','p_created_at']
    const data=realSQL?JSON.parse(sql(`${actor} SELECT public.add_e4_late_purchase_v2(${names.map(name=>literal(args[name])).join(',')});`)):
      {owner_id:accountId,operation_id:operationId,list_id:listId,item_id:itemId,equivalent_item_id:existingId,
        outcome:'equivalent',list_revision:2,item_version:1}
    return requests.length===1?{data:null,error:'purchase response lost'}:{data,error:null}
  })

  try{
    await page.goto('/shopping-app/')
    await page.addScriptTag({content:script})
    const before=await page.evaluate(async f=>{
      const {createStorage,flushAccountBatch}=window.recovery
      const storage=createStorage(f.dbName)
      await storage.bindAccountList(f.accountId,f.localListId,f.listId)
      const item={id:f.itemId,listId:f.localListId,name:'Milk',quantity:2,unit:'l',purchased:false,createdAt:f.createdAt}
      await storage.saveAccountEdit(f.accountId,{kind:'cloud-add',operationId:f.operationId,localListId:f.localListId,
        remoteListId:f.listId,itemId:item.id,item,recoverEquivalent:true})
      let error:unknown
      try{await flushAccountBatch(storage,{rpc:window.recoveryRpc} as never,f.accountId,()=>true,()=>{})}catch(value){error=value}
      const pending=await storage.readAccountPending(f.accountId)
      await storage.close()
      return {error,pending}
    },fixture)
    expect(before).toMatchObject({error:'purchase response lost',pending:[{operationId,recoverEquivalent:true}]})

    await page.reload()
    await page.addScriptTag({content:script})
    const after=await page.evaluate(async f=>{
      const {createStorage,flushAccountBatch}=window.recovery
      const storage=createStorage(f.dbName)
      const existing={id:f.existingId,listId:f.localListId,name:'MILK',quantity:2,unit:'l',purchased:false,createdAt:f.createdAt}
      await storage.importRemoteOnlyBatch(f.accountId,f.listId,[{item:existing,version:1}])
      await flushAccountBatch(storage,{rpc:window.recoveryRpc} as never,f.accountId,()=>true,()=>{})
      const pending=await storage.readAccountPending(f.accountId)
      const items=await storage.readAccountItems(f.accountId)
      const archive=await storage.readAccountArchive(f.accountId)
      await storage.close()
      return {pending,items:items.map(item=>item.id),archive}
    },fixture)
    expect(after).toEqual({pending:[],items:[existingId],archive:null})
    expect(requests).toEqual([requests[0],requests[0]])
    if(realSQL)expect(sql(`SELECT count(*) FROM public.shopping_items WHERE list_id='${listId}' AND deleted_at IS NULL;`)).toBe('1')
  }finally{
    if(realSQL)sql(`DELETE FROM public.shopping_lists WHERE owner_id='${accountId}'; DELETE FROM auth.users WHERE id='${accountId}';`)
  }
})

test('legacy completion review leaves a prepared operation locked when its list is absent',async({page})=>{
  const accountId=randomUUID(),remoteListId=randomUUID(),operationId=randomUUID(),itemId=randomUUID()
  const key={accountId,remoteListId,localListId:'groceries',operationId},dbName='legacy-review-'+randomUUID()
  const requests:string[]=[]
  await page.exposeFunction('recoveryRpc',(method:string,args:Record<string,unknown>)=>{
    requests.push(method)
    expect(method).toBe('snapshot_e4_account_changes')
    expect(args).toEqual({p_account:accountId})
    return {data:{position:'8',lists:[],items:[]},error:null}
  })
  const script=await buildRecoveryHarness()
  await page.goto('/shopping-app/')
  await page.addScriptTag({content:script})
  await page.evaluate(async({key,dbName,itemId})=>{
    const db=window.recovery.createStorage(dbName)
    await db.bindAccountList(key.accountId,key.localListId,key.remoteListId)
    await db.cacheAccountListMetadata(key.accountId,[{id:key.remoteListId,ownerId:key.accountId,name:'Покупки',
      kind:'permanent',position:0,revision:1}])
    await db.saveAccountItem(key.accountId,{id:itemId,listId:key.localListId,name:'Молоко',purchased:true,createdAt:100})
    await db.queueAccountCompletion({...key,name:'Покупки',mode:'all_purchased',createdAt:100})
    await db.beginAccountCompletion({...key,expectedRevision:1,mode:'all_purchased',createdAt:100,itemIds:[itemId]},true)
    await db.close()
  },{key,dbName,itemId})
  await page.reload()
  await page.addScriptTag({content:script})
  await page.evaluate(({dbName,accountId})=>{
    window.recovery.mountListIntentWorkspace(window.recovery.createStorage(dbName),{rpc:window.recoveryRpc} as never,accountId)
  },{dbName,accountId})
  const workspace=page.getByRole('dialog',{name:'Синхронизация'})
  await workspace.getByRole('button',{name:'Сверить с облаком'}).click()
  await expect(workspace.getByText('Неизвестен',{exact:true})).toBeVisible()
  await expect(workspace.getByText('Список недоступен',{exact:true})).toBeVisible()
  await expect(workspace.getByRole('button',{name:/Снять|Отменить|Принять|Повторить/})).toHaveCount(0)
  expect(requests).toEqual(['snapshot_e4_account_changes'])
  const durable=await page.evaluate(async({dbName,accountId})=>{
    const db=window.recovery.createStorage(dbName)
    try{return {pending:await db.readAccountCompletions(accountId),items:await db.readAccountItems(accountId)}}
    finally{await db.close()}
  },{dbName,accountId})
  expect(durable).toMatchObject({pending:[{operationId,expectedRevision:1}],items:[{id:itemId,name:'Молоко'}]})
})


test('confirmed archive priority is informational, survives reload and does not block independent purchases in WebKit',async({page})=>{
  const accountId=randomUUID(),listId=randomUUID(),foreign=randomUUID(),dbName='archive-priority-'+randomUUID()
  const noticeKey=randomUUID()+':1'
  const script=await buildRecoveryHarness()
  await page.goto('/shopping-app/')
  await page.addScriptTag({content:script})
  await page.evaluate(async({accountId,listId,foreign,dbName,noticeKey})=>{
    const db=window.recovery.createStorage(dbName)
    await db.bindAccountList(accountId,listId,listId)
    await db.cacheAccountListMetadata(accountId,[{id:listId,ownerId:accountId,name:'Independent',kind:'permanent',position:0,revision:1}])
    await db.saveAccountItem(accountId,{id:crypto.randomUUID(),listId,name:'Independent purchase',purchased:false,createdAt:Date.now()})
    await db.close()
    // Presentation boundary: the worker/storage test verifies how this
    // account-scoped notice is created from authenticated archive proof.
    const request=indexedDB.open(dbName)
    const raw=await new Promise<IDBDatabase>((resolve,reject)=>{
      request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)
    })
    await new Promise<void>((resolve,reject)=>{
      const tx=raw.transaction('accountSyncEvents','readwrite')
      tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error)
      const store=tx.objectStore('accountSyncEvents')
      store.put({accountId,activity:[],own:[],archivePriorityNotice:{key:noticeKey,count:1}})
      store.put({accountId:foreign,activity:[],own:[],archivePriorityNotice:{key:'foreign:1',count:99}})
    })
    raw.close()
  },{accountId,listId,foreign,dbName,noticeKey})
  // Restart before first presentation, with real IndexedDB preserved.
  await page.reload()
  await page.addScriptTag({content:script})
  await page.evaluate(({accountId,listId,dbName})=>{
    window.recovery.mountArchivePriorityApp(window.recovery.createStorage(dbName),accountId,[{id:listId,name:'Independent',kind:'permanent'}])
  },{accountId,listId,dbName})
  const notice=page.locator('.list-action-notice').filter({hasText:'Подтверждённый архив сохранён.'})
  await expect(notice).toBeVisible()
  await expect(notice).toContainText('(1)')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('checkbox',{name:'Independent purchase',exact:true})).toBeEnabled()
  await expect(notice).toHaveCount(0,{timeout:10000})
  const persisted=await page.evaluate(async({accountId,foreign,dbName})=>{
    const db=window.recovery.createStorage(dbName)
    try{
      return {local:(await db.readAccountSemanticState(accountId))?.archivePriorityNotice,
        foreign:(await db.readAccountSemanticState(foreign))?.archivePriorityNotice}
    }finally{await db.close()}
  },{accountId,foreign,dbName})
  expect(persisted.local).toBeUndefined()
  expect(persisted.foreign).toEqual({key:'foreign:1',count:99})
})
