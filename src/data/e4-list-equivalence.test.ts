import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { cloudListEquivalenceEnabled, createEquivalentCloudList, firstFreeListConflictName, inspectCloudListCreation, parseListCreationReceipt,
  resolveCloudListCreation, sameListProperties, type ListCreationDecision, type ListCreationIntent } from './e4-list-equivalence'

const accountId='90000000-0000-4000-8000-000000000001'
const root='90000000-0000-4000-8000-000000000002'
const target='90000000-0000-4000-8000-000000000003'
const alternate='90000000-0000-4000-8000-000000000004'
const decisionId='90000000-0000-4000-8000-000000000005'
const intent:ListCreationIntent={accountId,operationId:root,name:'Продукты',kind:'permanent',symbol:'🥬'}
const incoming={name:intent.name,kind:intent.kind,symbol:intent.symbol}
const existing={id:target,name:'продукты',kind:'oneoff' as const,symbol:'🍎',revision:4}
function wire(outcome:string, row: import('./e4-list-equivalence').ListCreationCandidate=existing, op=root,parent:string|null=null) {
  return {outcome,operation_id:op,conflict_operation_id:parent,owner_id:accountId,incoming,
    candidate:row,list_id:row.id,name:row.name,kind:row.kind,symbol:row.symbol,revision:row.revision,
    position:2,sort_mode:'recent',sort_revision:0}
}
function client(data:unknown) {
  const rpc=vi.fn().mockResolvedValue({data,error:null})
  return {rpc,client:{rpc} as unknown as Pick<SupabaseClient,'rpc'>}
}
describe('059 list equivalence receipt boundary',()=>{
  it('uses the existing list-name rule and first free editable postfix',()=>{
    expect(sameListProperties(incoming,{...incoming,name:' продукты '})).toBe(true)
    expect(sameListProperties(incoming,{...incoming,name:'Про  дукты'})).toBe(false)
    expect(firstFreeListConflictName('Продукты',['продукты (2)','ПРОДУКТЫ (4)'])).toBe('Продукты (3)')
    expect(firstFreeListConflictName('x'.repeat(120),[]).length).toBe(120)
  })
  it('distinguishes new creation, equal and conflicting properties without treating conflict as creation',async()=>{
    const match={...existing,...incoming}
    const fresh={...match,revision:0}
    expect(parseListCreationReceipt(wire('created',fresh),intent).outcome).toBe('created')
    expect(parseListCreationReceipt(wire('equivalent',match),intent).metadata.id).toBe(target)
    for(const row of [{...match,kind:'oneoff' as const},{...match,symbol:'🍎'},existing]) {
      const f=client(wire('conflict',row))
      expect((await createEquivalentCloudList(f.client,intent)).outcome).toBe('conflict')
      expect(f.rpc).toHaveBeenCalledWith('create_e4_list_equivalent_v2',{
        p_operation:root,p_name:intent.name,p_kind:intent.kind,p_symbol:intent.symbol
      })
    }
    expect(()=>parseListCreationReceipt(wire('equivalent'),intent)).toThrow()
    expect(()=>parseListCreationReceipt(wire('conflict',match),intent)).toThrow()
  })
  it('rejects foreign, wrong identity, changed intent and inconsistent snapshots',()=>{
    const valid=wire('conflict')
    for(const bad of [{...valid,owner_id:alternate},{...valid,operation_id:alternate},
      {...valid,conflict_operation_id:root},{...valid,incoming:{...incoming,symbol:'🍎'}},
      {...valid,candidate:{...existing,revision:3}},{...valid,sort_revision:-1},
      {...valid,candidate:{...existing,id:alternate}},{...valid,outcome:'adopted'}])
      expect(()=>parseListCreationReceipt(bad,intent)).toThrow()
  })
  it('accepts only the exact persisted decision and candidate, not an arbitrary matching name',async()=>{
    const keep:ListCreationDecision={operationId:decisionId,conflictOperationId:root,expected:existing,choice:'keep_existing'}
    const f=client(wire('adopted',existing,decisionId,root))
    expect((await resolveCloudListCreation(f.client,intent,keep)).metadata.kind).toBe('oneoff')
    expect(f.rpc).toHaveBeenCalledWith('resolve_e4_list_creation_conflict_v2',{
      p_operation:decisionId,p_conflict:root,p_expected:existing,p_choice:'keep_existing',p_new_name:null
    })
    expect(()=>parseListCreationReceipt(wire('adopted',{...existing,id:alternate},decisionId,root),intent,keep)).toThrow()
    expect(()=>parseListCreationReceipt(wire('adopted',{...existing,revision:5},decisionId,root),intent,keep)).toThrow()
    const apply:ListCreationDecision={...keep,choice:'apply_incoming'}
    expect(parseListCreationReceipt(wire('adopted',{...existing,kind:intent.kind,symbol:intent.symbol,revision:5},decisionId,root),intent,apply).outcome).toBe('adopted')
    const separate:ListCreationDecision={...keep,choice:'separate',newName:'Продукты (2)'}
    expect(parseListCreationReceipt(wire('created',{...incoming,id:alternate,name:'Продукты (2)',revision:0},decisionId,root),intent,separate).metadata.id).toBe(alternate)
    expect(()=>parseListCreationReceipt(wire('created',{...incoming,id:target,name:'Продукты (2)',revision:0},decisionId,root),intent,separate)).toThrow()
  })
  it('review accepts a changed candidate or absence, but requires the durable decision for final replay',async()=>{
    expect(await inspectCloudListCreation(client({operation_id:root,incoming,candidate:null}).client,intent)).toEqual({kind:'open',candidate:null})
    const f=client({operation_id:root,final:wire('adopted',existing,decisionId,root)})
    await expect(inspectCloudListCreation(f.client,intent)).rejects.toThrow('Missing durable')
    expect((await inspectCloudListCreation(f.client,intent,{
      operationId:decisionId,conflictOperationId:root,expected:existing,choice:'keep_existing'
    })).kind).toBe('resolved')
  })
})


it('validates a durable rejected decision instead of treating it as a new choice or successful list',async()=>{
  const decision:ListCreationDecision={operationId:decisionId,conflictOperationId:root,expected:existing,choice:'separate',newName:'Продукты (2)'}
  const rejected={operation_id:decisionId,conflict_operation_id:root,owner_id:accountId,outcome:'rejected',reason:'occupied',incoming,candidate:existing}
  await expect(resolveCloudListCreation(client(rejected).client,intent,decision)).rejects.toMatchObject({
    name:'ListCreationRejectedError',rejection:{operationId:decisionId,conflictOperationId:root,reason:'occupied',candidate:existing}
  })
  const changed={...rejected,reason:'changed',candidate:null}
  await expect(resolveCloudListCreation(client(changed).client,intent,decision)).rejects.toMatchObject({
    name:'ListCreationRejectedError',rejection:{reason:'changed',candidate:null}
  })
  for(const bad of [{...rejected,operation_id:alternate},{...rejected,owner_id:alternate},{...rejected,reason:'changed'}])
    await expect(resolveCloudListCreation(client(bad).client,intent,decision)).rejects.toThrow('Invalid list decision rejection')
})


it('keeps verified list creation independent of cloud sorting', () => {
  vi.stubEnv('VITE_CLOUD_LIST_EQUIVALENCE','true')
  vi.stubEnv('VITE_CLOUD_LIST_SYMBOLS','true')
  vi.stubEnv('VITE_LIST_INTENTS_V2','true')
  vi.stubEnv('VITE_SYNC_EVENTS','true')
  vi.stubEnv('VITE_CLOUD_LIST_SORT','false')
  try { expect(cloudListEquivalenceEnabled()).toBe(true) } finally { vi.unstubAllEnvs() }
  const {sort_mode:_mode,sort_revision:_revision,...receipt}=wire('created',{...incoming,id:target,revision:0})
  expect(parseListCreationReceipt(receipt,intent).metadata.id).toBe(target)
})
