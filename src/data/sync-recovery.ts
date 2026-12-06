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

/** One active recovery, one coalesced request, and one foreground retry timer. */
export function createSyncRecovery(
  run: (force: boolean, isCurrent: () => boolean) => Promise<RecoveryResult>,
  onRetryScheduled: (delayMs: number) => void = () => {},
) {
  let disposed = false
  let running = false
  let queued: boolean | undefined
  let paused: boolean | undefined
  let failures = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let scheduledForce = false
  function scheduleRetry(force: boolean) {
    if (disposed) return
    if (timer !== undefined) { scheduledForce ||= force; return }
    scheduledForce = force
    const delay = retryDelays[Math.min(failures++, retryDelays.length - 1)]
    onRetryScheduled(delay)
    timer = setTimeout(() => request(scheduledForce), delay)
  }
  function request(force: boolean) {
    if (disposed) return
    force = force || paused === true || (timer !== undefined && scheduledForce)
    clearTimeout(timer)
    timer = undefined
    paused = undefined
    if (running) {
      queued = force || queued === true
      return
    }
    running = true
    void (async () => {
      let next: boolean | undefined = force
      try {
        while (!disposed && next !== undefined) {
          queued = undefined
          let result: RecoveryResult
          try { result = await run(next, () => !disposed) } catch { result = 'retry' }
          if (disposed) break
          if (result === 'paused' && queued !== undefined) {
            next = next || queued
            continue
          }
          if (result === 'paused') {
            paused = next || queued === true
            break
          }
          if (result === 'retry') {
            scheduleRetry(next || queued === true)
            break
          }
          failures = 0
          next = queued
        }
      } finally {
        running = false
      }
    })()
  }
  return {
    request,
    retry() { if (!running) scheduleRetry(false) },
    running: () => running,
    waiting: () => paused !== undefined || timer !== undefined,
    suspend() {
      if (timer !== undefined) paused = scheduledForce || paused === true
      clearTimeout(timer)
      timer = undefined
    },
    dispose() {
      disposed = true
      clearTimeout(timer)
      queued = undefined
      paused = undefined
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
