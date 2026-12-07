// Real WebKit IndexedDB + authenticated PostgreSQL RPC/COMMIT, no managed
// lab or network credentials. Run only on the recovery workflow after 056.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { test,expect,type Page } from '@playwright/test'
import { buildRecoveryHarness } from './support/recovery-harness'
import type { ListOrigin,SavedListIntent,ListIntentMode } from '../src/data/list-intent-origin'

const uid=()=>randomUUID()
const literal=(v:unknown)=>v===null?'null':typeof v==='boolean'||typeof v==='number'?String(v):
  "'"+String(v).replaceAll("'","''")+"'"
function sql(input:string):string{
  if(process.env.SYNC_UI_SQL!=='1'||process.env.PGDATABASE!=='shoppingapp_recovery_ci'||
    !['localhost','127.0.0.1'].includes(process.env.PGHOST??''))throw new Error('Disposable SQL only')
  return execFileSync('psql',['-X','-qAt','-v','ON_ERROR_STOP=1'],{input,encoding:'utf8',timeout:15000}).trim()
}
const asActor=(owner:string,query:string)=>sql(`BEGIN; SET LOCAL ROLE authenticated;
  DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','${owner}',true); END $$;
  ${query}; COMMIT;`)
const allowed:Record<string,readonly string[]>={
  create_e4_list_equivalent_v2:['p_operation','p_name','p_kind','p_symbol'],
  inspect_e4_list_creation_conflict_v2:['p_operation'],
  resolve_e4_list_creation_conflict_v2:['p_operation','p_conflict','p_expected','p_choice','p_new_name'],
  apply_e4_list_symbol_v2:['p_operation','p_list','p_expected_revision','p_symbol'],
  apply_e4_list_sort_v2:['p_operation','p_list','p_sort_mode'],
  add_e4_late_purchase_v2:['p_operation','p_list','p_item','p_name','p_purchased','p_quantity','p_unit','p_created_at'],
  resolve_e4_list_restore_v2:['p_marker','p_operation','p_nonce','p_conflict','p_revision','p_decision_nonce','p_choice','p_details'],
  capture_e4_list_origin_v2:['p_list'],capture_e4_merge_origins_v2:['p_source','p_target'],
  apply_e4_list_intent_v2:['p_marker','p_operation','p_payload'],
  cancel_e4_list_intent_v2:['p_marker','p_operation','p_payload'],
  inspect_e4_list_receipt_v2:['p_marker','p_operation','p_nonce'],
  inspect_e4_removal_v2:['p_marker','p_list','p_item'],
  resolve_e4_list_conflict_v2:['p_marker','p_operation','p_nonce','p_conflict','p_revision','p_decision_nonce','p_choice','p_details'],
  push_e4_account_changes:['p_account','p_operations'],
  push_e4_account_changes_v3:['p_account','p_protocol','p_operations'],
  import_sc_archive_v3:['p_account','p_protocol','p_operation','p_snapshot'],
  snapshot_e4_account_changes:['p_account'],
  pull_e4_account_changes_v2:['p_account','p_after','p_limit','p_through'],
  apply_e4_item_change:['p_operation','p_list','p_action','p_item','p_name','p_purchased','p_expected_version','p_quantity','p_unit'],
  apply_item_change:['p_operation','p_list','p_action','p_item','p_name','p_purchased','p_expected_version'],
  apply_e4_list_metadata:['p_operation','p_list','p_expected_revision','p_name','p_kind','p_position'],
  resolve_e4_item_name_conflict:['p_operation','p_list','p_keep','p_keep_version','p_change','p_change_version','p_name'],
}
function rpc(owner:string,method:string,args:Record<string,unknown>){
  if(!Object.hasOwn(allowed,method)||Object.keys(args).some(k=>!allowed[method].includes(k)))throw new Error('Unexpected RPC '+method)
  if((method==='push_e4_account_changes'||method==='push_e4_account_changes_v3')&&(args.p_account!==owner||!Array.isArray(args.p_operations)||args.p_operations.length<1||args.p_operations.length>50))throw new Error('Invalid batch scope')
  if(method==='import_sc_archive_v3'&&args.p_account!==owner)throw new Error('Invalid archive scope')
  const params=allowed[method].filter(k=>Object.hasOwn(args,k)).map(k=>k+' => '+
    (k==='p_payload'||k==='p_details'||k==='p_expected'||k==='p_operations'||k==='p_snapshot'?literal(JSON.stringify(args[k]))+'::jsonb':literal(args[k])))
  return JSON.parse(asActor(owner,`SELECT public.${method}(${params.join(',')})`))
}
function archive(owner:string,table:string,ids:string[],start:number,end:number){
  if(!ids.length||ids.some(id=>!/^[0-9a-f-]{36}$/.test(id))||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||
    start<0||end<start||end-start>=500)throw new Error('Invalid archive scope')
  const idsSql=ids.map(literal).join(',')
  const select=table==='e4_archive_completions'?
    `SELECT id,owner_id,source_list_id,source_list_name,completed_at,operation_id FROM public.e4_archive_completions
       WHERE owner_id='${owner}' AND id IN (${idsSql}) ORDER BY id`:
    table==='e4_archive_items'?
    `SELECT i.completion_id,i.source_item_id,i.name,i.quantity,i.unit,i.ordinal FROM public.e4_archive_items i
       JOIN public.e4_archive_completions c ON c.id=i.completion_id
       WHERE c.owner_id='${owner}' AND i.completion_id IN (${idsSql}) ORDER BY i.completion_id,i.ordinal`:null
  if(!select)throw new Error('Unexpected archive table')
  return JSON.parse(asActor(owner,`SELECT coalesce(jsonb_agg(to_jsonb(q)),'[]') FROM
    (${select} OFFSET ${start} LIMIT ${end-start+1}) q`))
}
type Kind='permanent'|'oneoff'
type Mode=Exclude<ListIntentMode,'merge'>
type Fixture={accountId:string;listId:string;targetId:string;otherId:string;itemId:string;targetItem:string;otherItem:string;
  dbName:string;operationId:string;kind:Kind;script:string;origins:ListOrigin[]}
const completionKey=(f:Fixture)=>({accountId:f.accountId,localListId:f.listId,remoteListId:f.listId,operationId:f.operationId,kind:'completion' as const})
const mergeKey=(f:Fixture)=>({...completionKey(f),kind:'merge' as const})
async function fresh(page:Page,kind:Kind,body:(f:Fixture)=>Promise<void>,empty=false,initialPurchased=true){
  const accountId=uid(),listId=uid(),targetId=uid(),otherId=uid(),itemId=uid(),targetItem=uid(),otherItem=uid(),dbName='sync-ui-real-'+uid()
  const f:Fixture={accountId,listId,targetId,otherId,itemId,targetItem,otherItem,dbName,operationId:uid(),kind,script:'',origins:[]}
  expect(sql("SELECT phase FROM shoppingapp_sync.protocol;")).toBe('v2')
  expect(sql("SELECT enabled FROM shoppingapp_sync.evidence_gc_control;")).toBe('f')
  sql(`INSERT INTO auth.users(id) VALUES ('${accountId}');
    INSERT INTO public.shopping_lists(id,owner_id,name,kind,position) VALUES
    ('${listId}','${accountId}','Исходный список','${kind}',0),
    ('${targetId}','${accountId}','Список-получатель','permanent',1),
    ('${otherId}','${accountId}','Другой список','permanent',2);`)
  try{
    if(!empty)add(f,listId,itemId,'Молоко',initialPurchased,2,'л')
    add(f,targetId,targetItem,'Чай',false,null,null)
    add(f,otherId,otherItem,'Хлеб',false,null,null)
    await page.exposeFunction('recoveryRpc',(method:string,args:Record<string,unknown>)=>({data:rpc(accountId,method,args),error:null}))
    await page.exposeFunction('recoveryArchive',(table:string,ids:string[],start:number,end:number)=>({data:archive(accountId,table,ids,start,end),error:null}))
    await page.exposeFunction('recoveryList',(id:string)=>{
      if(!/^[0-9a-f-]{36}$/.test(id))throw new Error('Invalid list identity')
      const raw=asActor(accountId,`SELECT coalesce((SELECT to_jsonb(l) FROM public.shopping_lists l
        WHERE id=${literal(id)} AND owner_id=${literal(accountId)} AND deleted_at IS NULL),'null'::jsonb)`)
      return {data:JSON.parse(raw),error:null}
    })
    f.script=await buildRecoveryHarness()
    await page.goto('/shopping-app/')
    await page.addScriptTag({content:f.script})
    f.origins=await page.evaluate(async({accountId,listId,targetId,otherId,dbName})=>{
      const r=window.recovery,client=r.makeRecoverySqlClient(),db=r.createStorage(dbName)
      try{
        const pair=await r.captureMergeOrigins(client,accountId,listId,targetId,()=>true)
        const origins=[pair.source,pair.target,await r.captureListOrigin(client,accountId,otherId,()=>true)]
        for(const [position,origin] of origins.entries()){
          const id=origin.listId
          await db.bindAccountList(accountId,id,id)
          await db.cacheAccountListMetadata(accountId,[{id,ownerId:accountId,name:origin.snapshot.name,
            kind:origin.snapshot.kind,position,revision:origin.snapshot.revision}],{partial:true})
          await db.importRemoteOnlyBatch(accountId,id,origin.snapshot.items.map(i=>({version:i.version,
            item:{id:i.id,listId:id,name:i.name,purchased:i.purchased,quantity:i.quantity??undefined,unit:i.unit??undefined,createdAt:Date.parse(i.createdAt)}})))
        }
        if(!await db.cacheAccountListOrigins(accountId,origins))throw new Error('Origin did not persist')
        return origins
      }finally{await db.close()}
    },f)
    await body(f)
  }finally{
    // Only the UUID generated above in the disposable database.
    sql(`INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('${accountId}'); SELECT shoppingapp_deletion.finish_one();`)
    expect(sql(`SELECT count(*) FROM auth.users WHERE id='${accountId}';`)).toBe('0')
    expect(sql("SELECT enabled FROM shoppingapp_sync.evidence_gc_control;")).toBe('f')
  }
}
function add(f:Fixture,list:string,item:string,name:string,purchased:boolean,quantity:number|null,unit:string|null){
  return rpc(f.accountId,'apply_e4_item_change',{p_operation:uid(),p_list:list,p_action:'add',p_item:item,
    p_name:name,p_purchased:purchased,p_expected_version:null,p_quantity:quantity,p_unit:unit})
}
function changeType(f:Fixture,kind:Kind){
  const revision=Number(sql(`SELECT revision FROM public.shopping_lists WHERE id='${f.listId}';`))
  return rpc(f.accountId,'apply_e4_list_metadata',{p_operation:uid(),p_list:f.listId,p_expected_revision:revision,p_kind:kind})
}
function remoteApply(f:Fixture,saved:SavedListIntent){
  return rpc(f.accountId,'apply_e4_list_intent_v2',{p_marker:saved.identity.marker,p_operation:saved.identity.operationId,p_payload:saved.payload})
}
async function prepare(page:Page,f:Fixture,mode:Mode,remoteMode?:Mode){
  return page.evaluate(async({f,mode,remoteMode,key,remoteNonce})=>{
    const r=window.recovery,db=r.createStorage(f.dbName)
    try{
      const saved=await r.makeSavedListIntent(f.origins[0],key.operationId,mode)
      await db.queueAccountCompletion({...key,name:f.origins[0].snapshot.name,mode,createdAt:Date.now()},false,saved)
      return remoteMode?await r.makeSavedListIntent(f.origins[0],remoteNonce,remoteMode):undefined
    }finally{await db.close()}
  },{f,mode,remoteMode,key:completionKey(f),remoteNonce:uid()})
}
async function advance(page:Page,f:Fixture,key=completionKey(f) as ReturnType<typeof completionKey>|ReturnType<typeof mergeKey>){
  return page.evaluate(async({f,key})=>{
    const r=window.recovery,db=r.createStorage(f.dbName)
    try{return await r.createListIntentWorker(db,r.makeRecoverySqlClient(),f.accountId,()=>true).advance(key)}
    finally{await db.close()}
  },{f,key})
}
async function mount(page:Page,f:Fixture){
  await page.reload();await page.addScriptTag({content:f.script})
  await page.evaluate(f=>{
    const r=window.recovery
    r.mountListIntentWorkspace(r.createStorage(f.dbName),r.makeRecoverySqlClient(),f.accountId)
  },f)
  return page.getByRole('dialog',{name:'Синхронизация'})
}
const review=async(w:ReturnType<Page['getByRole']>)=>{
  await w.getByRole('button',{name:'Сверить с облаком',exact:true}).click()
  await expect(w.getByText('Сохранённое намерение',{exact:true}).first()).toBeVisible()
}
const choose=async(w:ReturnType<Page['getByRole']>,name:string)=>{
  const button=w.getByRole('button',{name,exact:true})
  await expect(button).toHaveCount(1)
  await button.click()
}
const finish=async(w:ReturnType<Page['getByRole']>)=>{
  await choose(w,'Согласовать результат')
  await expect(w.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
}
async function local(page:Page,f:Fixture){
  return page.evaluate(async f=>{
    const db=window.recovery.createStorage(f.dbName)
    try{return {requests:await db.readAccountCompletionRequests(f.accountId),merges:await db.readQueuedListMerges(f.accountId),
      items:await db.readAccountItems(f.accountId),archive:await db.readAccountArchive(f.accountId),
      mappings:await db.readAccountListMappings(f.accountId),locked:await db.hasAccountSyncWork(f.accountId)}}
    finally{await db.close()}
  },f)
}
function archives(f:Fixture){
  return JSON.parse(sql(`SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.completion_id,i.ordinal),'[]')
    FROM public.e4_archive_items i JOIN public.e4_archive_completions c ON c.id=i.completion_id WHERE c.owner_id='${f.accountId}';`))
}
async function assertReleased(page:Page,f:Fixture,active:boolean,count:number,kind?:Kind){
  const state=await local(page,f)
  expect(state.requests).toEqual([]);expect(state.merges).toEqual([]);expect(state.locked).toBe(false)
  const mapping=state.mappings.find(m=>m.remoteListId===f.listId)
  expect(!!mapping?.metadata).toBe(active)
  if(kind)expect(mapping?.metadata?.kind).toBe(kind)
  expect(state.items.filter(i=>i.listId===f.listId)).toHaveLength(count)
  expect(state.items.filter(i=>i.id===f.otherItem)).toHaveLength(1)
  expect(sql(`SELECT count(*) FROM public.shopping_lists WHERE id='${f.listId}' AND deleted_at IS NULL;`)).toBe(active?'1':'0')
  expect(sql(`SELECT count(*) FROM public.shopping_items WHERE list_id='${f.listId}' AND deleted_at IS NULL;`)).toBe(String(count))
  return state
}
test.describe.configure({timeout:90_000})

test('SQL UI: deletion vs new purchases, stale choice refresh and explicit preservation',async({page})=>{
  await fresh(page,'oneoff',async f=>{
    await prepare(page,f,'delete_list')
    const bread=uid()
    add(f,f.listId,f.itemId,'Молоко',false,2,'л');add(f,f.listId,bread,'Булка',false,null,null)
    expect(await advance(page,f)).toMatchObject({kind:'saved',state:{receipt:{state:'conflict'}}})
    let w=await mount(page,f);await review(w)
    await expect(w.getByRole('button',{name:'Булка · Сохранить',exact:true})).toBeVisible()
    rpc(f.accountId,'apply_e4_item_change',{p_operation:uid(),p_list:f.listId,p_action:'update',p_item:f.itemId,
      p_name:'Молоко',p_purchased:false,p_expected_version:1,p_quantity:3,p_unit:'л'})
    await choose(w,'Молоко · Сохранить')
    await expect.poll(async()=>{const r=(await local(page,f)).requests[0]?.v2?.receipt;return r?.conflicts.find(c=>c.subject_id===f.itemId)?.revision}).toBe(2)
    expect((await local(page,f)).requests[0]?.v2?.receipt?.objects).toEqual([])
    w=await mount(page,f);await review(w);await expect(w.getByText(/Молоко · 3 л/)).toBeVisible()
    await choose(w,'Молоко · Сохранить')
    await expect.poll(async()=>(await local(page,f)).requests[0]?.v2?.receipt?.objects.length).toBe(1)
    await review(w);await choose(w,'Булка · Сохранить')
    await expect.poll(async()=>(await local(page,f)).requests[0]?.v2?.receipt?.objects.length).toBe(2)
    await review(w);await expect(w.getByRole('button',{name:'Исходный список · Удалить',exact:true})).toHaveCount(0)
    await choose(w,'Исходный список · Сохранить')
    await expect(w.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
    const result=await assertReleased(page,f,true,2)
    expect(result.items.find(i=>i.id===f.itemId)?.quantity).toBe(3)
    expect(archives(f)).toEqual([])
  },true)
})

for(const [remote,localMode] of [['delete_list','all_purchased'],['all_purchased','delete_list'],
  ['none_purchased','delete_list'],['delete_list','none_purchased']] as const){
  test('SQL UI: oneoff '+remote+' then '+localMode,async({page})=>{
    await fresh(page,'oneoff',async f=>{
      const prior=await prepare(page,f,localMode,remote)
      expect(remoteApply(f,prior!).state).toBe('done')
      const before=archives(f)
      const conflict=remote==='delete_list'&&localMode==='all_purchased'
      expect(await advance(page,f)).toMatchObject({kind:'saved',state:{receipt:{state:conflict?'conflict':'done'}}})
      const w=await mount(page,f)
      if(conflict){
        await review(w)
        await expect(w.getByRole('button',{name:'Молоко · Восстановить отдельную покупку',exact:true})).toHaveCount(0)
        await choose(w,'Молоко · Принять текущее состояние')
        await expect(w.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
      }else await finish(w)
      const state=await assertReleased(page,f,false,0)
      expect(archives(f)).toEqual(before)
      expect(before).toHaveLength(remote==='all_purchased'?1:0)
      expect(state.archive?.flatMap(a=>a.items).length??0).toBe(before.length)
    })
  })
}

for(const [kind,before] of [['permanent',true],['permanent',false],['oneoff',true]] as const){
  test('SQL UI: '+kind+' completion, type change '+(before?'before':'after'),async({page})=>{
    await fresh(page,kind,async f=>{
      const next=kind==='permanent'?'oneoff':'permanent'
      await prepare(page,f,'all_purchased')
      if(before)changeType(f,next)
      expect(await advance(page,f)).toMatchObject({kind:'saved',state:{receipt:{state:kind==='oneoff'?'partial':'done'}}})
      if(!before)changeType(f,next)
      const archived=archives(f);expect(archived).toHaveLength(1)
      const w=await mount(page,f)
      if(kind==='oneoff'){
        await review(w)
        await expect(w.getByRole('button',{name:'Отменить операцию',exact:true})).toHaveCount(0)
        await expect(w.getByRole('button',{name:/Молоко ·/})).toHaveCount(0)
        await choose(w,'Исходный список · Сохранить')
        await expect(w.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
      }else await finish(w)
      const state=await assertReleased(page,f,true,0,next)
      expect(state.archive?.flatMap(a=>a.items)).toEqual([expect.objectContaining({name:'Молоко',quantity:2,unit:'л'})])
      expect(archives(f)).toEqual(archived)
    })
  })
}

for(const scope of ['source','target'] as const){
  test('SQL UI: dependent merge against pending completion on '+scope,async({page})=>{
    await fresh(page,'permanent',async f=>{
      const remote=await page.evaluate(async({f,key,nonce,scope})=>{
        const r=window.recovery,db=r.createStorage(f.dbName)
        try{
          const source=f.origins[0],target=f.origins[1]
          const expected=await db.readLocalListMerge(f.accountId,f.listId,f.targetId)
          const merge=await r.makeSavedListIntent(source,key.operationId,'merge',{target,choices:{}})
          // Completion-first barrier, then release the unsent operation.
          const local=await r.makeSavedListIntent(source,nonce,'all_purchased')
          const localKey={...key,operationId:nonce,kind:'completion' as const}
          await db.queueAccountCompletion({...localKey,name:source.snapshot.name,mode:'all_purchased',createdAt:Date.now()},false,local)
          let refused=false
          try{await db.queueLocalListMerge(f.accountId,expected,new Map(),key.operationId,merge)}catch(error){refused=String(error).includes('Дождитесь завершения операции')}
          if(!refused)throw new Error('Merge overtook completion')
          if((await r.createListIntentWorker(db,r.makeRecoverySqlClient(),f.accountId,()=>true).cancel(localKey)).kind!=='cancelled')
            throw new Error('Unsent cancellation failed')
          await db.queueLocalListMerge(f.accountId,expected,new Map(),key.operationId,merge)
          for(const origin of [source,target]){
            const blocked=await r.makeSavedListIntent(origin,crypto.randomUUID(),'delete_list')
            let rejected=false
            try{await db.queueAccountCompletion({accountId:f.accountId,localListId:origin.listId,remoteListId:origin.listId,
              operationId:blocked.identity.nonce,name:origin.snapshot.name,mode:'delete_list',createdAt:Date.now()},false,blocked)}
            catch(error){rejected=String(error).includes('Объединение')}
            if(!rejected)throw new Error('Deletion overtook merge')
          }
          const independent=(await db.readAccountItems(f.accountId)).find(i=>i.id===f.otherItem)!
          await db.saveAccountItem(f.accountId,{...independent,purchased:true})
          return await r.makeSavedListIntent(scope==='source'?source:target,crypto.randomUUID(),'all_purchased')
        }finally{await db.close()}
      },{f,key:mergeKey(f),nonce:uid(),scope})
      const origin=scope==='source'?f.origins[0]:f.origins[1],item=origin.snapshot.items[0]
      rpc(f.accountId,'apply_e4_item_change',{p_operation:uid(),p_list:origin.listId,p_action:'update',p_item:item.id,
        p_name:item.name,p_purchased:item.purchased,p_expected_version:item.version,p_quantity:4,p_unit:'л'})
      expect(remoteApply(f,remote).state).toBe('conflict')
      expect(await advance(page,f,mergeKey(f))).toMatchObject({kind:'saved',state:{receipt:{state:'conflict',effects:0}}})
      const w=await mount(page,f);await review(w)
      await choose(w,'Исходный список · Пересмотреть объединение')
      await expect(w.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
      const state=await assertReleased(page,f,true,1)
      expect(state.items.find(i=>i.id===f.targetItem)?.listId).toBe(f.targetId)
      expect(state.items.find(i=>i.id===f.otherItem)?.purchased).toBe(true)
      expect(archives(f)).toEqual([])
      expect(rpc(f.accountId,'inspect_e4_list_receipt_v2',{p_marker:remote.identity.marker,p_operation:remote.identity.operationId,
        p_nonce:remote.identity.nonce}).state).toBe('conflict')
      expect(sql(`SELECT count(*) FROM public.shopping_lists WHERE owner_id='${f.accountId}' AND deleted_at IS NULL;`)).toBe('3')
    })
  })
}

for(const cancelFirst of [true,false]){
  test('SQL UI: same-name purchase and cancellation, cancel first '+cancelFirst,async({page})=>{
    await fresh(page,'permanent',async f=>{
      const duplicate=uid(),operationId=uid()
      await page.evaluate(async({f,operationId})=>{
        const db=window.recovery.createStorage(f.dbName)
        try{
          const item=(await db.readAccountItems(f.accountId)).find(i=>i.id===f.itemId)!
          await db.saveAccountEdit(f.accountId,{kind:'cloud-delete',operationId,itemId:item.id,localListId:f.listId,
            remoteListId:f.listId,base:item,expectedVersion:1})
          if((await db.readAccountItems(f.accountId)).some(i=>i.id===item.id))throw new Error('Local deletion not queued')
        }finally{await db.close()}
      },{f,operationId})
      const cancel=()=>page.evaluate(async({f,operationId})=>{
        const db=window.recovery.createStorage(f.dbName)
        try{return await db.cancelUnsentAccountItemEdit(f.accountId,operationId,f.itemId)}finally{await db.close()}
      },{f,operationId})
      if(cancelFirst)expect(await cancel()).toBe('cancelled')
      rpc(f.accountId,'apply_item_change',{p_operation:uid(),p_list:f.listId,p_action:'add',p_item:duplicate,
        p_name:'Молоко',p_purchased:false,p_expected_version:null})
      if(!cancelFirst)expect(await cancel()).toBe('cancelled')
      await page.reload();await page.addScriptTag({content:f.script})
      await page.evaluate(async f=>{
        const r=window.recovery,db=r.createStorage(f.dbName),client=r.makeRecoverySqlClient()
        const batch=await r.readSyncEventBatch(client,f.accountId,undefined,()=>true)
        if(batch.kind!=='snapshot')throw new Error('Expected snapshot')
        if(!await db.applyAccountFeed(f.accountId,undefined,batch.position,batch.changes,true,()=>true,batch))
          throw new Error('Snapshot not applied')
        localStorage.setItem('shopping-workspace:'+f.accountId+':list',f.listId)
        r.mountNameConflictApp(db,client,f.accountId,f.origins.map(o=>({id:o.listId,name:o.snapshot.name,kind:o.snapshot.kind})))
      },f)
      // Cloud name conflicts use the unified sync indicator/workspace;
      // the old role=img marker is intentionally guest-only.
      expect((await local(page,f)).items.filter(i=>i.listId===f.listId).map(i=>i.id).sort()).toEqual([f.itemId,duplicate].sort())
      const marker=page.getByRole('navigation',{name:'Списки покупок'}).getByRole('button',{
        name:'Конфликт синхронизации — Исходный список',exact:true})
      await expect(marker).toBeVisible()
      await page.getByRole('list',{name:'Совпадения названий'}).getByRole('button').click()
      const workspace=page.getByRole('dialog',{name:'Синхронизация',exact:true})
      await expect(workspace.getByRole('group',{name:'Конфликты',exact:true})).toBeVisible()
      await expect(workspace.getByLabel('Незавершённые операции')).toHaveText('1')
      await workspace.getByRole('button',{name:'Разрешить совпадение',exact:true}).click()
      const dialog=page.getByRole('dialog',{name:'Совпадение названий'})
      await dialog.getByRole('region',{name:/^Позиция/}).filter({hasText:'Не куплено'}).getByRole('button',{name:'Переименовать'}).click()
      await dialog.getByLabel('Новое название').fill('Молоко отдельно')
      await dialog.getByRole('button',{name:'Сохранить название'}).click()
      await expect(dialog).toHaveCount(0)
      await expect(marker).toHaveCount(0)
      await workspace.getByRole('button',{name:'Закрыть синхронизацию',exact:true}).click()
      await expect(page.getByRole('checkbox',{name:'Молоко отдельно',exact:true})).toBeVisible()
      const state=await assertReleased(page,f,true,2)
      expect(state.items.find(i=>i.id===duplicate)?.name).toBe('Молоко отдельно')
      expect(state.items.find(i=>i.id===f.itemId)?.name).toBe('Молоко')
      expect(sql(`SELECT name FROM public.shopping_items WHERE id='${duplicate}' AND deleted_at IS NULL;`)).toBe('Молоко отдельно')
      expect(archives(f)).toEqual([])
    })
  })
}


// A newer purchase version must never be silently archived by an old
// intention; if the archive already exists it is immutable, in both orders.
for(const newerFirst of [true,false]){
  test('SQL UI: competing archive versions, newer first '+newerFirst,async({page})=>{
    await fresh(page,'permanent',async f=>{
      await prepare(page,f,'all_purchased')
      rpc(f.accountId,'apply_e4_item_change',{p_operation:uid(),p_list:f.listId,p_action:'update',p_item:f.itemId,
        p_name:'Молоко',p_purchased:true,p_expected_version:1,p_quantity:3,p_unit:'л'})
      const newer=await page.evaluate(async({f,nonce})=>{
        const r=window.recovery
        const origin=await r.captureListOrigin(r.makeRecoverySqlClient(),f.accountId,f.listId,()=>true)
        return r.makeSavedListIntent(origin,nonce,'all_purchased')
      },{f,nonce:uid()})
      let before:unknown[]
      if(newerFirst){
        expect(remoteApply(f,newer).state).toBe('done')
        before=archives(f)
        expect(before).toEqual([expect.objectContaining({source_item_id:f.itemId,quantity:3,unit:'л'})])
        const result=await advance(page,f)
        expect(result).toMatchObject({kind:'saved',state:{receipt:{state:'done',objects:[{provenance:'archive_priority'}]}}})
        const w=await mount(page,f)
        await expect(w.getByRole('button',{name:'Сверить с облаком',exact:true})).toHaveCount(0)
        await finish(w)
      }else{
        expect(await advance(page,f)).toMatchObject({kind:'saved',state:{receipt:{state:'conflict'}}})
        expect(archives(f)).toEqual([])
        const w=await mount(page,f)
        await review(w)
        await expect(w.getByText(/Молоко · 2 л.*Молоко · 3 л/)).toBeVisible()
        await choose(w,'Молоко · Переместить в архив')
        await expect(w.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
        before=archives(f)
        expect(before).toEqual([expect.objectContaining({source_item_id:f.itemId,quantity:3,unit:'л'})])
        expect(remoteApply(f,newer)).toMatchObject({state:'done',objects:[{provenance:'equivalent'}]})
      }
      const state=await assertReleased(page,f,true,0,'permanent')
      expect(archives(f)).toEqual(before)
      expect(state.archive?.flatMap(a=>a.items)).toEqual([expect.objectContaining({name:'Молоко',quantity:3,unit:'л'})])
    })
  })
}

// A changed mark alters marked-only completion but not all-purchased.
for(const mode of ['marked_only','all_purchased'] as const){
  test('SQL UI: mark changed before '+mode,async({page})=>{
    await fresh(page,'permanent',async f=>{
      await prepare(page,f,mode)
      rpc(f.accountId,'apply_e4_item_change',{p_operation:uid(),p_list:f.listId,p_action:'update',p_item:f.itemId,
        p_name:'Молоко',p_purchased:true,p_expected_version:1,p_quantity:2,p_unit:'л'})
      const conflict=mode==='marked_only'
      expect(await advance(page,f)).toMatchObject({kind:'saved',state:{receipt:{state:conflict?'conflict':'done'}}})
      const w=await mount(page,f)
      if(conflict){
        expect(archives(f)).toEqual([])
        await review(w)
        await expect(w.getByText(/Молоко · 2 л · не куплено.*Молоко · 2 л · куплено/)).toBeVisible()
        await choose(w,'Молоко · Переместить в архив')
        await expect(w.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
      }else await finish(w)
      const state=await assertReleased(page,f,true,0,'permanent')
      expect(archives(f)).toEqual([expect.objectContaining({source_item_id:f.itemId,quantity:2,unit:'л'})])
      expect(state.archive?.flatMap(a=>a.items)).toEqual([expect.objectContaining({name:'Молоко',quantity:2,unit:'л'})])
    },false,false)
  })
}

test('SQL UI: ordinary deletion first, explicit independent purchase recovery',async({page})=>{
  await fresh(page,'permanent',async f=>{
    await prepare(page,f,'all_purchased')
    rpc(f.accountId,'apply_item_change',{p_operation:uid(),p_list:f.listId,p_action:'delete',p_item:f.itemId,
      p_name:null,p_purchased:null,p_expected_version:1})
    const tombstone=sql(`SELECT row_to_json(i)::text FROM public.shopping_items i WHERE id='${f.itemId}';`)
    expect(await advance(page,f)).toMatchObject({kind:'saved',state:{receipt:{state:'conflict'}}})
    const w=await mount(page,f);await review(w)
    await choose(w,'Молоко · Восстановить отдельную покупку')
    await expect(w.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
    const state=await assertReleased(page,f,true,1,'permanent')
    const restored=state.items.find(i=>i.listId===f.listId)!
    expect(restored.id).not.toBe(f.itemId)
    expect(restored).toMatchObject({name:'Молоко',quantity:2,unit:'л'})
    expect(sql(`SELECT id FROM public.shopping_items WHERE list_id='${f.listId}' AND deleted_at IS NULL;`)).toBe(restored.id)
    expect(sql(`SELECT row_to_json(i)::text FROM public.shopping_items i WHERE id='${f.itemId}';`)).toBe(tombstone)
    expect(archives(f)).toEqual([])
    await mount(page,f)
    await expect(page.getByRole('dialog',{name:'Синхронизация'}).getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
    expect((await local(page,f)).items.filter(i=>i.listId===f.listId)).toEqual([restored])
  })
})

test('SQL UI: delayed permanent completion preserves independent new purchase and equivalent retry',async({page})=>{
  await fresh(page,'permanent',async f=>{
    const prior=await prepare(page,f,'all_purchased','all_purchased')
    const extra=uid()
    add(f,f.listId,extra,'Новая покупка',false,4,'шт.')
    expect(remoteApply(f,prior!).state).toBe('done')
    const confirmed=archives(f)
    expect(confirmed).toEqual([expect.objectContaining({source_item_id:f.itemId,quantity:2,unit:'л'})])
    expect(await advance(page,f)).toMatchObject({kind:'saved',state:{receipt:{state:'done',objects:[{provenance:'equivalent'}]}}})
    const w=await mount(page,f);await finish(w)
    const state=await assertReleased(page,f,true,1,'permanent')
    expect(state.items.find(i=>i.id===extra)).toMatchObject({name:'Новая покупка',purchased:false,quantity:4,unit:'шт.'})
    expect(state.archive?.flatMap(a=>a.items)).toEqual([expect.objectContaining({name:'Молоко',quantity:2,unit:'л'})])
    expect(remoteApply(f,prior!).state).toBe('done')
    expect(archives(f)).toEqual(confirmed)
    await mount(page,f)
    await expect(page.getByRole('dialog',{name:'Синхронизация'}).getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
    expect((await local(page,f)).items.filter(i=>i.listId===f.listId)).toEqual(state.items.filter(i=>i.listId===f.listId))
  })
})


// Reverse delivery: a completion saved before another device's merge must
// never archive the moved purchase or restore the original list implicitly.
test('SQL UI: confirmed merge before delayed source completion',async({page})=>{
  await fresh(page,'permanent',async f=>{
    await prepare(page,f,'all_purchased')
    const merge=await page.evaluate(async({f,nonce})=>{
      const r=window.recovery
      return await r.makeSavedListIntent(f.origins[0],nonce,'merge',{target:f.origins[1],choices:{}})
    },{f,nonce:uid()})
    const merged=remoteApply(f,merge)
    expect(merged.state).toBe('done')
    const moved=merged.objects.find((o:{item_id:string})=>o.item_id===f.itemId)?.destination_item_id
    expect(typeof moved).toBe('string')
    expect(moved).not.toBe(f.itemId)
    expect(sql(`SELECT count(*) FROM public.shopping_items WHERE id='${moved}' AND list_id='${f.targetId}' AND deleted_at IS NULL;`)).toBe('1')
    const destinationBefore=sql(`SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]') FROM public.shopping_items i WHERE list_id='${f.targetId}' AND deleted_at IS NULL;`)
    const originalBefore=sql(`SELECT row_to_json(l)::text FROM public.shopping_lists l WHERE id='${f.listId}';`)
    expect(await advance(page,f)).toMatchObject({kind:'saved',state:{receipt:{state:'conflict'}}})
    let w=await mount(page,f);await review(w)
    await expect(w.getByText('Список объединён',{exact:true})).toBeVisible()
    await expect(w.getByRole('button',{name:'Молоко · Восстановить отдельную покупку',exact:true})).toHaveCount(0)
    await choose(w,'Молоко · Принять текущее состояние')
    await expect.poll(async()=>(await local(page,f)).requests[0]?.v2?.receipt?.conflicts.some(c=>c.subject_kind==='list')).toBe(true)
    expect(archives(f)).toEqual([])
    // The remaining list decision survives a restart and is not inferred
    // from the already-resolved item conflict.
    w=await mount(page,f);await review(w)
    await choose(w,'Исходный список · Принять текущее состояние')
    await expect(w.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
    const state=await assertReleased(page,f,false,0)
    expect(state.items.filter(i=>i.listId===f.targetId).map(i=>i.id).sort()).toEqual([moved,f.targetItem].sort())
    expect(state.items.find(i=>i.id===moved)).toMatchObject({name:'Молоко',purchased:true,quantity:2,unit:'л'})
    expect(sql(`SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]') FROM public.shopping_items i WHERE list_id='${f.targetId}' AND deleted_at IS NULL;`)).toBe(destinationBefore)
    expect(sql(`SELECT row_to_json(l)::text FROM public.shopping_lists l WHERE id='${f.listId}';`)).toBe(originalBefore)
    expect(archives(f)).toEqual([])
    await mount(page,f)
    await expect(page.getByRole('dialog',{name:'Синхронизация'}).getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
    expect((await local(page,f)).items.filter(i=>i.listId===f.targetId)).toEqual(state.items.filter(i=>i.listId===f.targetId))
  })
})


// A restored list is a separate identity. A name collision must not
// silently merge lists, overwrite the existing list or claim completion.
// The collision branch is a safety regression, not acceptance of its UX.
for(const occupied of [false,true]){
  test('SQL UI: independent list recovery, original name occupied '+occupied,async({page})=>{
    await fresh(page,'permanent',async f=>{
      const deletion=await prepare(page,f,'all_purchased','delete_list')
      expect(remoteApply(f,deletion!).state).toBe('done')
      const original=sql(`SELECT row_to_json(l)::text FROM public.shopping_lists l WHERE id='${f.listId}';`)
      expect(await advance(page,f)).toMatchObject({kind:'saved',state:{receipt:{state:'conflict'}}})
      let w=await mount(page,f);await review(w)
      await choose(w,'Молоко · Принять текущее состояние')
      await expect.poll(async()=>(await local(page,f)).requests[0]?.v2?.receipt?.conflicts
        .some(c=>c.subject_kind==='list'&&c.choices.includes('restore_list')),{timeout:15000}).toBe(true)
      if(occupied){
        const revision=Number(sql(`SELECT revision FROM public.shopping_lists WHERE id='${f.targetId}';`))
        rpc(f.accountId,'apply_e4_list_metadata',{p_operation:uid(),p_list:f.targetId,p_expected_revision:revision,p_name:'Исходный список'})
      }
      const target=sql(`SELECT row_to_json(l)::text FROM public.shopping_lists l WHERE id='${f.targetId}';`)
      const targetItem=sql(`SELECT row_to_json(i)::text FROM public.shopping_items i WHERE id='${f.targetItem}';`)
      w=await mount(page,f);await review(w)
      await choose(w,'Исходный список · Восстановить отдельный список')
      if(occupied){
        await expect(w.getByRole('alert')).toBeVisible({timeout:15000})
        await expect(w.getByText('Все данные синхронизированы',{exact:true})).toHaveCount(0)
        const state=await local(page,f)
        expect(state.requests).toHaveLength(1)
        expect(state.locked).toBe(true)
        expect(state.requests[0].v2?.receipt?.conflicts.some(c=>c.subject_kind==='list')).toBe(true)
        expect(sql(`SELECT count(*) FROM public.shopping_lists WHERE owner_id='${f.accountId}' AND deleted_at IS NULL;`)).toBe('2')
        w=await mount(page,f)
        await expect(w.getByLabel('Незавершённые операции')).toHaveText('1')
        await expect(w.getByText('Все данные синхронизированы',{exact:true})).toHaveCount(0)
      }else{
        await expect(w.getByText('Все данные синхронизированы',{exact:true})).toBeVisible({timeout:15000})
        const state=await assertReleased(page,f,false,0)
        const restored=state.mappings.find(m=>m.metadata?.name==='Исходный список')
        expect(restored?.remoteListId).toBeTruthy()
        expect([f.listId,f.targetId,f.otherId]).not.toContain(restored?.remoteListId)
        const id=restored!.remoteListId
        expect(sql(`SELECT id FROM public.shopping_lists WHERE owner_id='${f.accountId}' AND name='Исходный список' AND deleted_at IS NULL;`)).toBe(id)
        expect(sql(`SELECT count(*) FROM public.shopping_items WHERE list_id='${id}' AND deleted_at IS NULL;`)).toBe('0')
        expect(state.items.filter(i=>i.listId===restored!.localListId)).toEqual([])
        w=await mount(page,f)
        await expect(w.getByText('Все данные синхронизированы',{exact:true})).toBeVisible()
        expect(sql(`SELECT count(*) FROM public.shopping_lists WHERE owner_id='${f.accountId}' AND name='Исходный список' AND deleted_at IS NULL;`)).toBe('1')
      }
      expect(sql(`SELECT row_to_json(l)::text FROM public.shopping_lists l WHERE id='${f.listId}';`)).toBe(original)
      expect(sql(`SELECT row_to_json(l)::text FROM public.shopping_lists l WHERE id='${f.targetId}';`)).toBe(target)
      expect(sql(`SELECT row_to_json(i)::text FROM public.shopping_items i WHERE id='${f.targetItem}';`)).toBe(targetItem)
      expect(archives(f)).toEqual([])
    })
  })
}


// Only the new behavior is repeated with 057–060 installed. The original
// 056 regression suite remains unchanged and is not run a second time.
if(process.env.SYNC_UI_FEATURES==='1'){
  test('feature-on: saved restore shows reviewed properties and accepts an edited independent name',async({page})=>{
    await fresh(page,'permanent',async f=>{
      const deletion=await prepare(page,f,'all_purchased','delete_list')
      expect(remoteApply(f,deletion!).state).toBe('done')
      const original=sql(`SELECT row_to_json(l)::text FROM public.shopping_lists l WHERE id='${f.listId}';`)
      expect(await advance(page,f)).toMatchObject({kind:'saved',state:{receipt:{state:'conflict'}}})
      let w=await mount(page,f);await review(w)
      await choose(w,'Молоко · Принять текущее состояние')
      await expect.poll(async()=>(await local(page,f)).requests[0]?.v2?.receipt?.conflicts
        .some(c=>c.subject_kind==='list'&&c.choices.includes('restore_list'))).toBe(true)
      const revision=Number(sql(`SELECT revision FROM public.shopping_lists WHERE id='${f.targetId}';`))
      rpc(f.accountId,'apply_e4_list_metadata',{p_operation:uid(),p_list:f.targetId,p_expected_revision:revision,p_name:'Исходный список',p_kind:'oneoff'})
      rpc(f.accountId,'apply_e4_list_symbol_v2',{p_operation:uid(),p_list:f.targetId,p_expected_revision:revision+1,p_symbol:'🎁'})
      rpc(f.accountId,'create_e4_list_equivalent_v2',{p_operation:uid(),p_name:'Исходный список (2)',p_kind:'permanent',p_symbol:'🛒'})
      const target=sql(`SELECT row_to_json(l)::text FROM public.shopping_lists l WHERE id='${f.targetId}';`)
      const targetItem=sql(`SELECT row_to_json(i)::text FROM public.shopping_items i WHERE id='${f.targetItem}';`)
      const archiveBefore=archives(f)
      w=await mount(page,f);await review(w)
      await choose(w,'Исходный список · Восстановить пустой список')
      await expect(w.getByRole('button',{name:'Сохранить свойства существующего списка',exact:true})).toBeVisible()
      await expect(w.getByRole('button',{name:'Применить свойства восстанавливаемого списка',exact:true})).toBeVisible()
      await choose(w,'Сохранить оба списка')
      await expect(w.getByLabel('Новое имя')).toHaveValue('Исходный список (3)')
      await w.getByLabel('Новое имя').fill('Восстановленный список')
      await w.getByRole('button',{name:'Сохранить',exact:true}).click()
      await expect(w.getByText('Все данные синхронизированы',{exact:true})).toBeVisible({timeout:15000})
      const state=await assertReleased(page,f,false,0)
      const restored=state.mappings.find(m=>m.metadata?.name==='Восстановленный список')
      expect(restored?.metadata).toMatchObject({kind:'permanent',symbol:'🛒'})
      expect(state.items.filter(i=>i.listId===restored?.localListId)).toEqual([])
      expect(sql(`SELECT row_to_json(l)::text FROM public.shopping_lists l WHERE id='${f.listId}';`)).toBe(original)
      expect(sql(`SELECT row_to_json(l)::text FROM public.shopping_lists l WHERE id='${f.targetId}';`)).toBe(target)
      expect(sql(`SELECT row_to_json(i)::text FROM public.shopping_items i WHERE id='${f.targetItem}';`)).toBe(targetItem)
      expect(archives(f)).toEqual(archiveBefore)
    })
  })

  test('feature-on: symbol and per-list sorting persist offline/restart and equivalent draft purchases reconcile on real SQL',async({page})=>{
    await fresh(page,'permanent',async f=>{
      add(f,f.listId,uid(),'Апельсин',false,3,'шт')
      const syncSnapshot=async(dbName:string)=>page.evaluate(async({dbName,accountId})=>{
        const r=window.recovery,db=r.createStorage(dbName)
        try{
          const batch=await r.readSyncEventBatch(r.makeRecoverySqlClient(),accountId,undefined,()=>true)
          if(batch.kind!=='snapshot')throw new Error('Expected actual SQL snapshot')
          const cursor=await db.readAccountFeedPosition(accountId)
          if(!await db.applyAccountFeed(accountId,cursor,batch.position,batch.changes,true,()=>true,batch))throw new Error('Snapshot not applied')
          return await db.readAccountFeedLists(accountId)
        }finally{await db.close()}
      },{dbName,accountId:f.accountId})
      await syncSnapshot(f.dbName)
      const mountApp=async()=>{
        await page.evaluate(async f=>{
          localStorage.setItem('shopping-workspace:'+f.accountId+':list',f.listId)
          await window.recovery.mountFeatureListApp(window.recovery.createStorage(f.dbName),f.accountId)
        },f)
      }
      await mountApp()
      await page.getByRole('button',{name:'Исходный список',exact:true}).click()
      await expect(page.getByRole('heading',{name:'Исходный список',exact:true})).toBeVisible()
      await page.context().setOffline(true)
      try{
        await page.getByRole('button',{name:'Действия со списком',exact:true}).click()
        await page.getByRole('menuitem',{name:'Изменить пиктограмму',exact:true}).click()
        const picker=page.getByRole('dialog',{name:'Изменить пиктограмму'})
        await picker.getByRole('button',{name:'Яблоко',exact:true}).click()
        await picker.getByRole('button',{name:'Сохранить',exact:true}).click()
        await expect(picker).toHaveCount(0)
        await expect(page.getByRole('button',{name:'Исходный список',exact:true}).locator('.list-symbol')).toHaveText('🍎')
        await page.getByLabel('Сортировка товаров').selectOption('quantity-desc')
        await expect(page.getByLabel('Сортировка товаров')).toHaveValue('quantity-desc')
        expect(sql(`SELECT symbol,sort_mode FROM public.shopping_lists WHERE id='${f.listId}';`)).toBe('🛒|recent')
      }finally{await page.context().setOffline(false)}
      await page.reload();await page.addScriptTag({content:f.script});await mountApp()
      await expect(page.getByLabel('Сортировка товаров')).toHaveValue('quantity-desc')
      await expect(page.getByRole('button',{name:'Исходный список',exact:true}).locator('.list-symbol')).toHaveText('🍎')
      await page.getByRole('button',{name:'Действия со списком',exact:true}).click()
      await page.getByRole('menuitem',{name:'Изменить пиктограмму',exact:true}).click()
      const picker=page.getByRole('dialog',{name:'Изменить пиктограмму'})
      await expect(picker.getByRole('button',{name:'Яблоко',exact:true})).toHaveAttribute('aria-pressed','true')
      await picker.getByRole('button',{name:'Отмена',exact:true}).click()
      // Explicit drain of the same durable commands via production adapters.
      await page.evaluate(async f=>{
        const r=window.recovery,db=r.createStorage(f.dbName),client=r.makeRecoverySqlClient()
        try{
          const changes=await db.readLocalListChanges(f.accountId)
          if(changes.length!==1||changes[0].change.action!=='symbol')throw new Error('Expected durable symbol edit')
          for(const change of changes){
            const base=(await db.readAccountFeedLists(f.accountId)).find(row=>row.id===change.remoteListId)!
            const prepared=await db.prepareLocalListChange(f.accountId,change,base)
            await r.sendCloudListChange(client,prepared,change.operationId,change.change)
            await db.finishLocalListChange(f.accountId,change)
          }
          if((await db.readPendingAccountListSorts(f.accountId)).length)throw new Error('Device sorting must not create a cloud operation')
        }finally{await db.close()}
      },f)
      const second=await syncSnapshot(f.dbName+'-second-device')
      expect(second.find(row=>row.id===f.listId)).toMatchObject({symbol:'🍎',sortMode:'recent',sortRevision:0})
      expect(second.find(row=>row.id===f.targetId)).toMatchObject({symbol:'🛒',sortMode:'recent',sortRevision:0})
      await syncSnapshot(f.dbName)
      // Independent intent: remote creation occurs only AFTER the local
      // draft exists, as on another offline client. No automatic suffix.
      await page.reload();await page.addScriptTag({content:f.script});await mountApp()
      await expect(page.getByRole('button',{name:'Исходный список',exact:true}).locator('.list-symbol')).toHaveText('🍎')
      await page.getByRole('button',{name:'Новый список',exact:true}).click()
      await expect(page.getByRole('heading',{name:'Список',exact:true})).toBeVisible()
      await page.getByLabel('Что нужно купить? (можно несколько строк)').fill('Чай\nСахар')
      await page.getByRole('button',{name:'Добавить товар'}).click()
      await expect(page.getByRole('checkbox',{name:'Чай',exact:true})).toBeVisible()
      await expect(page.getByRole('checkbox',{name:'Сахар',exact:true})).toBeVisible()
      const draft=await page.evaluate(async f=>{
        const db=window.recovery.createStorage(f.dbName)
        try{return (await db.readAccountDraftLists(f.accountId))[0]}finally{await db.close()}
      },f)
      const target=rpc(f.accountId,'create_e4_list_equivalent_v2',{p_operation:uid(),p_name:draft.name,p_kind:draft.kind,p_symbol:draft.symbol}).list_id as string
      const tea=uid();add(f,target,tea,'Чай',false,null,null)
      const archived=archives(f)
      const outcome=await page.evaluate(async f=>{
        const r=window.recovery,db=r.createStorage(f.dbName),client=r.makeRecoverySqlClient()
        try{
          const result=await r.syncAccountDrafts(db,client,f.accountId,()=>true)
          if(result.failed||result.nameConflict||result.promoted.length!==1)throw new Error('Equivalent draft promotion failed')
          await r.flushAccountBatch(db,client as never,f.accountId,()=>true,()=>{},undefined,undefined,true)
          return {result,pending:await db.readAccountPending(f.accountId),drafts:await db.readAccountDraftLists(f.accountId)}
        }finally{await db.close()}
      },f)
      expect(outcome.result.promoted[0].remote.id).toBe(target)
      expect(outcome.pending).toEqual([]);expect(outcome.drafts).toEqual([])
      await syncSnapshot(f.dbName)
      expect(sql(`SELECT count(*) FROM public.shopping_lists WHERE owner_id='${f.accountId}' AND name='Список' AND deleted_at IS NULL;`)).toBe('1')
      expect(sql(`SELECT count(*) FROM public.shopping_items WHERE list_id='${target}' AND deleted_at IS NULL;`)).toBe('2')
      expect(sql(`SELECT count(*) FROM public.shopping_items WHERE list_id='${target}' AND id='${tea}' AND deleted_at IS NULL;`)).toBe('1')
      expect(archives(f)).toEqual(archived)
    })
  })


  // Targeted decision entry point in production App; prior tests unchanged.
  for(const choice of ['keep_existing','apply_incoming','separate'] as const){
    test('feature-on: conflicting draft choice '+choice+' preserves purchases and properties',async({page})=>{
      await fresh(page,'permanent',async f=>{
        const snapshot=async()=>page.evaluate(async f=>{
          const r=window.recovery,db=r.createStorage(f.dbName)
          try{
            const batch=await r.readSyncEventBatch(r.makeRecoverySqlClient(),f.accountId,undefined,()=>true)
            if(batch.kind!=='snapshot')throw new Error('Expected actual SQL snapshot')
            const cursor=await db.readAccountFeedPosition(f.accountId)
            if(!await db.applyAccountFeed(f.accountId,cursor,batch.position,batch.changes,true,()=>true,batch))
              throw new Error('Snapshot not applied')
          }finally{await db.close()}
        },f)
        const mountApp=async()=>{
          await page.evaluate(async f=>{
            localStorage.setItem('shopping-workspace:'+f.accountId+':list',f.listId)
            await window.recovery.mountFeatureListApp(window.recovery.createStorage(f.dbName),f.accountId)
          },f)
        }
        const readDraft=()=>page.evaluate(async f=>{
          const db=window.recovery.createStorage(f.dbName)
          try{return (await db.readAccountDraftLists(f.accountId))[0]}
          finally{await db.close()}
        },f)
        await snapshot()
        await mountApp()
        await page.getByRole('button',{name:'Новый список',exact:true}).click()
        await expect(page.getByRole('heading',{name:'Список',exact:true})).toBeVisible()
        await page.getByLabel('Что нужно купить? (можно несколько строк)').fill('Чай\nСахар')
        await page.getByRole('button',{name:'Добавить товар'}).click()
        await expect(page.getByRole('checkbox',{name:'Чай',exact:true})).toBeVisible()
        await expect(page.getByRole('checkbox',{name:'Сахар',exact:true})).toBeVisible()
        const draft=await readDraft()
        const remoteKind=draft.kind==='permanent'?'oneoff':'permanent'
        const remoteSymbol=draft.symbol==='🎁'?'🛒':'🎁'
        const target=rpc(f.accountId,'create_e4_list_equivalent_v2',{p_operation:uid(),p_name:draft.name,
          p_kind:remoteKind,p_symbol:remoteSymbol}).list_id as string
        const tea=uid(),coffee=uid()
        add(f,target,tea,'Чай',false,null,null)
        add(f,target,coffee,'Кофе',false,null,null)
        const targetItems=()=>sql(`SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]') FROM public.shopping_items i
          WHERE list_id='${target}' AND deleted_at IS NULL;`)
        const targetBefore=targetItems(),archiveBefore=archives(f)
        const first=await page.evaluate(async f=>{
          const r=window.recovery,db=r.createStorage(f.dbName)
          try{return await r.syncAccountDrafts(db,r.makeRecoverySqlClient(),f.accountId,()=>true)}
          finally{await db.close()}
        },f)
        expect(first).toMatchObject({nameConflict:true,failed:false,promoted:[]})
        expect((await readDraft()).creationConflict?.candidate).toMatchObject({id:target,kind:remoteKind,symbol:remoteSymbol})
        expect(targetItems()).toBe(targetBefore)
        await snapshot()
        await page.reload();await page.addScriptTag({content:f.script});await mountApp()
        await page.getByRole('button',{name:'Открыть синхронизацию',exact:true}).click()
        const w=page.getByRole('dialog',{name:'Синхронизация'})
        const labels={keep_existing:'Сохранить свойства существующего списка',
          apply_incoming:'Применить свойства нового списка',separate:'Сохранить оба списка'}
        for(const label of Object.values(labels))await expect(w.getByRole('button',{name:label,exact:true})).toBeVisible()
        await choose(w,labels[choice])
        const independentName='Независимый список'
        if(choice==='separate'){
          const dialog=page.getByRole('dialog',{name:'Сохранить оба списка'})
          await expect(dialog.getByLabel('Новое имя')).toHaveValue(draft.name+' (2)')
          await dialog.getByLabel('Новое имя').fill(independentName)
          await dialog.getByRole('button',{name:'Сохранить',exact:true}).click()
        }
        await expect.poll(async()=> (await readDraft())?.creationDecision?.choice).toBe(choice)
        // The exact decision survives restart before any transport.
        await page.reload();await page.addScriptTag({content:f.script})
        const decided=await readDraft()
        expect(decided.operationId).toBe(draft.operationId)
        expect(decided.creationDecision).toMatchObject({choice,expected:{id:target,kind:remoteKind,symbol:remoteSymbol},
          ...(choice==='separate'?{newName:independentName}:{})})
        expect(targetItems()).toBe(targetBefore)
        const result=await page.evaluate(async f=>{
          const r=window.recovery,db=r.createStorage(f.dbName),client=r.makeRecoverySqlClient()
          try{
            const result=await r.syncAccountDrafts(db,client,f.accountId,()=>true)
            if(result.failed||result.nameConflict||result.promoted.length!==1)throw new Error('Conflict choice not promoted')
            await r.flushAccountBatch(db,client as never,f.accountId,()=>true,()=>{},undefined,undefined,true)
            return {result,pending:await db.readAccountPending(f.accountId),drafts:await db.readAccountDraftLists(f.accountId)}
          }finally{await db.close()}
        },f)
        expect(result.pending).toEqual([]);expect(result.drafts).toEqual([])
        const resolved=result.result.promoted[0].remote.id
        const readProps=(id:string)=>sql(`SELECT kind,symbol FROM public.shopping_lists WHERE id='${id}' AND deleted_at IS NULL;`)
        const names=(id:string)=>sql(`SELECT coalesce(jsonb_agg(name ORDER BY name),'[]') FROM public.shopping_items
          WHERE list_id='${id}' AND deleted_at IS NULL;`)
        if(choice==='separate'){
          expect(resolved).not.toBe(target)
          expect(sql(`SELECT name FROM public.shopping_lists WHERE id='${resolved}' AND deleted_at IS NULL;`)).toBe(independentName)
          expect(readProps(resolved)).toBe(draft.kind+'|'+draft.symbol)
          expect(JSON.parse(names(resolved)).sort()).toEqual(['Сахар','Чай'].sort())
          expect(targetItems()).toBe(targetBefore)
        }else{
          expect(resolved).toBe(target)
          expect(JSON.parse(names(target)).sort()).toEqual(['Кофе','Сахар','Чай'].sort())
          expect(sql(`SELECT count(*) FROM public.shopping_items WHERE list_id='${target}' AND id IN ('${tea}','${coffee}') AND deleted_at IS NULL;`)).toBe('2')
        }
        expect(readProps(target)).toBe(choice==='apply_incoming'?draft.kind+'|'+draft.symbol:remoteKind+'|'+remoteSymbol)
        expect(sql(`SELECT count(*) FROM public.shopping_lists WHERE owner_id='${f.accountId}' AND name=${literal(draft.name)} AND deleted_at IS NULL;`)).toBe('1')
        expect(archives(f)).toEqual(archiveBefore)
      })
    })
  }
}


test('SC-3: WebKit durable ordinary queue against isolated 062, lost reply and dependent edits',async({page})=>{
  test.skip(process.env.SYNC_SC_ORDINARY!=='1','Requires isolated 062')
  const accountId=uid(),canonicalList=uid(),listId=uid(),itemId=uid(),canonicalItem=uid(),dbName='sc3-'+uid()
  sql(`INSERT INTO auth.users(id) VALUES ('${accountId}');`)
  try{
    // Canonical list and purchase exist remotely but have not yet reached
    // this device. Both provisional identities must be reconciled.
    const stamp='2025-01-01T00:00:00.000Z'
    const seed=(kind:string,patch:Record<string,unknown>,item?:string)=>({operation_id:uid(),kind,list_id:canonicalList,
      ...(item?{item_id:item}:{}),changed_at:stamp,patch})
    const seedResult=rpc(accountId,'push_e4_account_changes_v3',{p_account:accountId,p_protocol:3,p_operations:[
      seed('list.create',{name:'SC3 список',symbol:'🛒'}),
      seed('item.add',{name:'Молоко',purchased:false,quantity:1,unit:'л'},canonicalItem)]})
    expect(seedResult.results.map((r:{outcome:string})=>r.outcome)).toEqual(['applied','applied'])
    const sent:unknown[]=[]
    let lose=true
    await page.exposeFunction('recoveryRpc',(method:string,args:Record<string,unknown>)=>{
      const data=rpc(accountId,method,args)
      if(method==='push_e4_account_changes_v3'){
        sent.push(args.p_operations)
        if(lose){lose=false;return {data:null,error:'Lost committed response'}}
      }
      return {data,error:null}
    })
    await page.goto('/shopping-app/')
    const script=await buildRecoveryHarness()
    await page.addScriptTag({content:script})
    const fixture={accountId,listId,itemId,dbName}
    const first=await page.evaluate(async f=>{
      const r=window.recovery,db=r.createStorage(f.dbName,true)
      try{
        await db.migrateLegacyGuestToProfile();await db.markGuestCutoverReady()
        await db.ensureVerifiedAccountProfile(f.accountId)
        await db.saveAccountDraftList(f.accountId,{id:f.listId,name:'SC3 список',kind:'permanent',symbol:'🛒',createdAt:Date.now()})
        const item={id:f.itemId,listId:f.listId,name:'Молоко',quantity:2,unit:'л',purchased:false,createdAt:Date.now()}
        await db.saveScItemChanges(f.accountId,[item])
        await new Promise(resolve=>setTimeout(resolve,10))
        await db.saveScItemChanges(f.accountId,[{...item,purchased:true}],true)
        let failed=false
        try{await r.flushScOrdinary(db,r.makeRecoverySqlClient(),f.accountId,()=>true)}catch{failed=true}
        return {failed,queue:await db.readScQueue(f.accountId),items:await db.readAccountItems(f.accountId)}
      }finally{await db.close()}
    },fixture)
    expect(first.failed).toBe(true)
    expect(first.queue).toHaveLength(3)
    expect(first.items).toMatchObject([{id:itemId,purchased:true,quantity:2}])
    expect(sent).toHaveLength(1)
    await page.reload();await page.addScriptTag({content:script})
    const final=await page.evaluate(async f=>{
      const r=window.recovery,db=r.createStorage(f.dbName,true)
      try{
        await r.flushScOrdinary(db,r.makeRecoverySqlClient(),f.accountId,()=>true)
        await db.queueLocalListChange(f.accountId,f.listId,'rename','SC3 обновлён')
        await r.flushScOrdinary(db,r.makeRecoverySqlClient(),f.accountId,()=>true)
        return {queue:await db.readScQueue(f.accountId),items:await db.readAccountItems(f.accountId),
          lists:await db.readLocalListMappings(f.accountId),drafts:await db.readAccountDraftLists(f.accountId)}
      }finally{await db.close()}
    },fixture)
    expect(sent[1]).toEqual(sent[0])
    expect(final.queue).toEqual([])
    expect(final.drafts).toEqual([])
    expect(final.items).toMatchObject([{id:canonicalItem,listId,purchased:true,quantity:2}])
    expect(final.lists).toMatchObject([{localListId:listId,remoteListId:canonicalList,metadata:{name:'SC3 обновлён'}}])
    expect(sql(`SELECT count(*) FROM public.shopping_lists WHERE owner_id='${accountId}' AND deleted_at IS NULL;`)).toBe('1')
    expect(sql(`SELECT count(*) FROM public.shopping_items WHERE list_id='${canonicalList}' AND deleted_at IS NULL AND purchased AND quantity=2;`)).toBe('1')
  }finally{
    sql(`INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('${accountId}'); SELECT shoppingapp_deletion.finish_one();`)
    expect(sql(`SELECT count(*) FROM auth.users WHERE id='${accountId}';`)).toBe('0')
  }
})


test('SC-4: WebKit composition, canonical dependencies, lost reply and verified archive',async({page})=>{
  test.skip(process.env.SYNC_SC_COMPOSITION!=='1','Requires isolated 063')
  const accountId=uid(),canonicalList=uid(),listId=uid(),itemId=uid(),canonicalItem=uid(),independent=uid(),dbName='sc4-'+uid()
  const operationId=uid()
  sql(`INSERT INTO auth.users(id) VALUES ('${accountId}');`)
  try{
    const stamp='2025-01-01T00:00:00.000Z'
    const seed=(kind:string,patch:Record<string,unknown>,item?:string)=>({operation_id:uid(),kind,list_id:canonicalList,
      ...(item?{item_id:item}:{}),changed_at:stamp,patch})
    const seedResult=rpc(accountId,'push_e4_account_changes_v3',{p_account:accountId,p_protocol:3,p_operations:[
      seed('list.create',{name:'SC4 список',symbol:'🛒'}),
      seed('item.add',{name:'Молоко',purchased:false,quantity:1,unit:'л'},canonicalItem),
      seed('item.add',{name:'Независимая покупка',purchased:false,quantity:null,unit:null},independent)]})
    expect(seedResult.results.map((r:{outcome:string})=>r.outcome)).toEqual(['applied','applied','applied'])
    const sent:unknown[]=[]
    let lose=true
    await page.exposeFunction('recoveryRpc',(method:string,args:Record<string,unknown>)=>{
      const data=rpc(accountId,method,args)
      if(method==='push_e4_account_changes_v3'&&(args.p_operations as {kind:string}[]).some(o=>o.kind==='list.complete')){
        sent.push(args.p_operations)
        if(lose){lose=false;return {data:null,error:'Lost committed composition response'}}
      }
      return {data,error:null}
    })
    await page.exposeFunction('recoveryArchive',(table:string,ids:string[],start:number,end:number)=>({data:archive(accountId,table,ids,start,end),error:null}))
    await page.goto('/shopping-app/')
    const script=await buildRecoveryHarness()
    await page.addScriptTag({content:script})
    const fixture={accountId,listId,itemId,dbName,operationId}
    const first=await page.evaluate(async f=>{
      const r=window.recovery,db=r.createStorage(f.dbName,true)
      try{
        await db.migrateLegacyGuestToProfile();await db.markGuestCutoverReady()
        await db.ensureVerifiedAccountProfile(f.accountId)
        await db.saveAccountDraftList(f.accountId,{id:f.listId,name:'SC4 список',kind:'permanent',symbol:'🛒',createdAt:Date.now()})
        const item={id:f.itemId,listId:f.listId,name:'Молоко',quantity:2,unit:'л',purchased:true,createdAt:Date.now()}
        await db.saveScItemChanges(f.accountId,[item])
        await new Promise(resolve=>setTimeout(resolve,10))
        await db.queueScComposition({accountId:f.accountId,localListId:f.listId,remoteListId:f.listId,name:'SC4 список',
          mode:'marked_only',operationId:f.operationId,createdAt:Date.now(),localKind:'permanent'},true,[item])
        let failed=false
        try{await r.flushScOrdinary(db,r.makeRecoverySqlClient(),f.accountId,()=>true)}catch{failed=true}
        const request=(await db.readAccountCompletionRequests(f.accountId))[0]
        return {failed,queue:await db.readScQueue(f.accountId),cancelled:await db.cancelUnsentAccountCompletion(request),
          archive:await db.readAccountArchive(f.accountId)}
      }finally{await db.close()}
    },fixture)
    expect(first.failed).toBe(true)
    expect(first.cancelled).toBe(false)
    expect(first.queue).toHaveLength(1)
    expect(first.queue[0]).toMatchObject({source:'composition',state:{claimed:true,wire:{list_id:canonicalList,
      patch:{item_ids:[canonicalItem],archive_ids:[canonicalItem]}}}})
    expect(first.archive??[]).toEqual([])
    expect(sent).toHaveLength(1)
    expect(sql(`SELECT count(*) FROM public.e4_archive_completions WHERE owner_id='${accountId}' AND operation_id='${operationId}';`)).toBe('1')
    await page.reload();await page.addScriptTag({content:script})
    const final=await page.evaluate(async f=>{
      const r=window.recovery,db=r.createStorage(f.dbName,true)
      try{
        await r.flushScOrdinary(db,r.makeRecoverySqlClient(),f.accountId,()=>true)
        return {queue:await db.readScQueue(f.accountId),items:await db.readAccountItems(f.accountId),
          lists:await db.readLocalListMappings(f.accountId),archive:await db.readAccountArchive(f.accountId)}
      }finally{await db.close()}
    },fixture)
    expect(sent[1]).toEqual(sent[0])
    expect(final.queue).toEqual([])
    expect(final.items).toMatchObject([{id:independent,listId,name:'Независимая покупка'}])
    expect(final.items).toHaveLength(1)
    expect(final.lists).toMatchObject([{localListId:listId,remoteListId:canonicalList,metadata:{name:'SC4 список'}}])
    expect(final.archive).toMatchObject([{operationId,sourceListId:canonicalList,items:[{name:'Молоко',quantity:2,unit:'л'}]}])
    expect(final.archive).toHaveLength(1)
    expect(sql(`SELECT count(*) FROM public.e4_archive_items i JOIN public.e4_archive_completions c ON c.id=i.completion_id WHERE c.owner_id='${accountId}';`)).toBe('1')
  }finally{
    sql(`INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('${accountId}'); SELECT shoppingapp_deletion.finish_one();`)
    expect(sql(`SELECT count(*) FROM auth.users WHERE id='${accountId}';`)).toBe('0')
  }
})


test.describe('SC-5 isolated transfer',()=>{
  test.use({serviceWorkers:'block'})
  test('SC-5: consent, exact active and historical replay, paginated proof and source cleanup',async({page})=>{
    test.skip(process.env.SYNC_SC_IMPORT!=='1','Requires isolated 064')
    const accountId=uid(),otherId=uid(),listId=uid(),milk=uid(),future=uid(),independent=uid(),dbName='sc5-'+uid()
    sql(`INSERT INTO auth.users(id) VALUES ('${accountId}'),('${otherId}');`)
    try{
      const seed=(kind:string,patch:Record<string,unknown>,item?:string,stamp='2025-01-01T00:00:00.000Z')=>({
        operation_id:uid(),kind,list_id:listId,...(item?{item_id:item}:{}),changed_at:stamp,patch})
      const add=(name:string,quantity:number)=>({name,quantity,unit:'л',purchased:false})
      const seeded=rpc(accountId,'push_e4_account_changes_v3',{p_account:accountId,p_protocol:3,p_operations:[
        seed('list.create',{name:'SC5 общий',symbol:'🛒'}),
        seed('item.add',add('Молоко',1),milk),seed('item.add',add('Новая правка',9),future,'2099-01-01T00:00:00.000Z'),
        seed('item.add',add('Независимая',4),independent)]})
      expect(seeded.results.map((r:{outcome:string})=>r.outcome)).toEqual(['applied','applied','applied','applied'])
      let loseActive=true,loseHistory=true,shortPage=true
      const activeAttempts:unknown[]=[],historyAttempts:unknown[]=[]
      const pages:number[]=[]
      await page.exposeFunction('recoveryRpc',(method:string,args:Record<string,unknown>)=>{
        const data=rpc(accountId,method,args)
        if(method==='push_e4_account_changes_v3'){
          activeAttempts.push(args.p_operations)
          if(loseActive){loseActive=false;return {data:null,error:'Lost committed active response'}}
        }
        if(method==='import_sc_archive_v3'){
          historyAttempts.push(args)
          if(loseHistory){loseHistory=false;return {data:null,error:'Lost committed history response'}}
        }
        return {data,error:null}
      })
      await page.exposeFunction('recoveryArchive',(table:string,ids:string[],start:number,end:number)=>{
        if(table==='e4_archive_items'){
          pages.push(start)
          if(start===500&&shortPage){shortPage=false;return {data:[],error:null}}
        }
        return {data:archive(accountId,table,ids,start,end),error:null}
      })
      await page.goto('/shopping-app/')
      const script=await buildRecoveryHarness()
      await page.addScriptTag({content:script})
      const fixture={accountId,otherId,dbName}
      const first=await page.evaluate(async f=>{
        const r=window.recovery,db=r.createStorage(f.dbName,true)
        try{
          const source=await db.migrateLegacyGuestToProfile();await db.markGuestCutoverReady()
          await db.renameProfileList(source,'groceries','SC5 общий')
          const old=Date.parse('2025-01-01T00:00:00Z')
          const item=(name:string,quantity=1)=>({id:crypto.randomUUID(),listId:'groceries',name,quantity,unit:'л',purchased:true,createdAt:old})
          await db.saveProfileItems(source,Array.from({length:507},(_,i)=>item('История '+i)))
          await db.completeProfileList(source,'groceries','46000000-0000-4000-8000-000000000501',old,'all_purchased')
          await db.saveProfileItems(source,[item('История 0')])
          await db.completeProfileList(source,'groceries','46000000-0000-4000-8000-000000000502',old+1000,'all_purchased')
          await db.saveProfileItems(source,[item('Молоко',2),item('Новая правка',2),item('Локальная покупка',3)])
          await db.ensureVerifiedAccountProfile(f.accountId,{sourceProfileId:source,scConsent:true})
          const verify=async()=>true
          let failed=false
          try{await r.syncScGuestImports(db,r.makeRecoverySqlClient(),f.accountId,()=>true,verify)}catch{failed=true}
          const [batch]=await db.readGuestImports(f.accountId)
          const queued=await db.readScQueue(f.accountId)
          let locked=false,cross=false
          try{await db.saveProfileItem(source,item('Запрещено'))}catch{locked=true}
          await db.switchLocalProfile(source)
          try{await db.ensureVerifiedAccountProfile(f.otherId,{sourceProfileId:source,scConsent:true})}catch{cross=true}
          await db.ensureVerifiedAccountProfile(f.accountId)
          return {source,failed,locked,cross,batch,queued,items:await db.readProfileItems(source),foreign:await db.readGuestImports(f.otherId)}
        }finally{await db.close()}
      },fixture)
      expect(first.failed&&first.locked&&first.cross).toBe(true)
      expect(first.foreign).toEqual([])
      expect(first.items).toHaveLength(3)
      expect(first.batch.sc?.pending.length).toBe(first.batch.lists.length+first.batch.items.length)
      expect(first.queued.some(w=>w.state.claimed)).toBe(true)
      expect(activeAttempts).toHaveLength(1)
      const resume=async()=>{
        await page.reload();await page.addScriptTag({content:script})
        return page.evaluate(async f=>{
          const r=window.recovery,db=r.createStorage(f.dbName,true)
          try{
            let failed=false
            try{await r.syncScGuestImports(db,r.makeRecoverySqlClient(),f.accountId,()=>true,async()=>true)}catch{failed=true}
            return {failed,source:await db.readProfileItems(f.source),registry:await db.readLocalProfiles(),
              imports:await db.readGuestImports(f.accountId),queue:await db.readScQueue(f.accountId),
              archive:await db.readAccountArchive(f.accountId),items:await db.readAccountItems(f.accountId)}
          }finally{await db.close()}
        },{...fixture,source:first.source})
      }
      const second=await resume()
      expect(second.failed).toBe(true)
      expect(activeAttempts[1]).toEqual(activeAttempts[0])
      expect(second.queue).toEqual([])
      expect(second.imports[0].sc?.pending).toEqual([])
      expect(second.source).toHaveLength(3)
      expect(historyAttempts).toHaveLength(1)
      const third=await resume()
      expect(third.failed).toBe(true)
      expect(third.source).toHaveLength(3)
      expect(third.imports).toHaveLength(1)
      expect(pages).toContain(500)
      const final=await resume()
      expect(final.failed).toBe(false)
      expect(historyAttempts[1]).toEqual(historyAttempts[0])
      expect(historyAttempts[2]).toEqual(historyAttempts[0])
      expect(final.source).toEqual([])
      expect(final.registry?.profiles.map(p=>p.cloudAccountId)).toEqual([accountId])
      expect(final.imports).toEqual([])
      expect(final.queue).toEqual([])
      expect(final.archive?.map(a=>a.items.length).sort((a,b)=>a-b)).toEqual([1,507])
      expect(new Set(final.archive?.map(a=>a.sourceListId)).size).toBe(1)
      expect(final.archive?.[0].sourceListId).not.toBe(listId)
      expect(final.archive?.filter(a=>a.items.some(i=>i.name==='История 0'))).toHaveLength(2)
      expect(sql(`SELECT count(*) FROM public.shopping_lists WHERE owner_id='${accountId}' AND name='SC5 общий' AND deleted_at IS NULL;`)).toBe('1')
      expect(sql(`SELECT count(*) FROM public.shopping_items WHERE list_id='${listId}' AND deleted_at IS NULL;`)).toBe('4')
      expect(sql(`SELECT quantity FROM public.shopping_items WHERE id='${milk}';`)).toBe('2.000')
      expect(sql(`SELECT quantity FROM public.shopping_items WHERE id='${future}';`)).toBe('9.000')
      expect(sql(`SELECT count(*) FROM public.e4_archive_items i JOIN public.e4_archive_completions c ON c.id=i.completion_id WHERE c.owner_id='${accountId}' AND i.source_item_id IS NULL;`)).toBe('508')
      expect(sql(`SELECT count(*) FROM public.e4_archive_completions WHERE owner_id='${otherId}';`)).toBe('0')

      // AR-5: a single explicit history transfer may run in local mode,
      // but never drains other archive batches or unrelated ordinary work.
      const sentBefore=activeAttempts.length, historyBefore=historyAttempts.length
      loseHistory=true
      const archiveOnly=await page.evaluate(async f=>{
        const r=window.recovery,db=r.createStorage(f.dbName,true)
        try{
          async function enqueue(name:string){
            const source=crypto.randomUUID()
            const registry=await db.createLocalProfile(source,Date.now())
            const target=registry.profiles.find(p=>p.cloudAccountId===f.accountId)!
            const list={id:crypto.randomUUID(),name:'Локальный архив '+name,symbol:'🛒',kind:'permanent' as const,createdAt:Date.now()}
            await db.saveProfileList(source,list)
            const item={id:crypto.randomUUID(),listId:list.id,name,purchased:true,createdAt:Date.now()}
            await db.saveProfileItem(source,item)
            await db.completeProfileList(source,list.id,crypto.randomUUID(),Date.now())
            const operationId=crypto.randomUUID()
            await db.deleteLocalProfile(source,source,{archiveCount:1,hasMarked:false,
              target:{id:target.id,accountId:f.accountId},archiveOperationId:operationId})
            return operationId
          }
          const unrelated=await enqueue('История ожидающая')
          const selected=await enqueue('История другого профиля')
          const mapping=(await db.readAccountListMappings(f.accountId)).find(row=>row.remoteListId===f.listId)!
          const newItem={id:crypto.randomUUID(),listId:mapping.localListId,name:'Не отправлять вместе с архивом',purchased:false,createdAt:Date.now()}
          await db.saveScItemChanges(f.accountId,[newItem])
          const pending=await db.readGuestImports(f.accountId),ordinary=await db.readScQueue(f.accountId)
          let failed=false
          const send=()=>r.syncScGuestImports(db,r.makeRecoverySqlClient(),f.accountId,()=>true,async()=>true,()=>{},selected)
          try{await send()}catch{failed=true}
          const afterFailure=await db.readGuestImports(f.accountId)
          await send()
          const after=await db.readGuestImports(f.accountId)
          await send() // already confirmed: no extra network call
          return {selected,unrelated,pending,failed,afterFailure,after,ordinary,queue:await db.readScQueue(f.accountId),
            archive:await db.readAccountArchive(f.accountId)}
        }finally{await db.close()}
      },{...fixture,listId})
      expect(archiveOnly.pending).toHaveLength(2)
      expect(archiveOnly.pending.every(batch=>batch.archiveOnly&&batch.sc?.version===3)).toBe(true)
      expect(archiveOnly.failed).toBe(true)
      expect(archiveOnly.afterFailure).toHaveLength(2)
      expect(archiveOnly.afterFailure.find(b=>b.operationId===archiveOnly.selected)?.sc?.staged).toBe(true)
      expect(archiveOnly.after).toEqual(archiveOnly.pending.filter(b=>b.operationId===archiveOnly.unrelated))
      expect(archiveOnly.ordinary).toHaveLength(1)
      expect(archiveOnly.queue).toEqual(archiveOnly.ordinary)
      expect(archiveOnly.archive?.filter(a=>a.items.some(i=>i.name==='История другого профиля'))).toHaveLength(1)
      expect(archiveOnly.archive?.some(a=>a.items.some(i=>i.name==='История ожидающая'))).toBe(false)
      expect(activeAttempts).toHaveLength(sentBefore)
      expect(historyAttempts).toHaveLength(historyBefore+2)
      expect(historyAttempts[historyBefore+1]).toEqual(historyAttempts[historyBefore])
      expect(sql(`SELECT count(*) FROM public.e4_archive_items i JOIN public.e4_archive_completions c ON c.id=i.completion_id WHERE c.owner_id='${accountId}' AND i.name='История другого профиля';`)).toBe('1')
      expect(sql(`SELECT count(*) FROM public.e4_archive_items i JOIN public.e4_archive_completions c ON c.id=i.completion_id WHERE c.owner_id='${accountId}' AND i.name='История ожидающая';`)).toBe('0')
    }finally{
      for(const owner of [accountId,otherId]){
        sql(`INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('${owner}'); SELECT shoppingapp_deletion.finish_one();`)
        expect(sql(`SELECT count(*) FROM auth.users WHERE id='${owner}';`)).toBe('0')
      }
    }
  })
})


test.describe('SC-8.1 isolated final schema',()=>{
  test.use({serviceWorkers:'block'})
  test('SC-8.1: fresh offline list completed before its first send, permanent empty list and one archive item',async({page})=>{
    test.skip(process.env.SYNC_SC_FINAL!=='1','Requires isolated 065')
    expect(sql("SELECT to_regprocedure('shoppingapp_sync.assert_sc_write_surface()') IS NOT NULL;")).toBe('t')
    expect(sql("SELECT shoppingapp_sync.assert_sc_write_surface();")).toBe('')
    const accountId=uid(),listId=uid(),itemId=uid(),operationId=uid(),dbName='sc8-fresh-'+uid()
    const fixture={accountId,listId,itemId,operationId,dbName}
    const methods:string[]=[]
    sql(`INSERT INTO auth.users(id) VALUES ('${accountId}');`)
    try{
      await page.exposeFunction('recoveryRpc',(method:string,args:Record<string,unknown>)=>{
        methods.push(method)
        if(!['push_e4_account_changes_v3','snapshot_e4_account_changes','pull_e4_account_changes_v2'].includes(method))
          throw new Error('Unexpected non-SC RPC: '+method)
        return {data:rpc(accountId,method,args),error:null}
      })
      await page.exposeFunction('recoveryArchive',(table:string,ids:string[],start:number,end:number)=>({data:archive(accountId,table,ids,start,end),error:null}))
      await page.goto('/shopping-app/')
      const script=await buildRecoveryHarness()
      await page.addScriptTag({content:script})
      const before=await page.evaluate(async f=>{
        const r=window.recovery,db=r.createStorage(f.dbName,true)
        try{
          await db.migrateLegacyGuestToProfile();await db.markGuestCutoverReady()
          await db.ensureVerifiedAccountProfile(f.accountId)
          await db.saveAccountDraftList(f.accountId,{id:f.listId,name:'SC8 новый список',kind:'permanent',symbol:'🛒',createdAt:Date.now()})
          const item={id:f.itemId,listId:f.listId,name:'Одна покупка',purchased:true,createdAt:Date.now()}
          await db.saveScItemChanges(f.accountId,[item])
          await db.queueScComposition({accountId:f.accountId,localListId:f.listId,remoteListId:f.listId,name:'SC8 новый список',
            mode:'marked_only',operationId:f.operationId,createdAt:Date.now(),localKind:'permanent'},true,[item])
          return {queue:await db.readScQueue(f.accountId)}
        }finally{await db.close()}
      },fixture)
      expect(before.queue.map(row=>row.state.wire.kind)).toEqual(expect.arrayContaining(['list.create','item.add','list.complete']))
      expect(methods).toEqual([])
      expect(sql(`SELECT count(*) FROM public.shopping_lists WHERE owner_id='${accountId}';`)).toBe('0')
      await page.reload();await page.addScriptTag({content:script})
      const after=await page.evaluate(async f=>{
        const r=window.recovery,db=r.createStorage(f.dbName,true)
        try{
          const client=r.makeRecoverySqlClient()
          await r.flushScOrdinary(db,client,f.accountId,()=>true)
          await r.flushScOrdinary(db,client,f.accountId,()=>true)
          return {queue:await db.readScQueue(f.accountId),drafts:await db.readAccountDraftLists(f.accountId),
            items:await db.readAccountItems(f.accountId),lists:await db.readLocalListMappings(f.accountId),
            archive:await db.readAccountArchive(f.accountId)}
        }finally{await db.close()}
      },fixture)
      expect(after.queue).toEqual([])
      expect(after.drafts).toEqual([])
      expect(after.items).toEqual([])
      expect(after.lists).toHaveLength(1)
      expect(after.lists).toMatchObject([{localListId:listId,metadata:{name:'SC8 новый список',kind:'permanent'}}])
      expect(after.archive).toHaveLength(1)
      expect(after.archive).toMatchObject([{operationId,items:[{name:'Одна покупка'}]}])
      expect(after.archive?.[0].items).toHaveLength(1)
      expect(methods).toContain('push_e4_account_changes_v3')
      expect(sql(`SELECT count(*) FROM public.shopping_lists WHERE owner_id='${accountId}' AND name='SC8 новый список' AND kind='permanent' AND deleted_at IS NULL;`)).toBe('1')
      expect(sql(`SELECT count(*) FROM public.shopping_items i JOIN public.shopping_lists l ON l.id=i.list_id WHERE l.owner_id='${accountId}' AND i.deleted_at IS NULL;`)).toBe('0')
      expect(sql(`SELECT count(*) FROM public.e4_archive_completions WHERE owner_id='${accountId}' AND operation_id='${operationId}';`)).toBe('1')
      expect(sql(`SELECT count(*) FROM public.e4_archive_items i JOIN public.e4_archive_completions c ON c.id=i.completion_id WHERE c.owner_id='${accountId}' AND i.name='Одна покупка';`)).toBe('1')
    }finally{
      sql(`INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('${accountId}'); SELECT shoppingapp_deletion.finish_one();`)
      expect(sql(`SELECT count(*) FROM auth.users WHERE id='${accountId}';`)).toBe('0')
    }
  })
})
