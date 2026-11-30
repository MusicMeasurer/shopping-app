import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SyncIndicator } from './SyncIndicator'
import { SyncWorkspace } from './SyncWorkspace'
import { firstSyncTarget, nextSyncTarget, orderedSyncRows, syncEmptySuccess, syncOperationCount, listActionLocksItems, listCancellationAvailability, projectSyncWork, completionItemIntents, confirmedListIntentItems, listIntentItemIndicators, itemIndicatorState, pendingListHidden, type SyncRow } from './sync-workspace-model'
const rows: SyncRow[] = [
  { id:'waiting', listIds:['b'], itemIds:['y'], state:'waiting', counted:true, title:'Ожидание', description:'Товар ожидает' },
  { id:'error', listIds:['a'], state:'error', counted:false, title:'Ошибка', description:'Ошибка обмена' },
  { id:'conflict', listIds:['a'], itemIds:['x'], state:'conflict', counted:true, title:'Конфликт', description:'Нужно решение' },
]
const render = (readiness: 'loading'|'offline'|'unconfirmed'|'confirmed', data = rows, itemId?:string) => renderToStaticMarkup(createElement(SyncWorkspace, { rows:data, readiness, entry:{itemId}, onClose:()=>{}, onAction:async()=>{} }))
describe('unified sync workspace presentation', () => {
  it('orders by priority without filtering and counts only user operations', () => {
    expect(orderedSyncRows(rows).map(row=>row.id)).toEqual(['conflict','error','waiting'])
    expect(syncOperationCount(rows)).toBe(2)
    expect(syncOperationCount([...rows,rows[0]])).toBe(2)
    expect(firstSyncTarget(rows,{listId:'a'})).toBe('conflict')
    expect(firstSyncTarget(rows,{itemId:'y'})).toBe('waiting')
    expect(firstSyncTarget(rows,{itemId:'gone'})).toBe('conflict')
    expect(render('confirmed',rows,'y')).toContain('Нужно решение')
    expect(render('confirmed',rows,'x')).toContain('Товар ожидает')
  })
  it('advances to the next existing row after resolution', () => {
    expect(nextSyncTarget(rows,rows.filter(row=>row.id!=='conflict'),'conflict')).toBe('error')
    expect(nextSyncTarget(rows,rows.filter(row=>row.id!=='waiting'),'waiting')).toBe('conflict')
  })
  it('does not equate empty, offline or unconfirmed inventory with success', () => {
    for (const readiness of ['loading','offline','unconfirmed'] as const) {
      expect(syncEmptySuccess([],readiness)).toBe(false)
      expect(render(readiness,[])).not.toContain('Все данные синхронизированы')
    }
    expect(syncEmptySuccess(rows,'confirmed')).toBe(false)
    expect(render('confirmed',rows)).not.toContain('Все данные синхронизированы')
    expect(render('confirmed',[])).toContain('Все данные синхронизированы')
    expect(render('confirmed',[])).toContain('aria-label="Закрыть синхронизацию"')
    expect(render('confirmed',[])).not.toContain('aria-label="Назад"')
  })
  it('renders conflict as its own accessible action, not an error', () => {
    const html = renderToStaticMarkup(createElement(SyncIndicator,{state:'conflict',name:'Молоко',onConflict:()=>{}}))
    expect(html).toContain('<button')
    expect(html).toContain('data-sync-state="conflict"')
    expect(html).toContain('Конфликт синхронизации — Молоко')
    expect(html).not.toContain('data-state="error"')
  })
  it('locks destructive list operations until terminal, not metadata operations', () => {
    for (const kind of ['delete','complete','archive_purchased','merge'] as const) {
      expect(listActionLocksItems(kind,false)).toBe(true)
      expect(listActionLocksItems(kind,true)).toBe(false)
    }
    for (const kind of ['rename','kind','reorder'] as const) expect(listActionLocksItems(kind,false)).toBe(false)
  })
  it('requires server verification for unknown outcome and forbids partial cancellation', () => {
    expect(listCancellationAvailability('unsent')).toBe('available')
    expect(listCancellationAvailability('unknown')).toBe('verify')
    expect(listCancellationAvailability('confirmed_zero')).toBe('available')
    expect(listCancellationAvailability('partial')).toBe('unavailable')
    expect(listCancellationAvailability('complete')).toBe('unavailable')
  })
})

 it('projects one parent per ID, retains hidden work and excludes feed from the count', () => {
  const work = [{id:'m',listIds:['a','b'],kind:'lists',phase:'waiting',listAction:'merge'}, {id:'f',listIds:['missing'],kind:'feed',phase:'error'}] as const
  const rows = projectSyncWork([...work,work[0]], id=>id==='a'?'A':undefined,()=>undefined,item=>item.name,false,true,()=>false)
  expect(rows).toHaveLength(2)
  expect(syncOperationCount(rows)).toBe(1)
  expect(rows[0]).toMatchObject({title:'Объединение списков',listIds:['a','b']})
  expect(rows[1]).toMatchObject({context:'Скрытый или недоступный список',counted:false,actions:[{id:'retry',disabled:true}]})
})

it('projects archived and deleted children without counting them as operations', () => {
  const work = [{id:'completion',kind:'lists' as const,listIds:['l'],phase:'waiting' as const,listAction:'complete' as const,completionItems:[{id:'a',name:'A',archive:true},{id:'b',name:'B',archive:false},{id:'c'}]}]
  expect([...completionItemIntents(work)]).toEqual([['a','archive'],['b','delete'],['c','complete']])
  const projected = projectSyncWork(work,id=>id,id=>id,item=>item.name,false,false,()=>true)
  expect(syncOperationCount(projected)).toBe(1)
  expect(projected[0].itemIds).toEqual(['a','b','c'])
  expect(projected[0].children?.map(child=>child.status)).toEqual(['Ожидает архивирования','Ожидает удаления без архива','Ожидает завершения'])
  expect(firstSyncTarget(projected,{itemId:'b'})).toBe('completion')
})

it('hides only pending deletion or oneoff completion when display is disabled', () => {
  for (const kind of ['permanent','oneoff'] as const) {
    expect(pendingListHidden(kind,'delete',false)).toBe(true)
    expect(pendingListHidden(kind,'delete',true)).toBe(false)
    expect(pendingListHidden(kind,'archive_purchased',false)).toBe(false)
    expect(pendingListHidden(kind,'complete',false)).toBe(kind==='oneoff')
    expect(pendingListHidden(kind,'complete',true)).toBe(false)
    expect(pendingListHidden(kind,undefined,false)).toBe(false)
  }
})


it('projects durable outcomes and exact item conflicts without turning the whole parent into an item conflict',()=>{
  const work:import('./data/list-sync-ledger').SyncWork={id:'parent',kind:'lists',listIds:['l'],phase:'error',listAction:'complete',
    listIntent:{key:{accountId:'a',operationId:'parent',localListId:'l',remoteListId:'remote',kind:'completion'},status:'conflict'},
    completionItems:[{id:'a',archive:true},{id:'b',archive:false},{id:'c',archive:true},{id:'d',archive:true},{id:'e',archive:true}],
    listIntentItems:[{id:'a',listId:'l',outcome:'archived'},{id:'b',listId:'l',outcome:'deleted'},
      {id:'c',listId:'l',outcome:'preserved'},{id:'d',listId:'l',outcome:'conflict'},
      {id:'new',listId:'l',name:'New purchase',outcome:'conflict'}]}
  const [row]=projectSyncWork([work],id=>id,id=>id,item=>item.name,false,false,()=>true)
  expect(row.state).toBe('conflict')
  expect(row.conflictItemIds).toEqual(['d','new'])
  expect(row.children?.map(child=>[child.id,child.status])).toEqual([['a','Перемещён в архив'],['b','Удалён без архива'],
    ['c','Сохранён'],['d','Требуется решение'],['e','Ожидает архивирования'],['new','Требуется решение']])
  expect([...confirmedListIntentItems([work])]).toEqual(['a','b','c'])
  expect([...completionItemIntents([work])]).toEqual([['d','archive'],['e','archive']])
  expect([...listIntentItemIndicators([work])]).toEqual([['d','conflict'],['e','waiting'],['new','conflict']])
  expect(syncOperationCount([row])).toBe(1)
  expect(firstSyncTarget([row],{listId:'l',itemId:'new'})).toBe('parent')
  const unrelated:SyncRow={id:'ordinary',listIds:['l'],itemIds:['e'],state:'error',counted:true,title:'E',description:''}
  expect(firstSyncTarget([row,unrelated],{listId:'l',itemId:'e'})).toBe('ordinary')
  expect(itemIndicatorState('error','conflict')).toBe('conflict')
  expect(itemIndicatorState('error','waiting')).toBe('error')
  const html=renderToStaticMarkup(createElement(SyncIndicator,{item:true,state:itemIndicatorState('error','conflict')!,name:'D',onConflict:()=>{}}))
  expect(html).toContain('class="item-card-sync" data-sync-state="conflict"')
  expect(html).toContain('Конфликт синхронизации — D')
})

it('preserves known outcomes but does not present an unknown or fenced conflict as a current choice',()=>{
  const work:import('./data/list-sync-ledger').SyncWork={id:'parent',kind:'lists',listIds:['l'],phase:'error',listAction:'merge',
    listIntent:{key:{accountId:'a',operationId:'parent',localListId:'l',remoteListId:'remote',kind:'merge'},status:'unknown'},
    listIntentItems:[{id:'m',listId:'l',outcome:'moved'},{id:'x',listId:'l',outcome:'reconciled'},{id:'y',listId:'l',outcome:'review'}]}
  const [row]=projectSyncWork([work],id=>id,id=>id,item=>item.name,false,false,()=>true)
  expect(row.children?.map(c=>c.status)).toEqual(['Перемещён','Исход согласован','Требуется сверка'])
  expect(row.state).toBe('error')
  expect(row.conflictItemIds).toEqual([])
  expect([...listIntentItemIndicators([work])]).toEqual([['y','error']])
  expect(syncEmptySuccess([row],'confirmed')).toBe(false)
})
