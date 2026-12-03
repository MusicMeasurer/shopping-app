import { describe, expect, it } from 'vitest'
import { applyListOrder, moveLocalList, rememberListOrder } from './local-list-preferences'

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
