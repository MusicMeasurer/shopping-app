export interface ResumeConditions {
  force: boolean
  unhealthy: boolean
  pending: boolean
  working: boolean
  deferred: boolean
  lastSuccess?: number
  now: number
}

/** The 30s throttle is for healthy idle workspaces only. */
export function shouldRecoverSync(state: ResumeConditions): boolean {
  if (state.force || state.unhealthy || state.pending || state.working || state.deferred) return true
  if (state.lastSuccess === undefined) return true
  const elapsed = state.now - state.lastSuccess
  return elapsed < 0 || elapsed >= 30_000
}

export function isRetryableSyncFailure(cause:unknown):boolean {
  const {code,status}=(cause??{}) as {code?:string;status?:number}
  return !code||code==='57014'||code==='40001'||code==='40P01'||code.startsWith('08')||(status??0)>=500
}

const retryDelays = [5_000, 15_000, 30_000, 60_000]
type RecoveryResult = 'retry' | 'paused' | void

export const syncReasons = { full: 1, push: 2, pull: 4 } as const
/** Only a completed initial feed can satisfy the immediate readiness read.
 * Independent hints/forced requests and any write or uncertain result win. */
export type PreparedPull = { position: string; at: number; revision: number }
export function coversReadinessPull(prepared: PreparedPull | undefined, state: {
  force: boolean; reasons: number; revision: number; position?: string;
  idle: boolean; pushDone: boolean; current: boolean; deferred: boolean; now: number
}): boolean {
  return !!prepared && !state.force && state.reasons === syncReasons.full &&
    state.revision === prepared.revision && state.position === prepared.position &&
    state.idle && state.pushDone && state.current && !state.deferred &&
    state.now >= prepared.at && state.now - prepared.at < 15_000
}

type RecoveryRequest = { force: boolean; reasons: number }
function merge(a: RecoveryRequest | undefined, b: RecoveryRequest): RecoveryRequest {
  return { force: !!a?.force || b.force, reasons: (a?.reasons ?? 0) | b.reasons }
}

/** One active recovery, one coalesced request, and one foreground retry timer.
 * The runner may consume new non-forced hints before their stage starts;
 * hints arriving during/after that stage are retained for the next pass. */
export function createSyncRecovery(
  run: (force: boolean, isCurrent: () => boolean, reasons: number, takeQueued: (mask: number) => number, retain: (mask: number) => void) => Promise<RecoveryResult>,
  onRetryScheduled: (delayMs: number) => void = () => {},
) {
  let disposed = false
  let running = false
  let queued: RecoveryRequest | undefined
  let paused: RecoveryRequest | undefined
  let failures = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let scheduled: RecoveryRequest | undefined
  let retained = 0
  function retain(mask: number) { retained |= mask }
  function takeQueued(mask: number) {
    if (!queued || queued.force) return 0
    const taken = queued.reasons & mask
    retain(taken)
    const remaining = queued.reasons & ~mask
    queued = remaining ? { force: false, reasons: remaining } : undefined
    return taken
  }
  function scheduleRetry(next: RecoveryRequest) {
    if (disposed) return
    scheduled = merge(scheduled, next)
    if (timer !== undefined) return
    const delay = retryDelays[Math.min(failures++, retryDelays.length - 1)]
    onRetryScheduled(delay)
    timer = setTimeout(() => {
      const wake = scheduled
      if (wake) request(wake.force, wake.reasons)
    }, delay)
  }
  function request(force: boolean, reasons: number = syncReasons.full) {
    if (disposed) return
    let next = merge(paused, { force, reasons })
    if (scheduled) next = merge(scheduled, next)
    clearTimeout(timer)
    timer = undefined
    paused = undefined
    scheduled = undefined
    if (running) {
      queued = merge(queued, next)
      return
    }
    running = true
    void (async () => {
      let work: RecoveryRequest | undefined = next
      try {
        while (!disposed && work !== undefined) {
          queued = undefined
          retained = 0
          let result: RecoveryResult
          try { result = await run(work.force, () => !disposed, work.reasons, takeQueued, retain) } catch { result = 'retry' }
          if (disposed) break
          const trailing = queued as RecoveryRequest | undefined
          work = { ...work, reasons: work.reasons | retained }
          if (result === 'paused' && trailing) {
            work = merge(work, trailing)
            continue
          }
          if (result === 'paused') {
            paused = work
            break
          }
          if (result === 'retry') {
            scheduleRetry(merge(trailing, work))
            break
          }
          failures = 0
          work = trailing
        }
      } finally {
        running = false
      }
    })()
  }
  return {
    request,
    retry() { if (!running) scheduleRetry({ force: false, reasons: syncReasons.full }) },
    running: () => running,
    waiting: () => paused !== undefined || timer !== undefined,
    suspend() {
      if (scheduled) paused = merge(paused, scheduled)
      clearTimeout(timer)
      timer = undefined
      scheduled = undefined
    },
    dispose() {
      disposed = true
      clearTimeout(timer)
      queued = undefined
      paused = undefined
      scheduled = undefined
    },
  }
}

export type SyncPullOutcome = 'done' | 'retry' | 'error' | 'cancelled'
type PullMode = 'all' | 'changed'

/** Joining a read is not an invalidation. An actual new server/write hint
 * retains one trailing read (with the strongest mode) until observed. */
export function createSyncPullRequests(run: (mode: PullMode) => Promise<SyncPullOutcome> | undefined) {
  let running: Promise<SyncPullOutcome> | undefined
  let queued: PullMode | undefined
  let disposed = false
  function request(mode: PullMode, invalidate = true): Promise<SyncPullOutcome> | undefined {
    if (disposed) return
    if (running) {
      if (invalidate && (mode === 'all' || !queued)) queued = mode
      return running
    }
    const first = run(mode)
    if (!first) return
    const task = first.then(async outcome => {
      running = undefined
      if (disposed) return 'cancelled' as const
      const next = queued
      queued = undefined
      return next ? await request(next) ?? outcome : outcome
    }, cause => {
      running = undefined
      queued = undefined
      throw cause
    })
    running = task
    return task
  }
  return { request, dispose() { disposed = true; queued = undefined } }
}
