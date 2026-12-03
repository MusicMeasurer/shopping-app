import { describe, expect, it, vi } from 'vitest'
import { applyListOrder, moveLocalList, rememberListOrder, readLocalListPreferences, saveLocalListPreferences } from './local-list-preferences'

describe('device-local list order', () => {
  it('preserves local order despite a different incoming order, appends new lists', () => {
    const order = moveLocalList([], ['a','b','c'], 'b','a')
    expect(order).toEqual(['b','a','c'])
    expect(applyListOrder([{id:'c'},{id:'a'},{id:'d'},{id:'b'}],order).map(row=>row.id)).toEqual(['b','a','c','d'])
  })
  it('does not lose an existing preference during a partial read', () => {
    const order = ['a','b']
    expect(rememberListOrder(order,['b'])).toBe(order)
    expect(rememberListOrder(order,['c'])).toEqual(['a','b','c'])
  })
})

it('persists independent preferences per device workspace and validates saved sort values', () => {
  const values = new Map<string,string>()
  vi.stubGlobal('localStorage', {
    getItem: (key:string) => values.get(key) ?? null,
    setItem: (key:string, value:string) => { values.set(key,value) },
  })
  try {
    saveLocalListPreferences('a', {order:['b','a'],sorts:{b:'name-desc'}})
    expect(readLocalListPreferences('a')).toEqual({order:['b','a'],sorts:{b:'name-desc'}})
    expect(readLocalListPreferences('b')).toEqual({order:[],sorts:{}})
    values.set('b:list-preferences',JSON.stringify({order:['a','a',12],sorts:{a:'quantity-asc',b:'bad'}}))
    expect(readLocalListPreferences('b')).toEqual({order:['a'],sorts:{a:'quantity-asc'}})
  } finally { vi.unstubAllGlobals() }
})
