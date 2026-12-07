import { describe, expect, it } from 'vitest'
import { deletionCheckDelay, deletionCheckIntervalMs } from './account-deletion'
describe('deletion status interval', () => {
  it('is due on missing or invalid proof and at exactly 24h', () => {
    const now = 2 * deletionCheckIntervalMs
    for (const at of [undefined, NaN, now+1, now-deletionCheckIntervalMs, 0])
      expect(deletionCheckDelay(at,now)).toBe(0)
    expect(deletionCheckDelay(now,now)).toBe(deletionCheckIntervalMs)
    expect(deletionCheckDelay(now-deletionCheckIntervalMs+1,now)).toBe(1)
  })
})
