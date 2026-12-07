import http from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { devices, webkit } from './ar83/node_modules/playwright/index.mjs'

const root = process.cwd()
const port = Number(process.env.AR94_PORT??4191)
const origin = `http://127.0.0.1:${port}`
const app = origin + '/shopping-app/'
const account = '1fc6fe3b-1eab-456c-939f-3e2f0da33528'
const list = '46000000-0000-4000-8000-000000000101'
const email = 'ar7@example.test'
const date = '2026-11-27T03:00:00Z'
const user = {id:account,email,aud:'authenticated',role:'authenticated',app_metadata:{},user_metadata:{},created_at:date}
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const session = () => ({access_token:encode({alg:'HS256',typ:'JWT'}) + '.' +
  encode({sub:account,exp:Math.floor(Date.now()/1000)+3600}) + '.test',
  refresh_token:'fixture-refresh',expires_in:3600,token_type:'bearer',user})
const snapshot = () => ({position:'3',lists:[{id:list,owner_id:account,name:'Список AR-7',kind:'permanent',position:0,revision:2}],
  items:[{id:'46000000-0000-4000-8000-000000000201',list_id:list,name:'Молоко',purchased:false,quantity:null,unit:null,version:1,created_at:date},...Object.values(items)]})
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms))
let calls, items, directory, failure, pullHold, sockets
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
  const entry={path:endpoint,at:performance.now(),method:req.method,
    ...(endpoint==='/auth/v1/token'?{grant:url.searchParams.get('grant_type')}: {})}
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
  if(endpoint==='/auth/v1/token')return send(session())
  if(endpoint==='/auth/v1/user')return send(user)
  if(endpoint==='/auth/v1/logout')return send({})
  if(endpoint.endsWith('/account_deletion_installation_status'))return send('active')
  if(endpoint.endsWith('/register_account_deletion_installation'))return send(true)
  if(endpoint.endsWith('/snapshot_e4_account_changes'))return send(snapshot())
  if(endpoint.endsWith('/pull_e4_account_changes_v2'))return send({head:body.p_after,through:body.p_after,events:[]})
  if(endpoint.endsWith('/push_e4_account_changes_v3')){
    entry.operations=body.p_operations.map(command=>command.operation_id)
    return send({status:'ok',results:body.p_operations.map(command=>{
      if(command.kind!=='item.add')throw Error('Unexpected queued command '+command.kind)
      const item={id:command.item_id,list_id:command.list_id,name:command.patch.name,purchased:false,quantity:null,unit:null,version:1,created_at:date}
      items[item.id]=item
      return {outcome:'applied',operation_id:command.operation_id,list_id:command.list_id,item_id:command.item_id,snapshot:item}
    })})
  }
  return send([])
})
server.on('upgrade',(req,socket)=>{
  sockets.push({at:performance.now(),path:new URL(req.url,origin).pathname})
  socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
})
await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve))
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
const selected = process.argv[2]?.split(',')
async function run(revision,iteration){
  directory=revision+'-sc-dist';calls=[];items={};sockets=[];failure=null;pullHold=null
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
    const trace=calls.slice(from).map(({path,status,at,end,operations,method,grant})=>({path,status,method,grant,at:Math.round(at-started),ms:end==null?null:Math.round(end-at),operations}))
    console.log(JSON.stringify({revision,iteration,name,http:trace.length,ws:sockets.length-ws,wsTrace:sockets.slice(ws).map(socket=>({at:Math.round(socket.at-started),path:socket.path})),uiMs:uiMs==null?null:Math.round(uiMs),doneMs:doneMs==null?null:Math.round(doneMs),uiAvailable:ui===null&&!navigation?doneMs!=null:uiAvailable,mode:await profile.getAttribute('data-profile-mode').catch(()=>null),status:await syncMode(),error,trace}))
    if(error)throw Error(name+': '+error)
  }
  const enabled=name=>!selected||selected.includes(name)
  try {
    if(enabled('first-local'))await measure('first-local',async()=>{await page.goto(app);await ready()},{ui:null,navigation:true})
    else await page.goto(app)
    await profile.click()
    await page.getByLabel('Email',{exact:true}).fill(email)
    await page.getByLabel('Пароль',{exact:true}).fill('Test8765')
    await action('Войти').click()
    await action('Не синхронизировать').click()
    await mode('cloud')
    await action('Список AR-7').click()
    await ready();await synced();await settle()
    const toLocal=async()=>{await profile.click();await action('Локальный профиль Мои покупки').click();await mode('local');await ready()}
    const toCloud=async()=>{await profile.click();await page.locator('.profile-option > button:first-child').filter({hasText:email}).click();await mode('cloud');await synced()}
    const selectCloudList=async()=>{const button=action('Список AR-7');if(await button.isVisible())await button.click();await ready()}
    if(enabled('cold-cloud'))await measure('cold-cloud',async()=>{await page.reload();await mode('cloud');await synced()},{ui:null,navigation:true})
    await selectCloudList()
    if(enabled('resume')){
      await visibility('hidden');await sleep(300)
      await measure('resume',async()=>{await visibility('visible');await ready()})
    }
    const reconnect=async()=>{
      await connected(false);await until(async()=>await syncMode()==='offline');await settle()
    }
    if(enabled('reconnect-empty')){
      await reconnect()
      await measure('reconnect-empty',async()=>{await connected(true);await synced()})
    }
    if(enabled('reconnect-queued')){
      await reconnect()
      await input.fill('Очередь AR-7')
      await action('Добавить товар').click()
      await page.getByRole('checkbox',{name:'Очередь AR-7',exact:true}).waitFor()
      await measure('reconnect-queued',async()=>{await connected(true);await synced();await until(()=>Object.values(items).some(item=>item.name==='Очередь AR-7'));await page.getByRole('checkbox',{name:'Очередь AR-7',exact:true}).waitFor()})
    }
    if(enabled('repeated')){
      await reconnect()
      let release
      pullHold=new Promise(resolve=>{release=resolve})
      try{
        await measure('repeated',async()=>{
          const from=marker()
          await connected(true)
          await until(()=>calls.slice(from).some(call=>call.path.endsWith('/pull_e4_account_changes_v2')))
          for(let index=0;index<5;index++){
            await page.evaluate(()=>{
              window.dispatchEvent(new Event('online'))
              document.dispatchEvent(new Event('visibilitychange'))
              window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))
            })
            await sleep(25)
          }
          release();await synced()
        })
      }finally{release();pullHold=null}
    }
    if(enabled('temporary-failure')){
      await reconnect()
      failure='/auth/v1/user'
      await measure('temporary-failure',async()=>{
        const from=marker()
        await connected(true)
        await until(()=>calls.slice(from).some(call=>call.status===503))
        await until(async()=>['error','offline','pending','unavailable'].includes(await syncMode())||await page.getByText('Временно не удалось подтвердить облачный аккаунт.',{exact:true}).isVisible(),16000)
        failure=null
        await synced()
      })
    }
    if(enabled('manual')){
      await reconnect()
      failure='/rest/v1/rpc/pull_e4_account_changes_v2'
      await connected(true)
      await until(async()=>await syncMode()==='error')
      failure=null
      await settle(250)
      await measure('manual',async()=>{
        const blocking=action('Повторить')
        if(await blocking.isVisible())await blocking.click()
        else{await profile.click();await action('Повторить синхронизацию').click()}
        await synced()
      })
    }
    if(enabled('cloud-local'))await measure('cloud-local',toLocal,{ui:null})
    else await toLocal()
    if(enabled('local-cloud')){
      await measure('local-cloud',toCloud,{ui:()=>mode('cloud')})
      await toLocal();await settle()
    }
    if(enabled('cold-local')){
      await page.evaluate(()=>{
        sessionStorage.removeItem('shopping-show-local-workspace')
        for(const key of Object.keys(localStorage)){
          if(!key.includes('auth-token'))continue
          const value=JSON.parse(localStorage.getItem(key))
          if(value?.access_token)localStorage.setItem(key,JSON.stringify({...value,expires_at:1}))
        }
      })
      // Classic local preference was per-document. Record the observed mode
      // separately rather than accepting a cloud UI as a successful local start.
      await measure('cold-local',async()=>{await page.reload();await ready()},{ui:null,navigation:true})
      const actual=await profile.getAttribute('data-profile-mode')
      console.error(revision,iteration,'cold-local actual mode',actual)
    }
  }catch(error){console.error('State', (await page.locator('body').innerText()).slice(0,1000),calls.map(({path,status})=>[path,status]));throw error
  }finally{await context.close();await settle(100)}
}

try{
  const revisions=['base','ar84','ar92','ar93']
  for(let i=1;i<=Number(process.env.AR84_RUNS??3);i++){
    for(const revision of [...revisions.slice((i-1)%4),...revisions.slice(0,(i-1)%4)]){
      try{await run(revision,i)}catch(error){console.error(revision,i,error);process.exitCode=1}
    }
  }
} finally {await browser.close();server.close()}
