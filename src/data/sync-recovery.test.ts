import { describe, expect, it, vi } from 'vitest'
import { coversReadinessPull, createSyncPullRequests, createSyncRecovery, shouldRecoverSync, syncReasons, type ResumeConditions, type SyncPullOutcome } from './sync-recovery'

const healthy: ResumeConditions = {
  force: false, unhealthy: false, pending: false, working: false, deferred: false,
  lastSuccess: 1000, now: 30_999,
}
describe('resume policy', () => {
  it('skips only healthy idle returns within 30 seconds', () => {
    expect(shouldRecoverSync(healthy)).toBe(false)
    expect(shouldRecoverSync({ ...healthy, now: 31_000 })).toBe(true)
    expect(shouldRecoverSync({ ...healthy, lastSuccess: undefined })).toBe(true)
    expect(shouldRecoverSync({ ...healthy, now: 999 })).toBe(true)
    for (const key of ['force', 'unhealthy', 'pending', 'working', 'deferred'] as const)
      expect(shouldRecoverSync({ ...healthy, [key]: true })).toBe(true)
  })
  it('coalesces busy requests and preserves a forced retry without parallel execution', async () => {
    const seen: boolean[] = []
    let finish!: () => void
    const runner = createSyncRecovery(async force => {
      seen.push(force)
      if (seen.length === 1) await new Promise<void>(resolve => { finish = resolve })
    })
    runner.request(false)
    runner.request(false)
    runner.request(true)
    runner.request(false)
    expect(seen).toEqual([false])
    finish()
    await vi.waitFor(() => expect(runner.running()).toBe(false))
    expect(seen).toEqual([false, true])
  })
  it('disposal cancels a queued request and invalidates a late result', async () => {
    let finish!: () => void
    const run = vi.fn(async (_force: boolean, current: () => boolean) => {
      await new Promise<void>(resolve => { finish = resolve })
      expect(current()).toBe(false)
    })
    const runner = createSyncRecovery(run)
    runner.request(false)
    runner.request(true)
    runner.dispose()
    finish()
    await vi.waitFor(() => expect(runner.running()).toBe(false))
    expect(run).toHaveBeenCalledOnce()
  })
})

it('backs off through temporary failures and resumes immediately after a foreground wake', async () => {
  vi.useFakeTimers()
  try {
    const run = vi.fn<() => Promise<'retry' | void>>().mockResolvedValue('retry')
    const schedule = vi.fn()
    const runner = createSyncRecovery(run, schedule)
    runner.request(false)
    for (const delay of [5_000, 15_000, 30_000, 60_000, 60_000]) {
      await vi.advanceTimersByTimeAsync(0)
      expect(schedule).toHaveBeenLastCalledWith(delay)
      await vi.advanceTimersByTimeAsync(delay)
    }
    expect(run).toHaveBeenCalledTimes(6)
    runner.suspend()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(run).toHaveBeenCalledTimes(6)
    run.mockResolvedValue(undefined)
    runner.request(false)
    expect(run).toHaveBeenCalledTimes(7)
    runner.dispose()
  } finally { vi.useRealTimers() }
})

it('retains a forced reconnect deferred by profile readiness until the next lifecycle wake', async () => {
  let ready = false
  const run = vi.fn(async (_force: boolean) => ready ? undefined : 'paused' as const)
  const runner = createSyncRecovery(run)
  runner.request(true)
  await vi.waitFor(() => expect(runner.waiting()).toBe(true))
  ready = true
  runner.request(false)
  await vi.waitFor(() => expect(runner.running()).toBe(false))
  expect(run.mock.calls.map(([force]) => force)).toEqual([true, true])
  runner.dispose()
})

describe('pull request ownership', () => {
  function deferredRead() {
    let finish!: (value: SyncPullOutcome) => void
    const promise = new Promise<SyncPullOutcome>(resolve => { finish = resolve })
    return { promise, finish }
  }
  it('joins the same pull without scheduling another read', async () => {
    const read = deferredRead()
    const run = vi.fn(() => read.promise)
    const requests = createSyncPullRequests(run)
    const first = requests.request('changed')
    expect(requests.request('changed', false)).toBe(first)
    read.finish('done')
    expect(await first).toBe('done')
    expect(run).toHaveBeenCalledOnce()
  })
  it('retains new invalidations and the strongest mode, and reports the trailing outcome', async () => {
    const a = deferredRead(), b = deferredRead()
    const run = vi.fn<(mode: 'all' | 'changed') => Promise<SyncPullOutcome>>()
      .mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    const requests = createSyncPullRequests(run)
    const first = requests.request('changed')
    requests.request('changed')
    requests.request('all')
    requests.request('changed')
    a.finish('done')
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run.mock.calls).toEqual([['changed'], ['all']])
    b.finish('retry')
    expect(await first).toBe('retry')
  })
  it('does not execute a queued read after disposal', async () => {
    const a = deferredRead()
    const run = vi.fn(() => a.promise)
    const requests = createSyncPullRequests(run)
    const first = requests.request('changed')
    requests.request('all')
    requests.dispose()
    a.finish('done')
    expect(await first).toBe('cancelled')
    expect(run).toHaveBeenCalledOnce()
  })
})

it('merges queue and feed hints before their stage but retains a hint arriving during the read', async () => {
  const seen: number[] = []
  let resumeAuth!: () => void
  let resumePull!: () => void
  const runner = createSyncRecovery(async (_force, _current, reasons, takeQueued) => {
    seen.push(reasons)
    if (seen.length !== 1) return
    await new Promise<void>(resolve => { resumeAuth = resolve })
    expect(takeQueued(syncReasons.push | syncReasons.pull)).toBe(syncReasons.push | syncReasons.pull)
    await new Promise<void>(resolve => { resumePull = resolve })
  })
  runner.request(false)
  runner.request(false, syncReasons.push)
  runner.request(false, syncReasons.pull)
  resumeAuth()
  await vi.waitFor(() => expect(resumePull).toBeTypeOf('function'))
  runner.request(false, syncReasons.pull)
  resumePull()
  await vi.waitFor(() => expect(runner.running()).toBe(false))
  expect(seen).toEqual([syncReasons.full, syncReasons.pull])
})
it('never consumes a forced manual request as an incidental feed hint', async () => {
  let release!: () => void
  const seen: boolean[] = []
  const runner = createSyncRecovery(async (force, _current, _reasons, takeQueued) => {
    seen.push(force)
    if (seen.length !== 1) return
    await new Promise<void>(resolve => { release = resolve })
    expect(takeQueued(syncReasons.full | syncReasons.pull)).toBe(0)
  })
  runner.request(false, syncReasons.pull)
  runner.request(true)
  release()
  await vi.waitFor(() => expect(runner.running()).toBe(false))
  expect(seen).toEqual([false, true])
})

it('retains accepted and implicit read reasons through a failed or paused pass', async () => {
  vi.useFakeTimers()
  try {
    let release!: () => void
    const seen: number[] = []
    const runner = createSyncRecovery(async (_force, _current, reasons, takeQueued, retain) => {
      seen.push(reasons)
      if (seen.length === 1) {
        await new Promise<void>(resolve => { release = resolve })
        expect(takeQueued(syncReasons.pull)).toBe(syncReasons.pull)
        retain(syncReasons.push)
        return 'retry'
      }
    })
    runner.request(false, syncReasons.push)
    runner.request(false, syncReasons.pull)
    release()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(seen).toEqual([syncReasons.push, syncReasons.push | syncReasons.pull])
    runner.dispose()
  } finally { vi.useRealTimers() }
})


it('AR-8.2 only a complete, current, idle readiness read covers the next Pull',()=>{
  const prepared={position:'14',revision:2,at:1_000}
  const ready={force:false,reasons:syncReasons.full as number,revision:2,position:'14',idle:true,pushDone:true,current:true,deferred:false,now:1_100}
  expect(coversReadinessPull(prepared,ready)).toBe(true)
  expect(coversReadinessPull(undefined,ready)).toBe(false)
  for(const changed of [{force:true},{reasons:syncReasons.full|syncReasons.pull},{reasons:syncReasons.full|syncReasons.push},
    {revision:3},{position:'15'},{position:undefined},{idle:false},{pushDone:false},{current:false},{deferred:true},
    {now:16_000},{now:999}]) expect(coversReadinessPull(prepared,{...ready,...changed})).toBe(false)
})
