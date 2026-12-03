import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { buildRecoveryHarness } from './support/recovery-harness'

// These tests exercise real WebKit IndexedDB and explicit document reloads,
// not PWA installation/update. An autoUpdate service worker can reload the
// document during harness injection; keep that separate from this contract.
// The production PWA and its own acceptance tests retain their SW behavior.
test.use({ serviceWorkers: 'block' })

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


for(const visible of [false,true])test('archive priority: real receipt, restart, immutable archive and non-blocking notice (visibility '+visible+')',async({page})=>{
  const accountId=randomUUID(),listId=randomUUID(),otherId=randomUUID(),foreign=randomUUID(),dbName='archive-priority-'+randomUUID(),
    itemId=randomUUID(),otherItemId=randomUUID(),marker=randomUUID(),operationId=randomUUID(),archiveId=randomUUID(),priorOperation=randomUUID()
  const date=new Date().toISOString()
  const fixture={accountId,listId,otherId,foreign,dbName,itemId,otherItemId,marker,operationId,archiveId,priorOperation,date,visible}
  const script=await buildRecoveryHarness()
  await page.goto('/shopping-app/')
  await page.addScriptTag({content:script})
  const first=await page.evaluate(async(f)=>{
    const db=window.recovery.createStorage(f.dbName),now=Date.parse(f.date)
    const original={id:f.itemId,listId:f.listId,name:'Молоко',purchased:true,createdAt:now}
    const independent={id:f.otherItemId,listId:f.otherId,name:'Независимая покупка',purchased:false,createdAt:now}
    const metadata={id:f.listId,ownerId:f.accountId,name:'Исходный список',kind:'permanent' as const,position:0,revision:2}
    const other={id:f.otherId,ownerId:f.accountId,name:'Другой список',kind:'permanent' as const,position:1,revision:1}
    await db.bindAccountList(f.accountId,f.listId,f.listId)
    await db.bindAccountList(f.accountId,f.otherId,f.otherId)
    await db.cacheAccountListMetadata(f.accountId,[metadata,other])
    for(const item of [original,independent]){
      await db.saveAccountItem(f.accountId,item)
      await db.recordAccountItemVersion(f.accountId,item.listId,item.id,1)
    }
    await db.applyAccountFeed(f.accountId,undefined,'10',[
      {entity:'list',listId:f.listId,metadata},{entity:'list',listId:f.otherId,metadata:other},
      {entity:'item',listId:f.listId,itemId:f.itemId,item:{...original,version:1,createdAt:f.date}},
      {entity:'item',listId:f.otherId,itemId:f.otherItemId,item:{...independent,version:1,createdAt:f.date}},
    ],true,()=>true,{kind:'snapshot',accountId:f.accountId,position:'10',changes:[]})
    const base={name:original.name,purchased:true,quantity:null,unit:null,version:1}
    const origin={ownerId:f.accountId,listId:f.listId,marker:f.marker,issuedAt:f.date,
      snapshot:{name:metadata.name,kind:'permanent' as const,revision:2,items:[{...base,id:f.itemId,createdAt:f.date}]}}
    if(!await db.cacheAccountListOrigins(f.accountId,[origin]))throw new Error('Origin did not persist')
    const key={accountId:f.accountId,localListId:f.listId,remoteListId:f.listId,operationId:f.operationId,kind:'completion' as const}
    const saved=await window.recovery.makeSavedListIntent(origin,f.operationId,'none_purchased')
    await db.queueAccountCompletion({...key,name:metadata.name,mode:'none_purchased',createdAt:now},false,saved)
    const receipt={operation_id:saved.identity.operationId,state:'done',effects:1,terminal_at:f.date,conflicts:[],decisions:[],
      objects:[{item_id:f.itemId,list_id:f.listId,base_version:1,final_version:2,outcome:'archived',provenance:'archive_priority',
        base_snapshot:base,final_snapshot:{...base,quantity:2,unit:'л',version:2,deleted:true},archive_id:f.archiveId,
        archive_ordinal:0,destination_list_id:null,destination_item_id:null}],
      lists:[{list_id:f.listId,base_revision:2,final_revision:3,outcome:'preserved',provenance:'applied',target_list_id:null,
        final_snapshot:{available:true,deleted:false,revision:3,name:metadata.name,kind:'permanent',items:{}}}]}
    const rpc=async(method:string)=>{
      if(method==='apply_e4_list_intent_v2')return {data:receipt,error:null}
      throw new Error('Unexpected RPC '+method)
    }
    const from=(table:string)=>{
      const data=table==='e4_archive_completions'?[{id:f.archiveId,owner_id:f.accountId,source_list_id:f.listId,
        source_list_name:metadata.name,operation_id:f.priorOperation,completed_at:f.date}]:
        [{completion_id:f.archiveId,source_item_id:f.itemId,name:original.name,ordinal:0,quantity:2,unit:'л'}]
      const query={select:()=>query,eq:()=>query,in:()=>query,order:()=>query,range:async()=>({data,error:null})}
      return query
    }
    const worker=window.recovery.createListIntentWorker(db,{rpc,from} as never,f.accountId,()=>true)
    const result=await worker.advance(key)
    const notice=(await db.readAccountSemanticState(f.accountId))?.archivePriorityNotice
    const history=await db.readAccountArchive(f.accountId)
    const locked=await db.hasAccountSyncWork(f.accountId)
    await db.close()
    // A separate account fixture is used only to verify isolation of the
    // automatic UI acknowledgement, not to manufacture the local notice.
    const request=indexedDB.open(f.dbName)
    const raw=await new Promise<IDBDatabase>((resolve,reject)=>{
      request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)
    })
    await new Promise<void>((resolve,reject)=>{
      const tx=raw.transaction('accountSyncEvents','readwrite')
      tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error)
      tx.objectStore('accountSyncEvents').put({accountId:f.foreign,activity:[],own:[],archivePriorityNotice:{key:'foreign:1',count:99}})
    })
    raw.close()
    localStorage.setItem('shopping-show-pending-elements',String(f.visible))
    localStorage.setItem('shopping-workspace:'+f.accountId+':list',f.otherId)
    return {result:result.kind,notice,history,locked,serverOperation:saved.identity.operationId}
  },fixture)
  expect(first).toMatchObject({result:'saved',notice:{key:expect.any(String),count:1},locked:true,
    history:[{id:archiveId,operationId:priorOperation,items:[{name:'Молоко',quantity:2,unit:'л'}]}]})
  // Restart with the exact terminal receipt and lock, before reconciliation
  // or presentation. Only a fresh bounded feed may release the parent.
  await page.reload()
  await page.addScriptTag({content:script})
  const reconciled=await page.evaluate(async({fixture:f,serverOperation})=>{
    const db=window.recovery.createStorage(f.dbName)
    const key={accountId:f.accountId,localListId:f.listId,remoteListId:f.listId,operationId:f.operationId,kind:'completion' as const}
    const methods:string[]=[]
    const rpc=async(method:string)=>{
      methods.push(method)
      if(method!=='pull_e4_account_changes_v2')throw new Error('Unexpected RPC '+method)
      return {data:{head:'12',through:'12',events:[
        {event_position:'11',entity:'item',list_id:f.listId,entity_id:f.itemId,deleted:true,snapshot:null,
          semantics:{operation_id:serverOperation,event_reason:'archived',source_name:'Молоко',archive_id:f.archiveId}},
        {event_position:'12',entity:'list',list_id:f.listId,entity_id:f.listId,deleted:false,
          snapshot:{id:f.listId,owner_id:f.accountId,name:'Исходный список',kind:'permanent',position:0,revision:3}},
      ]},error:null}
    }
    const worker=window.recovery.createListIntentWorker(db,{rpc} as never,f.accountId,()=>true)
    const done=await worker.reconcile(key)
    const notice=(await db.readAccountSemanticState(f.accountId))?.archivePriorityNotice
    const history=await db.readAccountArchive(f.accountId)
    const pending=await db.readAccountCompletionRequests(f.accountId)
    await window.recovery.mountArchivePriorityApp(db,f.accountId,[
      {id:f.listId,name:'Исходный список',kind:'permanent'},{id:f.otherId,name:'Другой список',kind:'permanent'}])
    return {done,notice,history,pending,methods}
  },{fixture,serverOperation:first.serverOperation})
  expect(reconciled).toMatchObject({done:true,notice:first.notice,history:first.history,pending:[],methods:['pull_e4_account_changes_v2']})
  const notice=page.locator('.list-action-notice').filter({hasText:'Подтверждённый архив сохранён.'})
  await expect(notice).toBeVisible()
  await expect(notice).toContainText('(1)')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const independent=page.getByRole('checkbox',{name:'Независимая покупка',exact:true})
  await expect(independent).toBeEnabled()
  // React's controlled input is updated only after the IndexedDB write.
  // Click once, then require both the displayed mark and durable queue.
  await independent.click()
  await expect(independent).toBeChecked()
  await expect.poll(async()=>page.evaluate(async(f)=>{
    const db=window.recovery.createStorage(f.dbName)
    try{
      const item=(await db.readAccountItems(f.accountId)).find(row=>row.id===f.otherItemId)
      const pending=await db.readAccountPending(f.accountId)
      return {purchased:item?.purchased,queued:pending.some(op=>op.kind==='cloud-update'&&op.itemId===f.otherItemId&&op.item.purchased)}
    }finally{await db.close()}
  },fixture),{timeout:5000}).toEqual({purchased:true,queued:true})
  await page.getByRole('button',{name:/Архив, 1 завершённых/}).click()
  await expect(page.getByText('Молоко — 2 л',{exact:true})).toHaveCount(1)
  await expect(notice).toHaveCount(0,{timeout:10000})
  const persisted=await page.evaluate(async(f)=>{
    const db=window.recovery.createStorage(f.dbName)
    try{
      return {local:(await db.readAccountSemanticState(f.accountId))?.archivePriorityNotice,
        foreign:(await db.readAccountSemanticState(f.foreign))?.archivePriorityNotice,
        history:await db.readAccountArchive(f.accountId),pending:await db.readAccountCompletionRequests(f.accountId)}
    }finally{await db.close()}
  },fixture)
  expect(persisted).toMatchObject({foreign:{key:'foreign:1',count:99},history:first.history,pending:[]})
  expect(persisted.local).toBeUndefined()
  await page.reload()
  await page.addScriptTag({content:script})
  await page.evaluate(async(f)=>{
    await window.recovery.mountArchivePriorityApp(window.recovery.createStorage(f.dbName),f.accountId,[
      {id:f.listId,name:'Исходный список',kind:'permanent'},{id:f.otherId,name:'Другой список',kind:'permanent'}])
  },fixture)
  await expect(page.getByText('Молоко — 2 л',{exact:true})).toHaveCount(1)
  await expect(notice).toHaveCount(0)
})


test('v2 deletion: named new purchases, stale choice refresh and explicit list preservation after restart',async({page})=>{
  test.setTimeout(60_000)
  const accountId=randomUUID(),listId=randomUUID(),otherId=randomUUID(),otherItemId=randomUUID(),marker=randomUUID(),
    milkId=randomUUID(),breadId=randomUUID(),milkConflict=randomUUID(),breadConflict=randomUUID(),listConflict=randomUUID()
  const key={accountId,remoteListId:listId,localListId:listId,operationId:randomUUID(),kind:'completion' as const}
  const dbName='v2-named-conflict-'+randomUUID(),date=new Date().toISOString()
  const fixture={accountId,listId,otherId,otherItemId,marker,milkId,breadId,key,dbName,date}
  // Controlled RPC with the actual nested 048 observation shape. SQL
  // concurrency and mutation semantics are covered independently.
  const milk={name:'Молоко',purchased:false,quantity:1,unit:'л',version:1,deleted:false}
  const bread={name:'Хлеб',purchased:false,quantity:null,unit:null,version:1,deleted:false}
  const metadata=()=>({id:listId,owner_id:accountId,name:'Удаляемый список',kind:'oneoff',position:0,revision:milk.version+2})
  const other={id:otherId,owner_id:accountId,name:'Другой список',kind:'permanent',position:1,revision:1}
  const itemRow=(id:string,list_id:string,value:typeof milk|typeof bread)=>({
    id,list_id,name:value.name,purchased:value.purchased,quantity:value.quantity,unit:value.unit,version:value.version,created_at:date,
  })
  const liveList=()=>({available:true,deleted:false,revision:metadata().revision,name:metadata().name,kind:metadata().kind,
    items:{[milkId]:{...milk},[breadId]:{...bread}}})
  const itemConflict=(id:string,conflict_id:string,value:typeof milk|typeof bread)=>({
    conflict_id,list_id:listId,subject_kind:'item',subject_id:id,revision:value.version,
    choices:['preserve','delete','archive'],observed:{list_available:true,list_deleted:false,item:{...value}},
  })
  const listIssue=()=>({conflict_id:listConflict,list_id:listId,subject_kind:'list',subject_id:listId,revision:1,
    choices:['preserve'],observed:{[listId]:liveList()}})
  const preserved=(id:string,value:typeof milk|typeof bread)=>{
    const {deleted,...base}=value
    return {item_id:id,list_id:listId,base_version:value.version,final_version:value.version,outcome:'preserved',
      provenance:'resolved',base_snapshot:base,final_snapshot:{...value},archive_id:null,archive_ordinal:null,
      destination_list_id:null,destination_item_id:null}
  }
  let operation='',phase=0
  const objects:ReturnType<typeof preserved>[]=[],decisions:Record<string,unknown>[]=[]
  const receipt=()=>({operation_id:operation,state:phase===4?'done':'conflict',effects:0,terminal_at:phase===4?date:null,
    objects:[...objects],lists:phase===4?[{list_id:listId,base_revision:1,final_revision:metadata().revision,
      outcome:'preserved',provenance:'resolved',target_list_id:null,final_snapshot:liveList()}]:[],
    conflicts:phase<2?[itemConflict(milkId,milkConflict,milk),itemConflict(breadId,breadConflict,bread)]:
      phase===2?[itemConflict(breadId,breadConflict,bread)]:phase===3?[listIssue()]:[],decisions:[...decisions]})
  const calls:{method:string;args:Record<string,unknown>}[]=[]
  await page.exposeFunction('recoveryRpc',(method:string,args:Record<string,unknown>)=>{
    calls.push({method,args})
    if(method==='apply_e4_list_intent_v2'){
      expect(args.p_marker).toBe(marker)
      expect(operation).toBe('')
      operation=String(args.p_operation)
      return {data:receipt(),error:null}
    }
    if(method==='inspect_e4_list_receipt_v2'){
      expect(args.p_operation).toBe(operation)
      return {data:receipt(),error:null}
    }
    if(method==='inspect_e4_removal_v2')return {data:{status:'active',list_id:listId,item_id:null,expired:false,
      revision:metadata().revision,kind:'oneoff'},error:null}
    if(method==='snapshot_e4_account_changes')return {data:{position:String(metadata().revision),lists:[metadata(),other],
      items:[itemRow(milkId,listId,milk),itemRow(breadId,listId,bread),itemRow(otherItemId,otherId,{...bread,name:'Независимая покупка'})]},error:null}
    if(method==='resolve_e4_list_conflict_v2'){
      expect(args).toMatchObject({p_marker:marker,p_operation:operation,p_nonce:key.operationId,p_choice:'preserve',p_details:{}})
      const current=phase<2?milkConflict:phase===2?breadConflict:listConflict
      expect(args.p_conflict).toBe(current)
      expect(args.p_revision).toBe(phase===1?2:1)
      if(phase===0){
        // A concurrent edit invalidated the displayed revision. The
        // server returns a refreshed conflict, not a successful choice.
        milk.version=2;milk.quantity=3;phase=1
        return {data:receipt(),error:null}
      }
      const subject=phase===1?milkId:phase===2?breadId:listId
      if(phase===1)objects.push(preserved(milkId,milk))
      if(phase===2)objects.push(preserved(breadId,bread))
      decisions.push({decision_id:randomUUID(),conflict_id:current,conflict_revision:args.p_revision,choice:'preserve',
        details:{},new_list_id:null,new_item_id:null,result:{choice:'preserve',subject_id:subject}})
      phase++
      return {data:receipt(),error:null}
    }
    throw new Error('Unexpected RPC '+method)
  })
  const script=await buildRecoveryHarness()
  await page.goto('/shopping-app/')
  await page.addScriptTag({content:script})
  await page.evaluate(async f=>{
    const db=window.recovery.createStorage(f.dbName)
    const rpc={rpc:window.recoveryRpc} as never
    const origin={ownerId:f.accountId,listId:f.listId,marker:f.marker,issuedAt:f.date,
      snapshot:{name:'Удаляемый список',kind:'oneoff' as const,revision:1,items:[]}}
    await db.bindAccountList(f.accountId,f.listId,f.listId)
    await db.bindAccountList(f.accountId,f.otherId,f.otherId)
    await db.cacheAccountListMetadata(f.accountId,[
      {id:f.listId,ownerId:f.accountId,name:origin.snapshot.name,kind:'oneoff',position:0,revision:1},
      {id:f.otherId,ownerId:f.accountId,name:'Другой список',kind:'permanent',position:1,revision:1}])
    await db.saveAccountItem(f.accountId,{id:f.otherItemId,listId:f.otherId,name:'Независимая покупка',purchased:false,createdAt:Date.parse(f.date)})
    await db.recordAccountItemVersion(f.accountId,f.otherId,f.otherItemId,1)
    if(!await db.cacheAccountListOrigins(f.accountId,[origin]))throw new Error('Origin did not persist')
    const saved=await window.recovery.makeSavedListIntent(origin,f.key.operationId,'delete_list')
    await db.queueAccountCompletion({...f.key,mode:'delete_list',name:origin.snapshot.name,createdAt:Date.parse(f.date)},false,saved)
    const result=await window.recovery.createListIntentWorker(db,rpc,f.accountId,()=>true).advance(f.key)
    if(result.kind!=='saved'||result.state.receipt?.state!=='conflict')throw new Error('Expected durable conflict')
    await db.close()
  },fixture)
  const mount=async()=>{
    await page.reload()
    await page.addScriptTag({content:script})
    await page.evaluate(f=>{
      window.recovery.mountListIntentWorkspace(window.recovery.createStorage(f.dbName),{rpc:window.recoveryRpc} as never,f.accountId)
    },fixture)
  }
  const workspace=page.getByRole('dialog',{name:'Синхронизация'})
  const read=()=>page.evaluate(async f=>{
    const db=window.recovery.createStorage(f.dbName)
    try{
      const pending=await db.readAccountCompletionRequests(f.accountId)
      return {pending,locked:await db.hasAccountSyncWork(f.accountId),items:await db.readAccountItems(f.accountId),
        archive:await db.readAccountArchive(f.accountId)}
    }finally{await db.close()}
  },fixture)
  const review=async()=>{
    await workspace.getByRole('button',{name:'Сверить с облаком',exact:true}).click()
    await expect(workspace.getByText('Сохранённое намерение',{exact:true})).toBeVisible()
  }
  const choose=async(name:string)=>{
    const button=workspace.getByRole('button',{name:name+' · Сохранить',exact:true})
    await expect(button).toHaveCount(1)
    await button.click()
  }
  await mount()
  await review()
  await expect(workspace.getByRole('button',{name:'Хлеб · Сохранить',exact:true})).toBeVisible()
  await expect(workspace.getByRole('button',{name:'Товар · Сохранить',exact:true})).toHaveCount(0)
  await choose('Молоко')
  await expect.poll(async()=>{const r=await read();return r.pending[0]?.v2?.receipt?.conflicts.find(c=>c.conflict_id===milkConflict)?.revision}).toBe(2)
  const stale=await read()
  expect(stale.locked).toBe(true)
  expect(stale.pending[0].v2?.receipt?.objects).toEqual([])
  expect(stale.archive).toBeNull()
  await mount()
  await review()
  await expect(workspace.getByText(/Молоко · 3 л/)).toBeVisible()
  await choose('Молоко')
  await expect.poll(async()=>(await read()).pending[0]?.v2?.receipt?.objects.length).toBe(1)
  await review()
  await expect(workspace.getByRole('button',{name:'Молоко · Сохранить',exact:true})).toHaveCount(0)
  await choose('Хлеб')
  await expect.poll(async()=>(await read()).pending[0]?.v2?.receipt?.objects.length).toBe(2)
  await review()
  await expect(workspace.getByRole('button',{name:'Удаляемый список · Удалить',exact:true})).toHaveCount(0)
  await choose('Удаляемый список')
  await expect(workspace.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
  const final=await read()
  expect(final.pending).toEqual([])
  expect(final.locked).toBe(false)
  expect(final.archive).toBeNull()
  expect(final.items).toHaveLength(3)
  expect(final.items).toEqual(expect.arrayContaining([
    expect.objectContaining({id:milkId,name:'Молоко',quantity:3,listId}),
    expect.objectContaining({id:breadId,name:'Хлеб',listId}),
    expect.objectContaining({id:otherItemId,name:'Независимая покупка',listId:otherId}),
  ]))
  expect(calls.filter(c=>c.method==='apply_e4_list_intent_v2')).toHaveLength(1)
  expect(calls.filter(c=>c.method==='resolve_e4_list_conflict_v2').map(c=>[c.args.p_conflict,c.args.p_revision])).toEqual([
    [milkConflict,1],[milkConflict,2],[breadConflict,1],[listConflict,1],
  ])
})

test('SYNC-AUTO keeps a dirty editor through remote deletion and reload in WebKit',async({page})=>{
  const accountId=randomUUID(),listId=randomUUID(),itemId=randomUUID(),operationId=randomUUID()
  const dbName='sync-auto-editor-'+randomUUID()
  const now=new Date().toISOString()
  const lists=[{id:listId,owner_id:accountId,name:'Мой список',kind:'permanent',position:0,revision:1}]
  const item={id:itemId,list_id:listId,name:'Чай',quantity:null,unit:null,purchased:false,version:1,created_at:now}
  let removed=false
  await page.exposeFunction('recoveryRpc',()=>removed?{data:{head:'2',through:'2',events:[{
    event_position:'2',list_id:listId,entity_id:itemId,entity:'item',deleted:true,snapshot:null,
    semantics:{operation_id:operationId,event_reason:'deleted',source_name:'Чай'},
  }]},error:null}:{data:{position:'1',lists,items:[item]},error:null})
  const script=await buildRecoveryHarness()
  await page.goto('/shopping-app/')
  await page.addScriptTag({content:script})
  await page.evaluate(async({dbName,accountId})=>{
    const {createStorage,pullSemanticAccountFeed,mountFeatureListApp}=window.recovery
    const db=createStorage(dbName)
    await pullSemanticAccountFeed({rpc:window.recoveryRpc} as never,db,accountId,()=>true)
    await mountFeatureListApp(db,accountId)
  },{dbName,accountId})
  await page.getByRole('button',{name:'Изменить Чай',exact:true}).click()
  const editor=page.getByRole('dialog',{name:'Редактирование товара'})
  await editor.getByLabel('Название').fill('Зелёный чай')
  await editor.getByLabel('Количество').fill('2')
  await editor.getByLabel('Единица измерения').fill('уп.')
  await expect.poll(async()=>page.evaluate(async({dbName,accountId})=>{
    const db=window.recovery.createStorage(dbName)
    try{return (await db.readAccountSemanticState(accountId))?.editorDraft?.unit}
    finally{await db.close()}
  },{dbName,accountId})).toBe('уп.')
  removed=true
  await page.evaluate(async({dbName,accountId})=>{
    const db=window.recovery.createStorage(dbName)
    try{await window.recovery.pullSemanticAccountFeed({rpc:window.recoveryRpc} as never,db,accountId,()=>true)}
    finally{await db.close()}
  },{dbName,accountId})
  await page.reload()
  await page.addScriptTag({content:script})
  await page.evaluate(async({dbName,accountId})=>{
    await window.recovery.mountFeatureListApp(window.recovery.createStorage(dbName),accountId)
  },{dbName,accountId})
  await page.getByRole('button',{name:'Понятно',exact:true}).click()
  const recovered=page.getByRole('dialog',{name:'Несохранённые изменения товара'})
  await expect(recovered).toContainText('Зелёный чай')
  await expect(recovered).toContainText('2 уп.')
  await recovered.getByRole('button',{name:'Сохранить как новую покупку'}).click()
  await expect(recovered).toHaveCount(0)
  await expect(page.getByRole('heading',{name:'Мой список',exact:true})).toBeVisible()
  await expect(page.getByRole('checkbox',{name:'Зелёный чай · 2 уп.'})).toBeVisible()
  const queue=await page.evaluate(async({dbName,accountId})=>{
    const db=window.recovery.createStorage(dbName)
    try{return await db.readAccountPending(accountId)}
    finally{await db.close()}
  },{dbName,accountId})
  expect(queue).toHaveLength(1)
  expect(queue[0]).toMatchObject({kind:'cloud-add',localListId:listId,item:{name:'Зелёный чай',quantity:2,unit:'уп.'}})
  if(queue[0].kind==='cloud-add')expect(queue[0].itemId).not.toBe(itemId)
})
