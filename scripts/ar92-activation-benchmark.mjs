import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { devices, webkit } from 'playwright'
import { strict as assert } from 'node:assert'

const root = process.cwd()
const origin = 'http://127.0.0.1:4189'
const app = origin + '/shopping-app/'
const account = '1fc6fe3b-1eab-456c-939f-3e2f0da33528'
const list = '46000000-0000-4000-8000-000000000101'
const email = 'ar7@example.test'
const otherAccount = '66000000-0000-4000-8000-000000000102'
const otherEmail = 'ar92-other@example.test'
const otherList = '46000000-0000-4000-8000-000000000102'
const date = '2026-11-27T03:00:00Z'
const user = {id:account,email,aud:'authenticated',role:'authenticated',app_metadata:{},user_metadata:{},created_at:date}
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const otherUser = {...user,id:otherAccount,email:otherEmail}
const identities = [user,otherUser]
let serial=0
const session = identity => ({access_token:encode({alg:'HS256',typ:'JWT'}) + '.' +
  encode({sub:identity.id,exp:Math.floor(Date.now()/1000)+3600,jti:String(++serial)}) + '.test',
  refresh_token:'fixture-refresh-'+identity.id,expires_in:3600,token_type:'bearer',user:identity})
const snapshot = actor => ({position:'3',lists:Object.values(lists).filter(row=>row.owner_id===actor),
  items:Object.values(items).filter(row=>lists[row.list_id]?.owner_id===actor)})
const identityFor = request => {
  try {
    const payload=JSON.parse(Buffer.from(String(request.headers.authorization).split('.')[1],'base64url').toString('utf8'))
    return identities.find(identity=>identity.id===payload.sub)
  } catch {return undefined}
}
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms))
let calls, items, lists, directory, failure, pullHold, sockets, archives, receipts, failedCommand, holdArchiveResponse, replayOperation, replayPayload, replayCount
const server = http.createServer(async (req,res) => {
  const url = new URL(req.url,origin)
  const endpoint = url.pathname
  if (endpoint.startsWith('/shopping-app/')){
    const name=endpoint.slice('/shopping-app/'.length)||'index.html'
    const type={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.png':'image/png'}[path.extname(name)]
    try{res.writeHead(200,{'content-type':type||'application/octet-stream'}).end(await readFile(path.join(root,directory,name)))}
    catch{res.end()}
    return
  }
  if(!/^\/(auth|rest|functions)\/v1\//.test(endpoint)){res.writeHead(404).end();return}
  const entry={path:endpoint,at:performance.now(),method:req.method,...(endpoint==='/auth/v1/token'?{grant:url.searchParams.get('grant_type')}: {})}
  calls.push(entry)
  let request=''
  for await (const chunk of req) request+=chunk
  const body=request&&JSON.parse(request)
  const unavailable=failure===endpoint||failure==='all'
  const gate=endpoint.endsWith('/pull_e4_account_changes_v2')&&pullHold
  if(gate) await gate
  await sleep(45)
  const send=(data,status=200)=>{
    entry.status=status
    entry.end=performance.now()
    res.writeHead(status,{'content-type':'application/json','x-supabase-api-version':'2024-01-01'}).end(JSON.stringify(data))
  }
  if(unavailable)return send({code:'unexpected_failure',message:'Fixture temporary failure'},503)
  if(endpoint==='/auth/v1/token'){
    const identity=url.searchParams.get('grant_type')==='refresh_token'
      ? identities.find(row=>body.refresh_token==='fixture-refresh-'+row.id)
      : identities.find(row=>body.email===row.email)
    return identity?send(session(identity)):send({code:'invalid_credentials',message:'Fixture rejected credentials'},400)
  }
  if(endpoint==='/auth/v1/user'){
    const identity=identityFor(req)
    return identity?send(identity):send({code:'bad_jwt',message:'Fixture rejected token'},401)
  }
  if(endpoint==='/auth/v1/logout')return send({})
  if(endpoint.endsWith('/account_deletion_installation_status'))return send('active')
  const actor=identityFor(req)?.id
  if(!actor)return send({code:'42501',message:'Fixture account required'},403)
  if(body?.p_account&&actor!==body.p_account)return send({code:'42501',message:'Fixture account mismatch'},403)
  if(endpoint.endsWith('/register_account_deletion_installation'))return send(true)
  if(endpoint.endsWith('/snapshot_e4_account_changes'))return send(snapshot(actor))
  if(endpoint.endsWith('/pull_e4_account_changes_v2'))return send({head:body.p_after,through:body.p_after,events:[]})
  const saveArchive = (operationId, name, listId, completedAt, rows) => {
    const id = randomUUID()
    const completion = {id,owner_id:actor,source_list_id:listId,source_list_name:name,
      completed_at:completedAt,operation_id:operationId}
    archives.push({completion,items:rows.map(({name,quantity,unit,id:sourceItemId},ordinal)=>({completion_id:id,ordinal,name,quantity:quantity??null,unit:unit??null,source_item_id:sourceItemId??null}))})
    return id
  }
  if(endpoint.endsWith('/import_sc_archive_v3')){
    const source=body.p_snapshot
    let receipt=receipts.get(body.p_operation)
    if(!receipt){
      const id=saveArchive(body.p_operation,source.name,source.source_list_id,source.completed_at,source.items)
      receipt={status:'ok',operation_id:body.p_operation,source_key:source.source_key,archive_id:id}
      receipts.set(body.p_operation,receipt)
    }
    if(holdArchiveResponse){
      replayOperation??=body.p_operation
      replayPayload??=JSON.stringify(body.p_snapshot)
      return send({code:'22023',message:'Fixture withheld committed archive receipt'},400)
    }
    if(replayOperation===body.p_operation){
      assert.equal(JSON.stringify(body.p_snapshot),replayPayload)
      replayCount++
    }
    return send(receipt)
  }
  if(endpoint.endsWith('/e4_archive_completions')||endpoint.endsWith('/e4_archive_items')){
    const owned=archives.filter(row=>row.completion.owner_id===actor)
    const filter=url.searchParams.get(endpoint.endsWith('_items')?'completion_id':'id')
    const result=owned.filter(row=>!filter||filter.includes(row.completion.id))
    return send(endpoint.endsWith('_items')?result.flatMap(row=>row.items):result.map(row=>row.completion))
  }
  if(endpoint.endsWith('/push_e4_account_changes_v3')){
    entry.kinds=body.p_operations.map(command=>command.kind)
    const results=[]
    for(const command of body.p_operations){
      if(failedCommand===command.kind){results.push({operation_id:command.operation_id,outcome:'error',code:'22023'});continue}
      const exact=receipts.get(command.operation_id)
      if(exact){results.push(exact);continue}
      if(command.kind==='list.create'){
        const row={id:command.list_id,owner_id:actor,name:command.patch.name,kind:'permanent',
          position:Object.values(lists).filter(row=>row.owner_id===actor).length,revision:1,symbol:command.patch.symbol}
        lists[row.id]=row
        results.push({outcome:'applied',operation_id:command.operation_id,list_id:row.id,snapshot:row})
      }else if(command.kind==='item.add'&&lists[command.list_id]?.owner_id===actor){
        const row={id:command.item_id,list_id:command.list_id,name:command.patch.name,purchased:command.patch.purchased??false,
          quantity:command.patch.quantity??null,unit:command.patch.unit??null,version:1,created_at:date}
        items[row.id]=row
        results.push({outcome:'applied',operation_id:command.operation_id,list_id:row.list_id,item_id:row.id,snapshot:row})
      }else if(command.kind==='item.update'&&items[command.item_id]){
        const row=items[command.item_id]={...items[command.item_id],...command.patch,version:items[command.item_id].version+1}
        results.push({outcome:'applied',operation_id:command.operation_id,list_id:row.list_id,item_id:row.id,snapshot:row})
      }else if(command.kind==='list.complete'&&lists[command.list_id]?.owner_id===actor){
        const row=lists[command.list_id]={...lists[command.list_id],revision:lists[command.list_id].revision+1}
        const archived=(command.patch.archive_ids??[]).map(id=>items[id])
        const archive_id=archived.length?saveArchive(command.operation_id,row.name,row.id,date,archived):null
        const objects=command.patch.item_ids.map(id=>{
          const item=items[id]
          delete items[id]
          const ordinal=archived.indexOf(item)
          return {item_id:id,snapshot:{...item,version:item.version+1,deleted_at:date},
            archive_ordinal:ordinal<0?null:ordinal}
        })
        results.push({outcome:'applied',operation_id:command.operation_id,list_id:row.id,snapshot:row,archive_id,objects})
      }else return send({code:'22023',message:'Unsupported fixture command'},400)
      receipts.set(command.operation_id,results.at(-1))
    }
    return send({status:'ok',results})
  }
  return send([])
})
server.on('upgrade',(req,socket)=>{
  sockets.push({at:performance.now(),path:new URL(req.url,origin).pathname})
  socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
})
await new Promise(resolve=>server.listen(4189,'127.0.0.1',resolve))
const browser=await webkit.launch()
console.error('WebKit',browser.version())
const { defaultBrowserType, ...iphone }=devices['iPhone 13']
const until=async (check,ms=12000)=>{
  const deadline=performance.now()+ms
  do {if(await check())return;await sleep(20)} while(performance.now()<deadline)
  throw Error('Condition timed out')
}
const settle=async (minimum=650)=>{
  const start=performance.now()
  await until(()=>performance.now()-Math.max(start,calls.at(-1)?.at??0)>=minimum,6000)
}
async function run(revision,iteration,consent=false){
  directory=process.env.AR93_DIST??'ar92-sc-dist';archives=[];receipts=new Map();failedCommand=null;holdArchiveResponse=false;replayOperation=null;replayPayload=null;replayCount=0;calls=[];items={};sockets=[];failure=null;pullHold=null;serial=0
  lists={
    [list]:{id:list,owner_id:account,name:'Список AR-7',kind:'permanent',position:0,revision:2},
    [otherList]:{id:otherList,owner_id:otherAccount,name:'Список AR-9 B',kind:'permanent',position:0,revision:2}
  }
  items['46000000-0000-4000-8000-000000000201']={id:'46000000-0000-4000-8000-000000000201',list_id:list,name:'Молоко',purchased:false,quantity:null,unit:null,version:1,created_at:date}
  items['46000000-0000-4000-8000-000000000202']={id:'46000000-0000-4000-8000-000000000202',list_id:otherList,name:'Товар B',purchased:false,quantity:null,unit:null,version:1,created_at:date}
  const context=await browser.newContext({...iphone,serviceWorkers:'block'})
  await context.addInitScript(() => {
    const inputObserver=new MutationObserver(()=>{
      const input=document.querySelector('textarea[aria-label^="Что нужно купить"]')
      if(input&&!input.disabled&&input.getClientRects().length){
        window.__ar7InputReady=performance.now()
        inputObserver.disconnect()
      }
    })
    inputObserver.observe(document,{subtree:true,childList:true,attributes:true,attributeFilter:['disabled','hidden','style']})
    const fakeHost='account-email-test.supabase.co'
    const originalFetch=window.fetch.bind(window)
    window.fetch=(input,init)=>{
      const url=new URL(input instanceof Request?input.url:String(input),location.href)
      if(url.hostname!==fakeHost)return originalFetch(input,init)
      const local=location.origin+url.pathname+url.search
      return originalFetch(input instanceof Request?new Request(local,input):local,init)
    }
    const originalSocket=window.WebSocket
    window.WebSocket=class extends originalSocket {
      constructor(input,protocols){
        const url=new URL(input,location.href)
        const target=url.hostname===fakeHost?'ws://'+location.host+url.pathname+url.search:input
        super(target,protocols)
      }
    }
  })
  const page=await context.newPage()
  page.setDefaultTimeout(5000)
  page.on("pageerror",error=>console.error(error.message))
  const profile=page.locator('.profile-menu-trigger')
  const sync=profile.locator('[data-sync]')
  const input=page.getByLabel('Что нужно купить?',{exact:false})
  const syncMode=()=>sync.getAttribute('data-sync').catch(()=>null)
  const action=(name)=>page.getByRole('button',{name,exact:true})
  const mode=async value=>until(async()=>await profile.getAttribute('data-profile-mode')===value)
  const ready=async()=>until(()=>input.isEnabled())
  const synced=async()=>until(async()=>await syncMode()==='synced')
  const connected=value=>page.evaluate(online=>{
    Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>online})
    window.dispatchEvent(new Event(online?'online':'offline'))
  },value)
  const visibility=state=>page.evaluate(value=>{
    Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>value})
    document.dispatchEvent(new Event('visibilitychange'))
  },state)
  const marker=()=>calls.length
  async function measure(name,operation,{quiet=650,ui=ready,navigation=false}={}){
    await page.evaluate(()=>sessionStorage.removeItem('shopping-app:auth-stage-trace:v1'))
    const from=marker(),ws=sockets.length,started=performance.now()
    let uiMs, doneMs, error, uiAvailable=false
    try{
      const execution=operation()
      const uiProbe=ui&&Promise.resolve().then(ui).then(()=>{uiMs=performance.now()-started;uiAvailable=true}).catch(()=>{})
      await execution
      doneMs=performance.now()-started
      if(uiProbe)await uiProbe
      if(navigation){
        uiMs=await page.evaluate(()=>window.__ar7InputReady??null)
        uiAvailable=uiMs!==null
      }
    }catch(cause){error=String(cause).split('\n')[0]}
    await settle(quiet)
    const trace=calls.slice(from).map(({path,status,at,end,method,grant,kinds})=>({path,status,method,grant,kinds,at:Math.round(at-started),ms:end==null?null:Math.round(end-at)}))
    const diagnostic=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('shopping-app:auth-stage-trace:v1')??'[]').map(({stage,code,endpoint,request,status})=>({stage,code,endpoint,request,status})))
    console.log(JSON.stringify({revision,iteration,name,http:trace.length,ws:sockets.length-ws,wsTrace:sockets.slice(ws).map(socket=>({at:Math.round(socket.at-started),path:socket.path})),uiMs:uiMs==null?null:Math.round(uiMs),doneMs:doneMs==null?null:Math.round(doneMs),uiAvailable:ui===null&&!navigation?doneMs!=null:uiAvailable,mode:await profile.getAttribute('data-profile-mode').catch(()=>null),status:await syncMode(),error,trace,diagnostic}))
    if(error)throw Error(name+': '+error)
  }
  // AR-9.2 baseline: capture actual HTTP, not just SDK method counts.
  const assertOwner=async expected=>{
    const current=await page.evaluate(()=>new Promise((resolve,reject)=>{
      const req=indexedDB.open('shopping-app')
      req.onerror=()=>reject(req.error)
      req.onsuccess=()=>{
        const db=req.result
        const read=db.transaction('localProfileRegistry').objectStore('localProfileRegistry').get('device')
        read.onsuccess=()=>{const r=read.result.registry;resolve({account:r.profiles.find(p=>p.id===r.activeProfileId)?.cloudAccountId,mode:r.workspaceMode});db.close()}
        read.onerror=()=>{reject(read.error);db.close()}
      }
    }))
    assert.deepEqual(current,{account:expected,mode:'cloud'})
  }
  const done=async expected=>{await mode('cloud');await synced();await assertOwner(expected)}
  const fillLogin=async(address)=>{
    await profile.click()
    const field=page.getByLabel('Email',{exact:true})
    if(address!==undefined)await field.fill(address)
    await page.getByLabel('Пароль',{exact:true}).fill('Test8765')
  }
  const toLocal=async()=>{await profile.click();await action('Локальный профиль Мои покупки').click();await mode('local');await ready();await settle()}
  const toCloud=async()=>{await profile.click();await page.locator('.profile-option > button:first-child').filter({hasText:email}).click();await done(account)}
  const add=async name=>{
    await input.fill(name)
    await action('Добавить товар').click()
    await page.getByRole('checkbox',{name,exact:true}).waitFor()
  }
  const complete=async (name,mark=true)=>{
    const item=page.getByRole('checkbox',{name,exact:true})
    if(mark)await item.click()
    await action('Завершить список').click()
    await page.getByRole('menuitem',{name:'Завершить список',exact:true}).click()
    await action('Завершить: отмеченные').click()
    await item.waitFor({state:'detached'})
  }
  try{
    await page.goto(app);await ready()
    const custom=process.env.AR93_SCENARIO
    if(custom==='history'||custom==='local-history'){
      const count=Number(process.env.AR93_ARCHIVES??2)
      if(custom==='local-history'){
        await fillLogin(email);await action('Войти').click();await action('Не синхронизировать').click();await done(account)
        await toLocal()
      }
      for(let index=0;index<count;index++){const name='История AR-9 '+index;await add(name);await complete(name)}
      await add('Перенос AR-9.2')
      if(custom==='history'){
        await fillLogin(email)
        const consentDelay=Number(process.env.AR93_CONSENT_DELAY??0)
        const expireAtConsent=process.env.AR93_EXPIRE_AT_CONSENT==='1'
        const interrupted=process.env.AR93_REPLAY==='1'
        holdArchiveResponse=interrupted
        const batchState=()=>page.evaluate(()=>new Promise((resolve,reject)=>{
          const request=indexedDB.open('shopping-app')
          request.onerror=()=>reject(request.error)
          request.onsuccess=()=>{
            const db=request.result
            const read=db.transaction('guestImports').objectStore('guestImports').getAll()
            read.onsuccess=()=>{resolve(read.result.map(({imported,archives,items})=>({imported,archives:archives.length,items:items.length})));db.close()}
            read.onerror=()=>{reject(read.error);db.close()}
          }
        }))

        await measure('transfer-history-'+count+(expireAtConsent?'-refresh':consentDelay?'-delayed':interrupted?'-replay':''),async()=>{
          await action('Войти').click()
          const consent=action('Синхронизировать профиль')
          await consent.waitFor()
          if(consentDelay)await sleep(consentDelay)
          if(expireAtConsent)await page.evaluate(()=>{
            for(const key of Object.keys(localStorage)){
              if(!key.includes('auth-token'))continue
              const value=JSON.parse(localStorage.getItem(key))
              if(value?.access_token)localStorage.setItem(key,JSON.stringify({...value,expires_at:1}))
            }
          })
          await consent.click()
          if(interrupted){
            await until(()=>replayOperation!==null)
            await until(async()=>await syncMode()==='error')
            assert.ok((await batchState()).some(batch=>!batch.imported&&batch.archives===count&&batch.items>0))
            holdArchiveResponse=false
            await profile.click()
            await action('Повторить синхронизацию').click()
          }
          await done(account)
          await until(()=>archives.length===count&&Object.values(items).some(row=>row.name==='Перенос AR-9.2'))
          assert.ok((await batchState()).some(batch=>batch.imported&&!batch.archives&&!batch.items))
          if(interrupted)assert.ok(replayCount>0)
        },{ui:()=>mode('cloud')})
      }else{
        await settle()
        await measure('local-archive-'+count,async()=>{
          await profile.click()
          await action('Удалить локальный профиль «Мои покупки»').click()
          const dialog=page.getByRole('dialog',{name:'Удаление профиля'})
          await dialog.getByRole('checkbox',{name:'Сохранить архив',exact:true}).check()
          await dialog.getByRole('button',{name:'Удалить',exact:true}).click()
          await until(()=>archives.length===count)
        },{ui:null})
      }
      return
    }
    if(custom==='list'){
      await fillLogin(email);await action('Войти').click();await action('Не синхронизировать').click();await done(account)
      await settle()
      const currentIds=Object.keys(lists)
      await measure('list-create',async()=>{
        await action('Новый список').click()
        await until(()=>Object.keys(lists).some(id=>!currentIds.includes(id)))
        await synced()
      })
      await ready()
      await add('Покупка AR-9')
      await until(()=>Object.values(items).some(item=>item.name==='Покупка AR-9'))
      await page.getByRole('checkbox',{name:'Покупка AR-9',exact:true}).click()
      await until(()=>Object.values(items).some(item=>item.name==='Покупка AR-9'&&item.purchased))
      await synced();await settle()
      page.on('dialog',dialog=>dialog.accept())
      await measure('list-complete',async()=>{await complete('Покупка AR-9',false);await synced();await until(()=>archives.length===1)})
      failedCommand='item.add'
      await add('Повтор AR-9')
      await until(async()=>await syncMode()==='error')
      await settle();failedCommand=null
      await measure('list-retry',async()=>{
        await action('Ошибка синхронизации — Повтор AR-9').click()
        await page.getByRole('dialog',{name:'Синхронизация',exact:true}).getByRole('button',{name:'Повторить синхронизацию',exact:true}).click()
        await until(()=>Object.values(items).some(item=>item.name==='Повтор AR-9'))
      })
      return
    }
    if(consent){
      await input.fill('Перенос AR-9.2')
      await action('Добавить товар').click()
      await page.getByRole('checkbox',{name:'Перенос AR-9.2',exact:true}).waitFor()
    }
    await fillLogin(email)
    await measure(consent?'first-password-consent':'first-password',async()=>{
      await action('Войти').click()
      await action(consent?'Синхронизировать профиль':'Не синхронизировать').click()
      await done(account)
      if(consent)await until(()=>Object.values(items).some(row=>row.name==='Перенос AR-9.2'))
    },{ui:()=>mode('cloud')})
    if(consent)return
    await toLocal()
    await measure('linked-selection',toCloud,{ui:()=>mode('cloud')})
    await toLocal()
    const expired=await page.evaluate(()=>{
      let found=false
      for(const key of Object.keys(localStorage)){
        if(!key.includes('auth-token'))continue
        const value=JSON.parse(localStorage.getItem(key))
        if(value?.access_token){localStorage.setItem(key,JSON.stringify({...value,expires_at:1}));found=true}
      }
      return found
    })
    assert.equal(expired,true,'saved fixture session must exist')
    const from=marker()
    await measure('linked-refresh',toCloud,{ui:()=>mode('cloud')})
    assert.ok(calls.slice(from).some(row=>row.path==='/auth/v1/token'&&row.grant==='refresh_token'&&row.status===200),'must observe actual refresh HTTP')
    await profile.click();await action('Выйти').click();await mode('linked');await settle()
    await fillLogin(undefined)
    await measure('linked-password',async()=>{await action('Войти').click();await done(account)},{ui:()=>mode('cloud')})
    await toLocal()
    await fillLogin(otherEmail)
    await measure('account-replacement',async()=>{
      await action('Войти').click()
      await action('Не синхронизировать').click()
      await done(otherAccount)
    },{ui:()=>mode('cloud')})
    assert.ok(await page.locator('.profile-menu-trigger').getAttribute('data-profile-mode')==='cloud')
  }catch(error){console.error('AR92 scenario failed',error instanceof Error?error.message:String(error),calls.map(({path,status,grant})=>[path,status,grant]));throw error}
  finally{await context.close();await settle(100)}
}

try{
  const revision=process.env.GITHUB_SHA??'local'
  for(let i=1;i<=Number(process.env.AR92_RUNS??3);i++){
    await run(revision,i)
    if(!process.env.AR93_SCENARIO)await run(revision,i,true)
  }
}finally{await browser.close();server.close()}
