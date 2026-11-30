import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SyncIndicator } from './SyncIndicator'
import { SyncWorkspace } from './SyncWorkspace'
import { firstSyncTarget, nextSyncTarget, orderedSyncRows, syncEmptySuccess, syncOperationCount, listActionLocksItems, listCancellationAvailability, projectSyncWork, completionItemIntents, pendingListHidden, type SyncRow } from './sync-workspace-model'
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
