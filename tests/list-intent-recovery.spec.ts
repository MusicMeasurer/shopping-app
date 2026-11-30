import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { build } from 'vite'
import type { createStorage } from '../src/data/storage'
import type { createListIntentWorker } from '../src/data/list-intent-worker'
import type { mountListIntentWorkspace } from './support/list-intent-workspace'
import type { makeSavedListIntent, captureListOrigin } from '../src/data/list-intent-origin'

declare global {
  interface Window {
    recovery: {
      createStorage: typeof createStorage
      createListIntentWorker: typeof createListIntentWorker
      makeSavedListIntent: typeof makeSavedListIntent
      captureListOrigin: typeof captureListOrigin
      mountListIntentWorkspace: typeof mountListIntentWorkspace
    }
    recoveryRpc(method:string,args:Record<string,unknown>):Promise<{data:unknown;error:null|string}>
  }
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

  const bundle=await build({
    configFile:false,logLevel:'error',esbuild:{jsx:'automatic'},define:{'process.env.NODE_ENV':'"production"'},
    plugins:[{name:'list-intent-recovery-test',resolveId(id){if(id==='recovery-test'||id.endsWith('/recovery-test'))return '\0recovery-test'},
      load(id){if(id==='\0recovery-test')return `
        import {createStorage} from '/src/data/storage'
        import {createListIntentWorker} from '/src/data/list-intent-worker'
        import {makeSavedListIntent,captureListOrigin} from '/src/data/list-intent-origin'
        import {mountListIntentWorkspace} from '/tests/support/list-intent-workspace'
        window.recovery={createStorage,createListIntentWorker,makeSavedListIntent,captureListOrigin,mountListIntentWorkspace}
      `}}],
    build:{write:false,lib:{entry:'recovery-test',name:'RecoveryTest',formats:['iife']}},
  })
  const output=(Array.isArray(bundle)?bundle:[bundle]).flatMap(result=>'output' in result?result.output:[])
  const chunk=output.find(row=>row.type==='chunk'&&row.isEntry)
  if(!chunk||chunk.type!=='chunk')throw new Error('Missing test bundle')
  const script=chunk.code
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
