// Compare exact legacy and candidate client algorithms, not managed HTTP.
// Synthetic data only, same WebKit binary/dependencies, fixed latency per RPC.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test,expect,type Browser } from '@playwright/test'
import { build } from 'vite'

type Variant='legacy'|'v2'
const dbNames={legacy:'shoppingapp_benchmark_legacy',v2:'shoppingapp_benchmark_v2'} as const
const uid=()=>randomUUID()
const lit=(v:unknown)=>v===null?'null':typeof v==='boolean'||typeof v==='number'?String(v):
  "'"+String(v).replaceAll("'","''")+"'"
const json=(v:unknown)=>lit(JSON.stringify(v))+'::jsonb'
const rttMs=25
const delay=()=>new Promise<void>(r=>setTimeout(r,rttMs))
function sql(v:Variant,input:string){
  if(process.env.SYNC_UI_BENCH!=='1'||process.env.PGDATABASE!==dbNames.legacy||
     !['localhost','127.0.0.1'].includes(process.env.PGHOST??''))throw new Error('Disposable benchmark only')
  return execFileSync('psql',['-X','-qAt','-v','ON_ERROR_STOP=1','-d',dbNames[v]],
    {input,encoding:'utf8',timeout:30000}).trim()
}
const allowed:Record<string,string[]>={
  snapshot_e4_account_changes:['p_account'],
  pull_e4_account_changes_v2:['p_account','p_after','p_limit','p_through'],
  push_e4_account_changes:['p_account','p_operations'],
  capture_e4_list_origin_v2:['p_list'],
  apply_e4_item_change:['p_operation','p_list','p_action','p_item','p_name','p_purchased','p_expected_version','p_quantity','p_unit'],
}
function execute(v:Variant,owner:string,method:string,args:Record<string,unknown>,timed=false){
  if(!Object.hasOwn(allowed,method)||Object.keys(args).some(k=>!allowed[method].includes(k))||
     ('p_account'in args&&args.p_account!==owner))throw new Error('Unapproved benchmark RPC '+method)
  const params=allowed[method].filter(k=>Object.hasOwn(args,k)).map(k=>k+' => '+(k==='p_operations'?json(args[k]):lit(args[k])))
  const query='SELECT public.'+method+'('+params.join(',')+');'
  const out=sql(v,"BEGIN; SET LOCAL ROLE authenticated; DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub',"+
    lit(owner)+",true); END $$;\n"+(timed?'\\timing on\n':'')+query+'\nCOMMIT;')
  const rows=out.split('\n'),times=rows.filter(l=>/^Time:/.test(l)).map(l=>Number(l.match(/[\d.]+/)?.[0]))
  const data=JSON.parse(rows.filter(l=>!/^Time:/.test(l)).join('\n'))
  if(timed&&(times.length!==2||times.some(n=>!Number.isFinite(n))))throw new Error('Missing psql statement/commit timings')
  return {data,sqlMs:times.reduce((a,b)=>a+b,0)}
}
type Fixture={owner:string;lists:string[];items:{id:string;listId:string;name:string;quantity:number;unit:string;purchased:boolean}[];added:string;retried:string;batch:string[];dbName:string}
function fixture(n:number):Fixture{
  const owner=uid(),lists=[uid(),uid(),uid()]
  const items=lists.flatMap((listId,i)=>Array.from({length:i===0?n:5},(_,j)=>({
    id:uid(),listId,name:'Товар '+i+'-'+String(j).padStart(4,'0'),quantity:2,unit:'л',purchased:false
  })))
  return {owner,lists,items,added:uid(),retried:uid(),batch:Array.from({length:120},uid),dbName:'bench-'+uid()}
}
function seed(v:Variant,f:Fixture){
  const values=f.lists.map((id,i)=>'('+[lit(id),lit(f.owner),lit('Список '+i),lit('permanent'),i].join(',')+')').join(',')
  sql(v,'INSERT INTO auth.users(id) VALUES ('+lit(f.owner)+'); INSERT INTO public.shopping_lists(id,owner_id,name,kind,position) VALUES '+values+';')
  const rows=f.items.map(i=>'PERFORM public.apply_e4_item_change(gen_random_uuid(),'+[lit(i.listId),lit('add'),lit(i.id),lit(i.name),'false','null','2',lit('л')].join(',')+');').join('\n')
  sql(v,"BEGIN; SET LOCAL ROLE authenticated; DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub',"+lit(f.owner)+",true);\n"+rows+"\nEND $$; COMMIT;")
}
function cleanup(v:Variant,f:Fixture){
  sql(v,'INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('+lit(f.owner)+'); SELECT shoppingapp_deletion.finish_one();')
  expect(sql(v,'SELECT count(*) FROM auth.users WHERE id='+lit(f.owner)+';')).toBe('0')
}
async function bundle(v:Variant){
  const v2=v==='v2'
  const entry=[
    "import {createStorage} from '/src/data/storage'",
    "import {flushAccountBatch} from '/src/data/account-batch'",
    "import {pullSemanticAccountFeed} from '/src/data/sync-event-runtime'",
    ...(v2?["import {captureListOrigin} from '/src/data/list-intent-origin'"]:[]),
    "const v2="+v2,
    "const capture="+(v2?"captureListOrigin":"undefined"),
    "let db,f",
    "const client={rpc:(method,args)=>window.benchRpc(method,args)}",
    "const active=()=>true",
    "const pull=async()=>{if(!await pullSemanticAccountFeed(client,db,f.owner,active))throw Error('Feed unsupported')}",
    "const flush=()=>flushAccountBatch(db,client,f.owner,active,()=>{},undefined,undefined,v2)",
    "const add=(id,name)=>({id,listId:f.lists[0],name,quantity:2,unit:'л',purchased:false,createdAt:Date.now()})",
    "const find=async id=>{const x=(await db.readAccountItems(f.owner)).find(i=>i.id===id);if(!x)throw Error('Missing item');return x}",
    "const check=async()=>{if((await db.readAccountPending(f.owner)).length)throw Error('Unexpected queued operation')}",
    "window.bench={init(value){f=value},async run(step){",
    "const started=performance.now();",
    "if(step==='cold_snapshot'){db=createStorage(f.dbName);await pull()}",
    "else if(step==='prime_origin'){const o=await capture(client,f.owner,f.lists[0],active);if(!await db.cacheAccountListOrigins(f.owner,[o]))throw Error('Origin rejected')}",
    "else if(step==='add'){await db.saveAccountItemsToSync(f.owner,[add(f.added,'Добавленная покупка')]);await flush();await pull()}",
    "else if(step==='edit'){const base=await find(f.added);const ver=(await db.readAccountItemVersions(f.owner)).find(i=>i.itemId===base.id);await db.saveAccountEdit(f.owner,{kind:'cloud-update',operationId:crypto.randomUUID(),localListId:base.listId,remoteListId:base.listId,itemId:base.id,expectedVersion:ver.version,base,item:{...base,quantity:3}});await flush();await pull()}",
    "else if(step==='mark'){await db.saveAccountItemsToSync(f.owner,[{...await find(f.added),purchased:true}],true);await flush();await pull()}",
    "else if(step==='incremental_pull'||step==='empty_pull'){await pull()}",
    "else if(step==='batch120'){await db.saveAccountItemsToSync(f.owner,f.batch.map((id,i)=>add(id,'Пакет '+String(i).padStart(4,'0'))));await flush();await pull()}",
    "else if(step==='lost_reply'){await db.saveAccountItemsToSync(f.owner,[add(f.retried,'Повтор покупки')]);let failed=false;try{await flush()}catch(error){if(error?.message!=='Benchmark lost reply')throw error;failed=true}if(!failed)throw Error('Loss not observed');if((await db.readAccountPending(f.owner)).length!==1)throw Error('Queue not retained');await db.close();db=createStorage(f.dbName);await flush();await pull()}",
    "else throw Error('Unknown step');const ms=performance.now()-started;await check();return ms},",
    "async state(){return {items:await db.readAccountItems(f.owner),position:await db.readAccountFeedPosition(f.owner)}},async close(){await db.close()}}"
  ].join('\n')
  const output=await build({root:v2?process.cwd():resolve('benchmark-baseline'),configFile:false,logLevel:'error',
    define:{'process.env.NODE_ENV':'"production"','import.meta.env.VITE_SYNC_EVENTS':'"true"'},
    plugins:[{name:'paired-benchmark',resolveId(id){if(id==='bench-entry'||id.endsWith('/bench-entry'))return '\0bench-entry'},load(id){if(id==='\0bench-entry')return entry}}],
    build:{write:false,lib:{entry:'bench-entry',name:'Bench',formats:['iife']}}})
  const chunks=(Array.isArray(output)?output:[output]).flatMap(x=>'output'in x?x.output:[])
  const chunk=chunks.find(x=>x.type==='chunk'&&x.isEntry)
  if(chunk?.type!=='chunk')throw new Error('Missing client bundle')
  return chunk.code
}
type Call={method:string;requestBytes:number;responseBytes:number;deliveredBytes:number;sqlMs:number;lost:boolean;operations?:string[]}
type Sample={variant:Variant;size:number;sample:number;warmup:boolean;step:string;ms:number;calls:number;requestBytes:number;responseBytes:number;deliveredBytes:number;sqlMs:number;methods:Record<string,number>}
const results:Sample[]=[]
declare global{interface Window{bench:any;benchRpc(method:string,args:Record<string,unknown>):Promise<unknown>}}
const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value),'utf8')
function logResult(s:Sample){results.push(s);console.log('BENCH_SAMPLE '+JSON.stringify(s))}
async function exercise(browser:Browser,v:Variant,script:string,f:Fixture,size:number,sample:number,warmup:boolean){
  seed(v,f)
  const context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true,serviceWorkers:'block'})
  try{
    const page=await context.newPage()
    let calls:Call[]=[],lose=false
    await page.exposeFunction('benchRpc',async(method:string,args:Record<string,unknown>)=>{
      await delay()
      const {data,sqlMs}=execute(v,f.owner,method,args,true)
      const lost=lose&&method==='push_e4_account_changes'
      if(lost)lose=false
      calls.push({method,requestBytes:bytes(args),responseBytes:bytes(data),deliveredBytes:lost?0:bytes(data),sqlMs,lost,
        ...(method==='push_e4_account_changes'?{operations:(args.p_operations as {operation_id:string}[]).map(x=>x.operation_id)}:{})})
      return lost?{data:null,error:{message:'Benchmark lost reply'}}:{data,error:null}
    })
    await page.route('**/sync-benchmark',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Isolated benchmark</title>'}))
    await page.goto('http://127.0.0.1:4173/sync-benchmark')
    await page.addScriptTag({content:script})
    await page.evaluate(f=>window.bench.init(f),f)
    const run=async(step:string)=>{
      calls=[]
      if(step==='lost_reply')lose=true
      const ms=await page.evaluate(step=>window.bench.run(step),step)
      const methods:Record<string,number>={}
      for(const row of calls)methods[row.method]=(methods[row.method]??0)+1
      if(step==='lost_reply'){
        const pushes=calls.filter(x=>x.method==='push_e4_account_changes')
        expect(pushes).toHaveLength(2);expect(pushes[0].lost).toBe(true);expect(pushes[1].lost).toBe(false)
        expect(pushes[0].operations).toEqual(pushes[1].operations)
      }
      const state=await page.evaluate(()=>window.bench.state())
      expect(state.position).toBe(sql(v,'SELECT event_position FROM shoppingapp_internal.account_feed_positions WHERE account_id='+lit(f.owner)+';'))
      logResult({variant:v,size,sample,warmup,step,ms,calls:calls.length,methods,
        requestBytes:calls.reduce((n,r)=>n+r.requestBytes,0),responseBytes:calls.reduce((n,r)=>n+r.responseBytes,0),
        deliveredBytes:calls.reduce((n,r)=>n+r.deliveredBytes,0),sqlMs:calls.reduce((n,r)=>n+r.sqlMs,0)})
      return state.items as {id:string;name:string;listId:string;quantity:number;purchased:boolean}[]
    }
    expect(await run('cold_snapshot')).toHaveLength(f.items.length)
    if(v==='v2')await run('prime_origin')
    expect((await run('add')).find(i=>i.id===f.added)).toMatchObject({name:'Добавленная покупка',quantity:2,purchased:false})
    expect((await run('edit')).find(i=>i.id===f.added)?.quantity).toBe(3)
    expect((await run('mark')).find(i=>i.id===f.added)?.purchased).toBe(true)
    const remote=f.items.find(i=>i.listId===f.lists[2])!
    execute(v,f.owner,'apply_e4_item_change',{p_operation:uid(),p_list:remote.listId,p_action:'update',p_item:remote.id,
      p_name:remote.name,p_purchased:true,p_expected_version:1,p_quantity:7,p_unit:remote.unit})
    expect((await run('incremental_pull')).find(i=>i.id===remote.id)).toMatchObject({quantity:7,purchased:true})
    expect(await run('empty_pull')).toHaveLength(f.items.length+1)
    expect(await run('batch120')).toHaveLength(f.items.length+121)
    const final=await run('lost_reply')
    expect(final).toHaveLength(f.items.length+122)
    expect(final.filter(i=>i.id===f.retried)).toHaveLength(1)
    expect(sql(v,'SELECT count(*) FROM public.shopping_items i JOIN public.shopping_lists l ON l.id=i.list_id WHERE l.owner_id='+lit(f.owner)+' AND i.deleted_at IS NULL;')).toBe(String(final.length))
    expect(sql(v,'SELECT count(*) FROM public.e4_archive_completions WHERE owner_id='+lit(f.owner)+';')).toBe('0')
    await page.evaluate(()=>window.bench.close())
  }finally{await context.close();cleanup(v,f)}
}
test('paired legacy/v2 common sync paths, cold and warm',async({browser})=>{
  test.setTimeout(300_000)
  expect(sql('legacy',"SELECT to_regnamespace('shoppingapp_sync') IS NULL;")).toBe('t')
  expect(sql('v2','SELECT phase FROM shoppingapp_sync.protocol;')).toBe('v2')
  expect(sql('v2','SELECT enabled FROM shoppingapp_sync.evidence_gc_control;')).toBe('f')
  const scripts={legacy:await bundle('legacy'),v2:await bundle('v2')}
  try{
    // One warmup pair per size, then five measured pairs. Reverse order
    // every pair; same synthetic IDs and content in the independent DBs.
    for(const size of [25,250]){
      for(let sample=0;sample<=5;sample++){
        const f=fixture(size)
        const order:Variant[]=sample%2?['v2','legacy']:['legacy','v2']
        for(const v of order)await exercise(browser,v,scripts[v],f,size,sample,sample===0)
      }
    }
  }finally{
    const sorted=(x:number[])=>[...x].sort((a,b)=>a-b)
    const stats=(x:number[])=>{const a=sorted(x);return {median:a[Math.floor(a.length/2)],min:a[0],max:a[a.length-1]}}
    const summary=[]
    for(const variant of ['legacy','v2'] as const)for(const size of [25,250])for(const step of [...new Set(results.filter(r=>r.variant===variant).map(r=>r.step))]){
      const group=results.filter(r=>!r.warmup&&r.variant===variant&&r.size===size&&r.step===step)
      if(!group.length)continue
      summary.push({variant,size,step,n:group.length,ms:stats(group.map(r=>r.ms)),calls:stats(group.map(r=>r.calls)),
        requestBytes:stats(group.map(r=>r.requestBytes)),responseBytes:stats(group.map(r=>r.responseBytes)),sqlMs:stats(group.map(r=>r.sqlMs))})
    }
    const report={baseline:process.env.BENCH_BASELINE,candidate:process.env.BENCH_CANDIDATE,
      syntheticRttMs:rttMs,transport:'local psql bridge, serialized JSON bytes not wire bytes; SQL ms is psql statement + COMMIT timings',
      samples:results,summary}
    writeFileSync('benchmark-results.json',JSON.stringify(report,null,2))
    for(const row of summary)console.log('BENCH_SUMMARY '+JSON.stringify(row))
  }
})
