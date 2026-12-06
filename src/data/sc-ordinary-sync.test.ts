import 'fake-indexeddb/auto'
import { describe,it,expect,vi } from 'vitest'
import { createStorage } from './storage'
import { createItem } from '../domain/shopping'
import { cloudAwareItemStore } from './cloud-aware-item-store'
import { admitScPush, flushScOrdinary } from './sc-ordinary-sync'
import { ScUpdateRequired, type ScCommand } from './sc-ordinary-contract'

const uuid=()=>crypto.randomUUID()
async function setup(){
  const name='sc3-'+uuid(),account=uuid(),list=uuid(),item=uuid()
  const db=createStorage(name,true)
  await db.bindAccountList(account,list,list)
  await db.cacheAccountListMetadata(account,[{id:list,ownerId:account,name:'Список',kind:'permanent',position:0,revision:1,symbol:'🛒'}],{partial:true})
  const base={id:item,listId:list,name:'Молоко',quantity:1,unit:'л',purchased:false,createdAt:Date.now()}
  return {name,account,list,item,db,base}
}
function receipt(cmd:ScCommand,snapshot:unknown,outcome='applied',reason?:string){
  return {operation_id:cmd.operation_id,list_id:cmd.list_id,item_id:cmd.item_id,snapshot,outcome,reason}
}
function row(f:Awaited<ReturnType<typeof setup>>,version=1,purchased=false,quantity=1){
  return {id:f.item,list_id:f.list,name:'Молоко',quantity,unit:'л',purchased,version,created_at:new Date(f.base.createdAt).toISOString(),deleted_at:null}
}
describe('SC-3 ordinary outbox',()=>{
  it('retains the exact dispatched payload after restart; later edits patch only their group',async()=>{
    const f=await setup()
    const store=cloudAwareItemStore(f.db,f.account)
    await store.save(f.base)
    const [head]=await f.db.claimScBatch(f.account,new Set(),undefined,undefined,()=>true)
    expect(head.state.wire.patch).toMatchObject({name:'Молоко',quantity:1,unit:'л',purchased:false})
    await store.save({...f.base,purchased:true},true)
    expect((await f.db.readScQueue(f.account)).find(w=>w.state.wire.operation_id!==head.state.wire.operation_id)?.state.wire.patch).toEqual({purchased:true})
    expect(await f.db.cancelUnsentAccountItemEdit(f.account,head.state.wire.operation_id,f.item)).toBe('changed')
    await f.db.close()
    const reopened=createStorage(f.name,true)
    try{
      const [replay]=await reopened.claimScBatch(f.account,new Set(),undefined,undefined,()=>true)
      expect(replay.replay).toBe(true)
      expect(replay.state.wire).toEqual(head.state.wire)
      const rpc=vi.fn(async(method:string,args:Record<string,unknown>)=>{
        if(method==='snapshot_e4_account_changes')return {data:{position:'1',lists:[{id:f.list,owner_id:f.account,name:'Список',kind:'permanent',position:0,revision:1,symbol:'🛒'}],items:[row(f,1,false,3)]},error:null}
        const [cmd]=args.p_operations as ScCommand[]
        return {data:{status:'ok',results:[receipt(cmd,cmd.kind==='item.add'?row(f):row(f,2,true,3))]},error:null}
      })
      await flushScOrdinary(reopened,{rpc} as never,f.account,()=>true)
      expect(await reopened.readScQueue(f.account)).toEqual([])
      expect(await reopened.readAccountItems(f.account)).toMatchObject([{id:f.item,purchased:true,quantity:3}])
    }finally{await reopened.close()}
  })
  it('upgrades v25 data without translating or sending incompatible work',async()=>{
    const name='sc3-upgrade-'+uuid(),account=uuid(),list=uuid(),item=uuid()
    const old=createStorage(name,false)
    const base={id:item,listId:list,name:'Сохранённая покупка',purchased:false,createdAt:Date.now()}
    await old.bindAccountList(account,list,list)
    await old.cacheAccountListMetadata(account,[{id:list,ownerId:account,name:'Список',kind:'permanent',position:0,revision:1,symbol:'🛒'}],{partial:true})
    await old.saveAccountItem(account,base)
    const legacy={kind:'upsert' as const,operationId:uuid(),item:base}
    await old.enqueueAccountPending(account,legacy)
    await old.close()
    const db=createStorage(name,true)
    try{
      const rpc=vi.fn()
      await expect(flushScOrdinary(db,{rpc} as never,account,()=>true)).rejects.toBeInstanceOf(ScUpdateRequired)
      expect(rpc).not.toHaveBeenCalled()
      expect(await db.readAccountPending(account)).toEqual([legacy])
      expect(await db.readListSyncWork(account)).toEqual([])
      expect(await db.readAccountItems(account)).toEqual([base])
    }finally{await db.close()}
  })
  it('does not resurrect a purchase deleted while its earlier receipt was in flight',async()=>{
    const f=await setup()
    try{
      await f.db.importRemoteOnlyBatch(f.account,f.list,[{version:1,item:f.base}])
      await f.db.saveScItemChanges(f.account,[{...f.base,purchased:true}],true)
      const rpc=vi.fn(async(_method:string,args:Record<string,unknown>)=>{
        const [cmd]=args.p_operations as ScCommand[]
        await f.db.applyAccountFeed(f.account,undefined,'2',[{entity:'item',listId:f.list,itemId:f.item,item:null}],false,()=>true)
        return {data:{status:'ok',results:[receipt(cmd,row(f,2,true))]},error:null}
      })
      await flushScOrdinary(f.db,{rpc} as never,f.account,()=>true)
      expect(await f.db.readScQueue(f.account)).toEqual([])
      expect(await f.db.readAccountItems(f.account)).toEqual([])
      await expect(f.db.saveScItemChanges(f.account,[f.base])).rejects.toThrow('Товар недоступен')
    }finally{await f.db.close()}
  })
  it('makes server update-required durable and does not retry it',async()=>{
    const f=await setup()
    try{
      await f.db.saveScItemChanges(f.account,[f.base])
      const rpc=vi.fn(async()=>({data:{status:'update_required',results:[]},error:null}))
      await expect(flushScOrdinary(f.db,{rpc} as never,f.account,()=>true)).rejects.toBeInstanceOf(ScUpdateRequired)
      await expect(flushScOrdinary(f.db,{rpc} as never,f.account,()=>true)).rejects.toBeInstanceOf(ScUpdateRequired)
      expect(rpc).toHaveBeenCalledTimes(1)
      expect(await f.db.readAccountItems(f.account)).toMatchObject([f.base])
    }finally{await f.db.close()}
  })
  it('keeps independent work moving after an operation error, and restores active rows for stale deletes',async()=>{
    const f=await setup()
    try{
      const other={...f.base,id:uuid(),name:'Хлеб'}
      await f.db.saveScItemChanges(f.account,[f.base,other])
      const rpc=vi.fn(async(_method:string,args:Record<string,unknown>)=>{
        const cmds=args.p_operations as ScCommand[]
        return {data:{status:'ok',results:cmds.map(cmd=>cmd.item_id===f.item?
          {operation_id:cmd.operation_id,outcome:'error',code:'XX000'}:
          receipt(cmd,{...row(f),id:other.id,name:other.name}))},error:null}
      })
      await expect(flushScOrdinary(f.db,{rpc} as never,f.account,()=>true)).rejects.toThrow('SC operation failed')
      expect(await f.db.readScQueue(f.account)).toHaveLength(1)
      expect((await f.db.readScQueue(f.account))[0].state.wire.item_id).toBe(f.item)
      await f.db.saveScItemChanges(f.account,[other],false,true)
      const noop=vi.fn(async(_method:string,args:Record<string,unknown>)=>{
        const [cmd]=args.p_operations as ScCommand[]
        return {data:{status:'ok',results:[receipt(cmd,{...row(f,2,true,4),id:other.id,name:other.name},'noop','not_newer')]},error:null}
      })
      await flushScOrdinary(f.db,{rpc:noop} as never,f.account,()=>true,()=>{},f.list,other.id)
      expect((await f.db.readAccountItems(f.account)).find(i=>i.id===other.id)).toMatchObject({purchased:true,quantity:4})
      expect(await f.db.readScQueue(f.account)).toHaveLength(1)
    }finally{await f.db.close()}
  })
  it('cancels only unsent operations and preserves account boundaries',async()=>{
    const f=await setup()
    try{
      await f.db.saveScItemChanges(f.account,[f.base])
      const [work]=await f.db.readScQueue(f.account)
      expect(await f.db.cancelUnsentAccountItemEdit(f.account,work.state.wire.operation_id,f.item)).toBe('cancelled')
      expect(await f.db.readAccountItems(f.account)).toEqual([])
      await f.db.saveScItemChanges(f.account,[f.base])
      let active=true
      const rpc=vi.fn(async(_method:string,args:Record<string,unknown>)=>{
        active=false
        return {data:{status:'ok',results:[receipt((args.p_operations as ScCommand[])[0],row(f))]},error:null}
      })
      await flushScOrdinary(f.db,{rpc} as never,f.account,()=>active)
      expect(await f.db.readScQueue(f.account)).toHaveLength(1)
      expect(await f.db.readScQueue(uuid())).toEqual([])
    }finally{await f.db.close()}
  })
})


describe('SC-4 composition queue',()=>{
  it('cancels only an unclaimed composition and never dispatches incompatible legacy requests',async()=>{
    const f=await setup()
    try{
      await f.db.saveScItemChanges(f.account,[{...f.base,purchased:true}])
      const request={accountId:f.account,localListId:f.list,remoteListId:f.list,name:'Список',mode:'marked_only' as const,
        operationId:uuid(),createdAt:Date.now()}
      await f.db.queueScComposition(request,true,[{...f.base,purchased:true}])
      const claims=await f.db.claimScBatch(f.account,new Set(),undefined,undefined,()=>true)
      expect(claims.map(c=>c.source)).toEqual(['item'])
      expect((await f.db.readScQueue(f.account)).find(c=>c.source==='composition')?.state.claimed).toBeUndefined()
      const [saved]=await f.db.readAccountCompletionRequests(f.account)
      expect(await f.db.cancelUnsentAccountCompletion(saved)).toBe(true)
      expect((await f.db.readScQueue(f.account)).map(c=>c.source)).toEqual(['item'])
    }finally{await f.db.close()}
    const account=uuid(),list=uuid(),item={id:uuid(),listId:list,name:'Старая покупка',purchased:true,createdAt:Date.now()}
    const name='sc4-legacy-'+uuid()
    const legacy=createStorage(name,false)
    await legacy.bindAccountList(account,list,list)
    await legacy.cacheAccountListMetadata(account,[{id:list,ownerId:account,name:'Список',kind:'permanent',position:0,revision:1,symbol:'🛒'}],{partial:true})
    await legacy.saveAccountItem(account,item)
    await legacy.queueAccountCompletion({accountId:account,localListId:list,remoteListId:list,name:'Список',mode:'all_purchased',
      operationId:uuid(),createdAt:Date.now()},true)
    await legacy.close()
    const db=createStorage(name,true)
    try{
      const rpc=vi.fn()
      await expect(flushScOrdinary(db,{rpc} as never,account,()=>true)).rejects.toBeInstanceOf(ScUpdateRequired)
      expect(rpc).not.toHaveBeenCalled()
      expect(await db.readAccountCompletionRequests(account)).toHaveLength(1)
      expect(await db.readAccountItems(account)).toEqual([item])
    }finally{await db.close()}
  })
})

it('SC-6: editor saves its changed fields and a no-op does not hold a different list', async () => {
  const f = await setup()
  const otherList = uuid(), other = { ...f.base, id: uuid(), listId: otherList, name: 'Чай' }
  try {
    await f.db.importRemoteOnlyBatch(f.account, f.list, [{ version: 1, item: f.base }])
    const editor = { id: uuid(), itemId: f.item, listId: f.list, localListId: f.list,
      name: 'Моё молоко', quantity: '1', unit: 'л', original: { name: f.base.name, quantity: '1', unit: 'л' } }
    expect(await f.db.recordAccountEditorDraft(f.account, editor)).toBe(true)
    await f.db.applyAccountFeed(f.account, undefined, '1', [{ entity: 'item', listId: f.list, itemId: f.item,
      item: { ...f.base, createdAt: new Date(f.base.createdAt).toISOString(), quantity: 5, purchased: true, version: 2 } }], false, () => true)
    await f.db.saveScItemChanges(f.account, [{ ...f.base, name: editor.name }], false, false, editor, true)
    expect(await f.db.readAccountItems(f.account)).toMatchObject([{ name: editor.name, quantity: 5, purchased: true }])
    expect((await f.db.readScQueue(f.account))[0].state.wire.patch).toEqual({ name: editor.name })
    await f.db.bindAccountList(f.account, otherList, otherList)
    await f.db.cacheAccountListMetadata(f.account, [{ id: otherList, ownerId: f.account, name: 'Другой список',
      kind: 'permanent', position: 1, revision: 1, symbol: '🛒' }], { partial: true })
    await f.db.saveScItemChanges(f.account, [other])
    const rpc = vi.fn(async (_method: string, args: Record<string, unknown>) => {
      const cmds = args.p_operations as ScCommand[]
      return { data: { status: 'ok', results: cmds.map(cmd => cmd.item_id === f.item
        ? receipt(cmd, row(f, 2, true, 5), 'noop', 'not_newer')
        : receipt(cmd, { ...row(f), id: other.id, list_id: otherList, name: other.name })) }, error: null }
    })
    await flushScOrdinary(f.db, { rpc } as never, f.account, () => true)
    expect(await f.db.readScQueue(f.account)).toEqual([])
    expect(await f.db.readAccountItems(f.account)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: f.item, name: f.base.name, quantity: 5, purchased: true }),
      expect.objectContaining({ id: other.id, listId: otherList, name: other.name }),
    ]))
  } finally { await f.db.close() }
})

describe('AR-1 SC Push admission',()=>{
  it('does not verify an empty account; checks queued and claimed work only for its owner',async()=>{
    const f=await setup()
    try{
      const verify=vi.fn(async()=>f.account)
      expect(await admitScPush(f.db,f.account,()=>true,verify)).toBe(false)
      expect(verify).not.toHaveBeenCalled()
      await f.db.saveScItemChanges(f.account,[f.base])
      expect(await admitScPush(f.db,uuid(),()=>true,verify)).toBe(false)
      expect(verify).not.toHaveBeenCalled()
      expect(await admitScPush(f.db,f.account,()=>true,verify)).toBe(true)
      await f.db.claimScBatch(f.account,new Set(),undefined,undefined,()=>true)
      expect(await admitScPush(f.db,f.account,()=>true,verify)).toBe(true)
      expect(verify).toHaveBeenCalledTimes(2)
      const wrong=vi.fn(async()=>uuid())
      await expect(admitScPush(f.db,f.account,()=>true,wrong)).rejects.toThrow('Account changed')
    }finally{await f.db.close()}
  })
  it('admits archive-only transfers even without ordinary queue work',async()=>{
    const account=uuid(),db=createStorage('ar1-archive-'+uuid(),true)
    try{
      const source=await db.migrateLegacyGuestToProfile()
      await db.markGuestCutoverReady()
      await db.saveProfileItem(source,createItem('groceries','Чай'))
      await db.completeProfileList(source,'groceries',uuid(),Date.now())
      const {activeProfileId:target}=await db.ensureVerifiedAccountProfile(account)
      await db.deleteLocalProfile(source,source,{archiveCount:1,hasMarked:false,target:{id:target,accountId:account}})
      expect(await db.readScQueue(account)).toEqual([])
      expect(await db.readGuestImports(account)).toMatchObject([{archiveOnly:true,lists:[],items:[]}])
      const verify=vi.fn(async()=>account)
      expect(await admitScPush(db,account,()=>true,verify)).toBe(true)
      expect(verify).toHaveBeenCalledOnce()
    }finally{await db.close()}
  })
  it('does not verify after scope loss during local read and does not admit a late proof',async()=>{
    let active=true
    const storage={hasAccountSyncWork:vi.fn(async()=>{active=false;return true})}
    const verify=vi.fn(async()=>{active=false;return 'account'})
    expect(await admitScPush(storage,'account',()=>active,verify)).toBe(false)
    expect(verify).not.toHaveBeenCalled()
    active=true
    storage.hasAccountSyncWork.mockResolvedValue(true)
    expect(await admitScPush(storage,'account',()=>active,verify)).toBe(false)
    expect(verify).toHaveBeenCalledOnce()
  })
  it('keeps explicit scoped retry admission and propagates local read failure',async()=>{
    const storage={hasAccountSyncWork:vi.fn(async()=>false)}
    const verify=vi.fn(async()=> 'account')
    expect(await admitScPush(storage,'account',()=>true,verify,true)).toBe(true)
    expect(storage.hasAccountSyncWork).not.toHaveBeenCalled()
    storage.hasAccountSyncWork.mockRejectedValueOnce(new Error('storage unavailable'))
    await expect(admitScPush(storage,'account',()=>true,verify)).rejects.toThrow('storage unavailable')
    expect(verify).toHaveBeenCalledOnce()
  })
})
