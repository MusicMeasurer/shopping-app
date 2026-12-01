import { describe, expect, it, vi } from 'vitest'
import { parseRemovalEvidence,inspectRemovalEvidence } from './list-intent-origin'
import { makeSavedListIntent, initialListIntentQueue, stageListIntentCommand, recordListIntentReceipt, createListIntentTransport, parseListIntentReceipt, captureListOrigin, captureMergeOrigins, inspectListIntent, listIntentIdentity, parseListIntentStatus, parseListOrigin } from './list-intent-origin'

const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const marker = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const nonce = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const listId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const itemId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const time = '2026-11-29T20:00:00+00:00'
// PostgreSQL: left(encode(sha256(convert_to(domain_string,'UTF8')),'hex'),32)::uuid
// The fixture is deliberately NOT a versioned RFC UUID.
const operationId = '3082b2de-bc66-e161-e506-5b3f1658a783'
const item = { id: itemId, version: 3, name: 'Молоко', purchased: true, quantity: 1.5, unit: 'л', created_at: time }
const envelope = { owner_id: ownerId, list_id: listId, marker, issued_at: time,
  snapshot: { kind: 'permanent', revision: 4, name: 'Покупки', items: [item] } }
function mock(data: unknown, error: unknown = null) {
  return { rpc: vi.fn().mockResolvedValue({ data, error }) }
}

describe('048 list origin and operation identity', () => {
  it('validates owner, list and exact snapshot, without retaining mutable references', () => {
    const raw = structuredClone(envelope)
    const origin = parseListOrigin(raw, ownerId, listId)
    const { created_at, ...fields } = item
    expect(origin).toEqual({ ownerId, listId, marker, issuedAt: time, snapshot: { ...envelope.snapshot, items: [{ ...fields, createdAt: created_at }] } })
    raw.snapshot.items[0].name = 'changed'
    expect(origin.snapshot.items[0].name).toBe('Молоко')
    expect(Object.isFrozen(origin.snapshot.items[0])).toBe(true)
  })
  it('rejects mismatched scopes and incomplete or duplicate snapshot data', () => {
    for (const raw of [
      null, { ...envelope, owner_id: listId }, { ...envelope, list_id: marker },
      { ...envelope, marker: 'invalid' }, { ...envelope, issued_at: 'invalid' },
      { ...envelope, snapshot: { ...envelope.snapshot, revision: -1 } },
      { ...envelope, snapshot: { ...envelope.snapshot, items: [item, item] } },
      ...[{ version: -1 }, { purchased: 'true' }, { quantity: undefined }, { unit: undefined }, { created_at: null }].map(
        changes => ({ ...envelope, snapshot: { ...envelope.snapshot, items: [{ ...item, ...changes }] } })),
    ]) expect(() => parseListOrigin(raw, ownerId, listId)).toThrow()
  })
  it('derives exactly the PostgreSQL key and never rebinds a saved identity to a fresh marker', async () => {
    const identity = await listIntentIdentity(parseListOrigin(envelope, ownerId, listId), nonce)
    expect(identity).toEqual({ ownerId, listId, marker, nonce, operationId })
    expect(await listIntentIdentity(identity, nonce)).toEqual(identity)
    const next = await listIntentIdentity({ ...identity, marker: itemId }, nonce)
    expect(next.operationId).not.toBe(operationId)
    expect(identity.marker).toBe(marker)
    expect((await listIntentIdentity({ ...identity, ownerId: itemId }, nonce)).operationId).not.toBe(operationId)
    expect((await listIntentIdentity(identity, itemId)).operationId).not.toBe(operationId)
  })
  it('separates absent evidence from a confirmed zero-effect cancellation', () => {
    expect(parseListIntentStatus({ operation_id: operationId, state: 'unknown' }, operationId))
      .toEqual({ operationId, state: 'unknown' })
    expect(parseListIntentStatus({ operation_id: operationId, state: 'cancelled', effects: 0, terminal_at: time }, operationId))
      .toEqual({ operationId, state: 'cancelled', effects: 0, terminalAt: time })
    for (const invalid of [
      { state: 'unknown', effects: 0 }, { state: 'unknown', terminal_at: null },
      { state: 'cancelled', effects: 1, terminal_at: time },
      { state: 'done', effects: 1, terminal_at: null },
      { state: 'partial', effects: 0, terminal_at: null },
      { state: 'pending', effects: 0, terminal_at: time },
      { state: 'pending', terminal_at: null },
    ]) expect(() => parseListIntentStatus({ operation_id: operationId, ...invalid }, operationId)).toThrow()
    expect(() => parseListIntentStatus({ operation_id: marker, state: 'unknown' }, operationId)).toThrow()
  })
  it('uses the exact candidate RPCs and the saved tuple, not a new origin', async () => {
    const c = mock(envelope)
    const origin = await captureListOrigin(c as never, ownerId, listId, () => true)
    expect(c.rpc).toHaveBeenCalledWith('capture_e4_list_origin_v2', { p_list: listId })
    const identity = await listIntentIdentity(origin, nonce)
    const status = mock({ operation_id: operationId, state: 'unknown' })
    expect(await inspectListIntent(status as never, identity, () => true)).toEqual({ operationId, state: 'unknown' })
    expect(status.rpc).toHaveBeenCalledExactlyOnceWith('inspect_e4_list_intent_v2', {
      p_marker: marker, p_operation: operationId, p_nonce: nonce,
    })
    await expect(inspectListIntent(status as never, { ...identity, marker: itemId }, () => true)).rejects.toThrow()
    expect(status.rpc).toHaveBeenCalledTimes(1)
  })
  it('rejects late replies after account switch and propagates transport errors', async () => {
    let active = true
    const late = mock(envelope)
    late.rpc.mockImplementation(async () => { active = false; return { data: envelope, error: null } })
    await expect(captureListOrigin(late as never, ownerId, listId, () => active)).rejects.toThrow('Аккаунт изменился')
    const identity = await listIntentIdentity(parseListOrigin(envelope, ownerId, listId), nonce)
    active = true
    const lateStatus = mock(null)
    lateStatus.rpc.mockImplementation(async () => { active = false; return { data: { operation_id: operationId, state: 'unknown' }, error: null } })
    await expect(inspectListIntent(lateStatus as never, identity, () => active)).rejects.toThrow('Аккаунт изменился')
    await expect(inspectListIntent(mock(null, new Error('offline')) as never, identity, () => true)).rejects.toThrow('offline')
  })
})

describe('048 atomic merge origin adapter', () => {
  const targetId = itemId
  const target = { ...envelope, list_id: targetId, marker: nonce, snapshot: { ...envelope.snapshot, items: [] } }
  it('uses one RPC and verifies both distinct list and marker scopes', async () => {
    const c = mock({ source: envelope, target })
    const pair = await captureMergeOrigins(c as never, ownerId, listId, targetId, () => true)
    expect(pair.source.marker).toBe(marker)
    expect(pair.target.marker).toBe(nonce)
    expect(c.rpc).toHaveBeenCalledExactlyOnceWith('capture_e4_merge_origins_v2', { p_source: listId, p_target: targetId })
  })
  it('rejects partial, swapped, foreign, or reused marker envelopes', async () => {
    for (const data of [
      { source: envelope }, { source: target, target: envelope },
      { source: envelope, target: { ...target, owner_id: marker } },
      { source: envelope, target: { ...target, marker } },
    ]) await expect(captureMergeOrigins(mock(data) as never, ownerId, listId, targetId, () => true)).rejects.toThrow()
    const c = mock({ source: envelope, target })
    await expect(captureMergeOrigins(c as never, ownerId, listId, listId, () => true)).rejects.toThrow()
    expect(c.rpc).not.toHaveBeenCalled()
  })
})

describe('048 full receipt transport',()=>{
  const identity={ownerId,listId,marker,nonce,operationId}
  const payload={nonce,mode:'all_purchased',source:{list_id:listId,marker},item_dependencies:{},expected:{source:{}}}
  const saved={identity,payload}
  const empty={operation_id:operationId,state:'cancelled',effects:0,terminal_at:time,objects:[],lists:[],conflicts:[],decisions:[]}
  const partial={...empty,state:'partial',effects:1,terminal_at:null,objects:[{
    item_id:itemId,list_id:listId,base_version:3,final_version:4,outcome:'archived',provenance:'applied',
    base_snapshot:{name:'Молоко'},final_snapshot:{name:'Молоко'},archive_id:marker,archive_ordinal:0,
    destination_list_id:null,destination_item_id:null,
  }]}
  it('distinguishes unknown, cancellation and partial; rejects malformed or foreign receipts',()=>{
    expect(parseListIntentReceipt({operation_id:operationId,state:'unknown'},saved)).toEqual({operationId,state:'unknown'})
    expect(parseListIntentReceipt(empty,saved)).toMatchObject({state:'cancelled',effects:0,objects:[]})
    expect(parseListIntentReceipt(partial,saved)).toMatchObject({state:'partial',effects:1})
    for(const bad of [{...empty,state:'unknown'},{...empty,objects:undefined},
      {...partial,objects:[{...partial.objects[0],list_id:ownerId}]},
      {...partial,objects:[{...partial.objects[0],archive_id:null}]},
      {...partial,objects:[{...partial.objects[0],final_version:2}]},
      {...partial,objects:[partial.objects[0],partial.objects[0]]}])
      expect(()=>parseListIntentReceipt(bad,saved)).toThrow()
  })
  it('permits a confirmed preservation decision with zero mutations but rejects destructive zero-effect receipts',()=>{
    const preserve={...partial.objects[0],outcome:'preserved',archive_id:null,archive_ordinal:null,
      final_version:3,provenance:'resolved'}
    const decision={decision_id:operationId,conflict_id:itemId,conflict_revision:1,choice:'preserve',details:{},
      new_list_id:null,new_item_id:null,result:{choice:'preserve',subject_id:itemId}}
    expect(parseListIntentReceipt({...empty,state:'done',objects:[preserve],decisions:[decision]},saved))
      .toMatchObject({state:'done',effects:0})
    expect(()=>parseListIntentReceipt({...empty,objects:partial.objects},saved)).toThrow()
  })
  it('uses the original payload and key for apply/cancel; partial is not cancellation',async()=>{
    const c=mock(partial), transport=createListIntentTransport(c as never,ownerId,()=>true)
    expect(await transport.apply(saved)).toMatchObject({state:'partial'})
    expect(await transport.cancel(saved)).toMatchObject({state:'partial'})
    expect(c.rpc.mock.calls).toEqual([
      ['apply_e4_list_intent_v2',{p_marker:marker,p_operation:operationId,p_payload:payload}],
      ['cancel_e4_list_intent_v2',{p_marker:marker,p_operation:operationId,p_payload:payload}],
    ])
    await expect(transport.apply({...saved,identity:{...identity,ownerId:listId}})).rejects.toThrow()
    await expect(transport.cancel({...saved,payload:{...payload,nonce:marker}})).rejects.toThrow()
    expect(c.rpc).toHaveBeenCalledTimes(2)
  })
  it('does not renew unknown evidence and fences late replies',async()=>{
    const c=mock({operation_id:operationId,state:'unknown'})
    let active=true
    const t=createListIntentTransport(c as never,ownerId,()=>active)
    expect(await t.inspect(saved)).toEqual({operationId,state:'unknown'})
    await expect(t.cancel(saved)).rejects.toThrow()
    c.rpc.mockImplementation(async()=>{active=false;return {data:empty,error:null}})
    await expect(t.cancel(saved)).rejects.toThrow('Аккаунт изменился')
  })
  it('sends an explicit versioned decision with its original nonce',async()=>{
    const c=mock(partial),t=createListIntentTransport(c as never,ownerId,()=>true)
    await t.resolve(saved,{conflictId:itemId,revision:2,nonce:listId,choice:'preserve',details:{}})
    expect(c.rpc).toHaveBeenCalledExactlyOnceWith('resolve_e4_list_conflict_v2',{
      p_marker:marker,p_operation:operationId,p_nonce:nonce,p_conflict:itemId,p_revision:2,
      p_decision_nonce:listId,p_choice:'preserve',p_details:{},
    })
  })
})

describe('048 durable command transitions',()=>{
  const make=async()=>{
    const saved=await makeSavedListIntent(parseListOrigin(envelope,ownerId,listId),nonce,'all_purchased')
    return initialListIntentQueue(saved,ownerId,nonce,listId,'all_purchased')
  }
  const known=(state:'partial'|'cancelled'|'done',effects:number)=>({operationId,state,effects,
    terminalAt:state==='partial'?null:time,objects:[],lists:[],conflicts:[],decisions:[]})
  it('builds exact expected scope from original origin and keeps identity unchanged after claim',async()=>{
    const queue=await make()
    expect(queue.saved.payload).toMatchObject({nonce,mode:'all_purchased',source:{list_id:listId,marker},
      expected:{source:{name:'Покупки',kind:'permanent',items:{[itemId]:{version:3,name:'Молоко',purchased:true,quantity:1.5,unit:'л'}}}}})
    expect(queue.saved.identity.operationId).toBe(operationId)
    const claimed=stageListIntentCommand(queue,'apply')
    expect(claimed).toMatchObject({generation:1,delivery:'claimed',command:{action:'apply'}})
    expect(stageListIntentCommand(claimed,'apply').saved).toEqual(queue.saved)
    const unknown=recordListIntentReceipt(claimed,{operationId,state:'unknown'},'inspect')
    expect(unknown).toMatchObject({unknown:true,command:{action:'apply'}})
    const cancel=stageListIntentCommand(unknown,'cancel')
    expect(cancel.saved).toEqual(queue.saved)
    expect(cancel.command?.action).toBe('cancel')
    expect(recordListIntentReceipt(cancel,known('cancelled',0),'cancel')).toMatchObject({receipt:{state:'cancelled'},unknown:false})
  })
  it('cannot cancel partial effects or regress to an older/unknown success',async()=>{
    const q=stageListIntentCommand(await make(),'apply')
    const partial=recordListIntentReceipt(q,known('partial',1),'apply')
    expect(()=>stageListIntentCommand(partial,'cancel')).toThrow()
    const unknown=recordListIntentReceipt(partial,{operationId,state:'unknown'},'inspect')
    expect(unknown.receipt?.state).toBe('partial')
    expect(()=>recordListIntentReceipt(unknown,known('cancelled',0),'inspect')).toThrow()
    const done=recordListIntentReceipt(partial,known('done',1),'inspect')
    expect(()=>recordListIntentReceipt(done,{operationId,state:'unknown'},'inspect')).toThrow()
    expect(()=>stageListIntentCommand(done,'cancel')).toThrow()
  })
})

it('validates removal proof scope, exact archive position and account switch',async()=>{
  const base={list_id:listId,item_id:itemId,expired:false,version:4,evidence_operation_id:operationId}
  const archived={...base,status:'archived',archive_id:crypto.randomUUID(),archive_ordinal:0}
  expect(parseRemovalEvidence(archived,listId,itemId)).toMatchObject({status:'archived',version:4,archiveOrdinal:0})
  expect(parseRemovalEvidence({status:'unknown'},listId,itemId)).toEqual({status:'unknown',listId,itemId,expired:null})
  for(const invalid of [{...archived,item_id:nonce},{...archived,archive_ordinal:-1},{...archived,archive_id:'bad'},
    {...base,status:'moved',destination_list_id:listId,destination_item_id:itemId},
    {...base,status:'unknown'}])expect(()=>parseRemovalEvidence(invalid,listId,itemId)).toThrow()
  const origin=parseListOrigin(envelope,ownerId,listId)
  const rpc=vi.fn().mockResolvedValue({data:archived,error:null})
  expect(await inspectRemovalEvidence({rpc} as never,ownerId,origin,itemId,()=>true)).toMatchObject({status:'archived'})
  expect(rpc).toHaveBeenCalledWith('inspect_e4_removal_v2',{p_marker:marker,p_list:listId,p_item:itemId})
  let active=true
  rpc.mockImplementationOnce(async()=>{active=false;return {data:archived,error:null}})
  await expect(inspectRemovalEvidence({rpc} as never,ownerId,origin,itemId,()=>active)).rejects.toThrow()
})


describe('060 saved list restoration receipt and exact command',()=>{
  const existing='11111111-1111-4111-8111-111111111111',reserved='22222222-2222-4222-8222-222222222222'
  const conflictId='33333333-3333-4333-8333-333333333333'
  const incoming={name:'Покупки',kind:'permanent',symbol:'🍎'}
  const candidate={id:existing,name:'покупки',kind:'oneoff',symbol:'🎁',revision:4}
  const conflict={conflict_id:conflictId,list_id:listId,subject_kind:'list',subject_id:listId,revision:2,
    observed:{[listId]:{available:true,deleted:true,revision:5,name:'Покупки',kind:'permanent',items:{}}},
    choices:['accept_current','restore_list'],restore_review:{incoming,candidate,reason:'conflict'}}
  const raw={operation_id:operationId,state:'partial',effects:1,terminal_at:null,objects:[],lists:[],conflicts:[conflict],decisions:[]}
  const saved={identity:{ownerId,listId,marker,nonce,operationId},payload:{nonce,mode:'all_purchased',source:{list_id:listId,marker},
    expected:{source:{name:'Покупки',kind:'permanent',items:{}}},item_dependencies:{}}}
  const details={restore_version:1,action:'keep_existing',expected:candidate}
  const list={list_id:listId,base_revision:4,final_revision:5,outcome:'reconciled',target_list_id:null,
    final_snapshot:conflict.observed[listId],provenance:'resolved'}
  const decision={decision_id:operationId,conflict_id:conflictId,conflict_revision:2,choice:'restore_list',
    details,new_list_id:reserved,new_item_id:null,result:{choice:'restore_list',subject_id:listId,incoming,
      equivalent_list_id:existing,equivalent_snapshot:candidate}}
  const terminal={...raw,state:'done',terminal_at:time,effects:2,lists:[list],conflicts:[],decisions:[decision]}
  it('distinguishes reserved ID and actual independently scoped equivalent list',()=>{
    expect(parseListIntentReceipt(raw,saved)).toMatchObject({conflicts:[conflict]})
    expect(parseListIntentReceipt(terminal,saved)).toMatchObject({state:'done',decisions:[decision]})
    for(const result of [{...decision.result,equivalent_list_id:reserved},
      {...decision.result,equivalent_snapshot:{...candidate,revision:5}},
      {...decision.result,equivalent_snapshot:{...candidate,id:listId}},
      {...decision.result,new_list_id:reserved},{...decision.result,subject_id:existing}]){
      expect(()=>parseListIntentReceipt({...terminal,decisions:[{...decision,result}]},saved)).toThrow()
    }
    expect(()=>parseListIntentReceipt({...terminal,lists:[]},saved)).toThrow()
    expect(()=>parseListIntentReceipt({...raw,conflicts:[{...conflict,restore_review:{...conflict.restore_review,candidate:{...candidate,id:listId}}}]},saved)).toThrow()
  })
  it('requires the current review, sends versioned exact command and fences earlier retries after revision advances',async()=>{
    const initial=await initialListIntentQueue(saved,ownerId,nonce,listId,'all_purchased')
    const claimed=stageListIntentCommand(initial,'apply')
    const q=recordListIntentReceipt(claimed,parseListIntentReceipt(raw,saved),'apply')
    const cmd={conflictId,revision:2,nonce:itemId,choice:'restore_list',details}
    expect(()=>stageListIntentCommand(q,'resolve',{...cmd,details:{...details,expected:{...candidate,revision:3}}})).toThrow()
    expect(()=>stageListIntentCommand(q,'resolve',{...cmd,details:{}})).toThrow()
    const staged=stageListIntentCommand(q,'resolve',cmd)
    const c=mock(terminal),transport=createListIntentTransport(c as never,ownerId,()=>true)
    const receipt=await transport.resolve(staged.saved,staged.command!.decision!)
    expect(c.rpc).toHaveBeenCalledExactlyOnceWith('resolve_e4_list_restore_v2',{
      p_marker:marker,p_operation:operationId,p_nonce:nonce,p_conflict:conflictId,p_revision:2,
      p_decision_nonce:itemId,p_choice:'restore_list',p_details:details})
    expect(recordListIntentReceipt(staged,receipt,'resolve')).toMatchObject({receipt:{state:'done'}})
    const changed={...conflict,revision:3,restore_review:{...conflict.restore_review,candidate:{...candidate,revision:5},reason:'changed'}}
    const reopened=recordListIntentReceipt(staged,parseListIntentReceipt({...raw,conflicts:[changed]},saved),'inspect')
    expect(reopened.command).toBeUndefined()
    expect(()=>stageListIntentCommand(reopened,'resolve',cmd)).toThrow()
  })
})
