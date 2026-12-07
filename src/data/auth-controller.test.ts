import { describe, expect, it, vi } from 'vitest'
import { createAuthController, type AuthClient } from './auth-controller'
import type { SessionCandidate } from './auth-scope'
import { createSignOutGuard } from './signout-guard'
import type { AuthView } from './auth-view'
import { exportAuthStages } from './auth-flow-diagnostics'

const id = '123e4567-e89b-42d3-a456-426614174000'
const secondId = '223e4567-e89b-42d3-a456-426614174001'
const session: SessionCandidate = { user: { id }, access_token: 'token' }

function fakeClient(initial: SessionCandidate | null = null) {
  let notify: (event: string, session: SessionCandidate | null) => void = () => {}
  const unsubscribe = vi.fn()
  const client: AuthClient = {
    getSession: vi.fn(async () => ({ data: { session: initial }, error: null })),
    onAuthStateChange: (callback) => {
      notify = callback
      return { data: { subscription: { unsubscribe } } }
    },
    signInWithPassword: vi.fn(async () => ({ error: null })),
    signOut: vi.fn(async () => ({ error: null })),
  }
  return { client, notify: (event: string, value: SessionCandidate | null) => notify(event, value), unsubscribe }
}

describe('auth controller', () => {
  it('restores a previously verified local account only while offline and never claims cloud identity', async () => {
    const fake = fakeClient(session)
    const views: AuthView[] = []
    vi.stubGlobal('navigator', { onLine: false })
    try {
      const controller = createAuthController(fake.client, view => views.push(view), undefined,
        async () => null, async candidate => candidate.user.id)
      await controller.initialize()
      expect(views.at(-1)).toEqual({ status: 'offline-account', accountId: id })
      controller.dispose()
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('rejects an unbound local account even when offline', async () => {
    const fake = fakeClient(session)
    const views: AuthView[] = []
    vi.stubGlobal('navigator', { onLine: false })
    try {
      const controller = createAuthController(fake.client, view => views.push(view), undefined,
        async () => null, async () => secondId)
      await controller.initialize()
      expect(views.at(-1)).toEqual({ status: 'guest' })
      controller.dispose()
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('restores a session and hides it on signout', async () => {
    const fake = fakeClient(session)
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view))
    await controller.initialize()
    expect(views.at(-1)).toEqual({ status: 'account', accountId: id })
    await controller.signOut()
    expect(views.slice(-2)).toEqual([{ status: 'checking' }, { status: 'guest' }])
    controller.dispose()
    expect(fake.unsubscribe).toHaveBeenCalledOnce()
  })
  it('does not let a stale getSession overwrite a newer auth event', async () => {
    let resolve!: (result: { data: { session: SessionCandidate | null }; error: null }) => void
    const fake = fakeClient()
    fake.client.getSession = () => new Promise(r => { resolve = r })
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view))
    const pending = controller.initialize()
    fake.notify('SIGNED_OUT', null)
    resolve({ data: { session }, error: null })
    await pending
    expect(views.at(-1)).toEqual({ status: 'guest' })
    controller.dispose()
  })
  it('keeps the workspace locked when signout returns an error', async () => {
    const fake = fakeClient(session)
    fake.client.signOut = async () => ({ error: { message: 'offline' } })
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view))
    await controller.initialize()
    await expect(controller.signOut()).rejects.toThrow('offline')
    expect(views.at(-1)).toEqual({ status: 'checking' })
    controller.dispose()
  })
  it('switches between distinct account identities without retaining the previous account view', async () => {
    const fake = fakeClient(session)
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view))
    await controller.initialize()
    fake.notify('SIGNED_OUT', null)
    fake.notify('SIGNED_IN', { user: { id: secondId }, access_token: 'second-token' })
    expect(views).toEqual([
      { status: 'account', accountId: id },
      { status: 'guest' },
      { status: 'account', accountId: secondId },
    ])
    controller.dispose()
  })
  it('rejects expired sessions on refresh and ignores callbacks after disposal', async () => {
    const fake = fakeClient(session)
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view))
    await controller.initialize()
    fake.notify('TOKEN_REFRESHED', { ...session, expires_at: 1 })
    expect(views.at(-1)).toEqual({ status: 'guest' })
    controller.dispose()
    const count = views.length
    fake.notify('SIGNED_IN', session)
    expect(views).toHaveLength(count)
  })
  it('does not reopen account data when auth events arrive during a pending signout', async () => {
    const fake = fakeClient(session)
    let finish!: (value: { error: null }) => void
    fake.client.signOut = () => new Promise(resolve => { finish = resolve })
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view))
    await controller.initialize()
    const pending = controller.signOut()
    fake.notify('TOKEN_REFRESHED', session)
    fake.notify('SIGNED_IN', session)
    expect(views.at(-1)).toEqual({ status: 'checking' })
    finish({ error: null })
    await pending
    expect(views.at(-1)).toEqual({ status: 'guest' })
    controller.dispose()
  })
  it('keeps account hidden until server verification succeeds', async () => {
    const fake = fakeClient(session)
    let resolve!: (id: string | null) => void
    const verify = vi.fn(() => new Promise<string | null>(r => { resolve = r }))
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view), undefined, verify)
    const pending = controller.initialize()
    await vi.waitFor(() => expect(views.at(-1)).toEqual({ status: 'checking' }))
    resolve(id)
    await pending
    expect(views.at(-1)).toEqual({ status: 'account', accountId: id })
    controller.dispose()
  })
  it('ignores a server verification result arriving after signout', async () => {
    const fake = fakeClient(session)
    let resolve!: (id: string | null) => void
    const verify = () => new Promise<string | null>(r => { resolve = r })
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view), undefined, verify)
    const pending = controller.initialize()
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
    await controller.signOut()
    resolve(id)
    await pending
    expect(views.at(-1)).toEqual({ status: 'guest' })
    controller.dispose()
  })
  it('rejects server verification of a different account', async () => {
    const fake = fakeClient(session)
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view), undefined, async () => secondId)
    await controller.initialize()
    expect(views.at(-1)).toEqual({ status: 'guest' })
    controller.dispose()
  })
  it('does not publish a session returned after disposal', async () => {
    let resolve!: (result: { data: { session: SessionCandidate | null }; error: null }) => void
    const fake = fakeClient()
    fake.client.getSession = () => new Promise(r => { resolve = r })
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view))
    const pending = controller.initialize()
    controller.dispose()
    resolve({ data: { session }, error: null })
    await pending
    expect(views).toEqual([])
  })
})

it('keeps the verified account mounted during a same-account session refresh', async () => {
  const fake = fakeClient(session)
  const views: AuthView[] = []
  const verify = vi.fn(async () => id)
  const controller = createAuthController(fake.client, view => views.push(view), undefined, verify)
  await controller.initialize()
  const start = views.length
  fake.notify('TOKEN_REFRESHED', session)
  await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(2))
  expect(views.slice(start)).toEqual([{ status: 'account', accountId: id }])
  controller.dispose()
})

it('keeps the current workspace on a temporary verification failure and drops a rejected identity', async () => {
  const fake = fakeClient(session)
  const views: AuthView[] = []
  const verify = vi.fn<() => Promise<string | null>>().mockResolvedValue(id)
  const controller = createAuthController(fake.client, view => views.push(view), undefined, verify)
  await controller.initialize()
  verify.mockRejectedValueOnce(new Error('connection stalled'))
  fake.notify('SIGNED_IN', session)
  await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(2))
  expect(views.at(-1)).toEqual({ status: 'account', accountId: id })
  verify.mockResolvedValueOnce(null)
  fake.notify('TOKEN_REFRESHED', session)
  await vi.waitFor(() => expect(views.at(-1)).toEqual({ status: 'guest' }))
  controller.dispose()
})

it('times out a stalled sign-out and keeps the persistent guard until retry succeeds after restart', async () => {
  vi.useFakeTimers()
  try {
    const values = new Map<string, string>()
    const store = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    }
    const guard = createSignOutGuard(store)
    const fake = fakeClient(session)
    fake.client.signOut = () => new Promise(() => {})
    const original = createAuthController(fake.client, () => {}, guard)
    await original.initialize()
    const stalled = expect(original.signOut()).rejects.toThrow('Sign-out timed out')
    await vi.advanceTimersByTimeAsync(12000)
    await stalled
    expect(guard.isPending()).toBe(true)
    original.dispose()

    const restartedClient = fakeClient(session)
    const views: AuthView[] = []
    const restarted = createAuthController(restartedClient.client, view => views.push(view), createSignOutGuard(store))
    await restarted.initialize()
    expect(restartedClient.client.getSession).not.toHaveBeenCalled()
    expect(views.at(-1)).toEqual({ status: 'checking' })
    await restarted.signOut()
    expect(views.at(-1)).toEqual({ status: 'guest' })
    expect(guard.isPending()).toBe(false)
    restarted.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it('finishes sign-out automatically when the server confirms it after the UI deadline', async () => {
  vi.useFakeTimers()
  try {
    const values = new Map<string, string>()
    const guard = createSignOutGuard({
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value) },
      removeItem: key => { values.delete(key) },
    })
    const fake = fakeClient(session)
    let finish!: (result: { error: null }) => void
    fake.client.signOut = vi.fn(() => new Promise<{ error: null }>(resolve => { finish = resolve }))
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view), guard)
    await controller.initialize()
    const timedOut = expect(controller.signOut()).rejects.toThrow('Sign-out timed out')
    await vi.advanceTimersByTimeAsync(12000)
    await timedOut
    await controller.initialize()
    expect(guard.isPending()).toBe(true)
    expect(views.at(-1)).toEqual({ status: 'checking' })
    finish({ error: null })
    await vi.advanceTimersByTimeAsync(0)
    expect(guard.isPending()).toBe(false)
    expect(views.at(-1)).toEqual({ status: 'guest' })
    expect(fake.client.signOut).toHaveBeenCalledOnce()
    controller.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it('clears a deleted-account marker after a timed-out local logout eventually succeeds', async () => {
  vi.useFakeTimers()
  try {
    const values = new Map<string, string>()
    const guard = createSignOutGuard({
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value) },
      removeItem: key => { values.delete(key) },
    })
    const fake = fakeClient(session)
    let savedSession: SessionCandidate | null = session
    fake.client.getSession = vi.fn(async () => ({ data: { session: savedSession }, error: null }))
    let finishFirst!: (result: { error: null }) => void
    fake.client.signOut = vi.fn()
      .mockImplementationOnce(() => new Promise<{ error: null }>(resolve => { finishFirst = resolve }))
      .mockResolvedValueOnce({ error: null })
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view), guard)
    await controller.initialize()

    let deletedSignOutAccount: string | null = id
    const clearDeletionMarker = () => {
      if (deletedSignOutAccount === id) deletedSignOutAccount = null
    }
    const timedOut = expect(controller.signOut('local', clearDeletionMarker))
      .rejects.toThrow('Sign-out timed out')
    await vi.advanceTimersByTimeAsync(12000)
    await timedOut
    expect(deletedSignOutAccount).toBe(id)
    expect(guard.isPending()).toBe(true)

    // The abandoned Promise resolves after the UI has already shown Retry.
    finishFirst({ error: null })
    await vi.advanceTimersByTimeAsync(0)
    expect(deletedSignOutAccount).toBeNull()
    expect(guard.isPending()).toBe(false)
    expect(views.at(-1)).toEqual({ status: 'guest' })

    // A later account must use the normal global logout, not stale local scope.
    savedSession = { user: { id: secondId }, access_token: 'second-token' }
    await controller.confirmSession(secondId)
    expect(views.at(-1)).toEqual({ status: 'account', accountId: secondId })
    await controller.signOut(deletedSignOutAccount ? 'local' : undefined)
    expect(fake.client.signOut).toHaveBeenCalledTimes(2)
    expect(fake.client.signOut).toHaveBeenNthCalledWith(1, 'local')
    expect(fake.client.signOut).toHaveBeenNthCalledWith(2)
    expect(views.at(-1)).toEqual({ status: 'guest' })
    controller.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it('can retry a deleted account local sign-out after an earlier request stalls indefinitely', async () => {
  vi.useFakeTimers()
  try {
    const values = new Map<string, string>()
    const guard = createSignOutGuard({
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value) },
      removeItem: key => { values.delete(key) },
    })
    const fake = fakeClient(session)
    const stalled = new Promise<{ error: null }>(() => {})
    fake.client.signOut = vi.fn()
      .mockImplementationOnce(() => stalled)
      .mockResolvedValueOnce({ error: null })
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view), guard)
    await controller.initialize()

    const first = expect(controller.signOut('local')).rejects.toThrow('Sign-out timed out')
    await vi.advanceTimersByTimeAsync(12000)
    await first
    expect(guard.isPending()).toBe(true)
    expect(views.at(-1)).toEqual({ status: 'checking' })

    await controller.signOut('local')
    expect(fake.client.signOut).toHaveBeenCalledTimes(2)
    expect(fake.client.signOut).toHaveBeenNthCalledWith(1, 'local')
    expect(fake.client.signOut).toHaveBeenNthCalledWith(2, 'local')
    expect(guard.isPending()).toBe(false)
    expect(views.at(-1)).toEqual({ status: 'guest' })
    controller.dispose()
  } finally {
    vi.useRealTimers()
  }
})


it('confirms the first password sign-in even if Safari does not deliver a SIGNED_IN event', async () => {
  const fake = fakeClient()
  let saved: SessionCandidate | null = null
  fake.client.getSession = vi.fn(async () => ({ data: { session: saved }, error: null }))
  fake.client.signInWithPassword = vi.fn(async () => { saved = session; return { error: null } })
  const verified = vi.fn(async candidate => candidate.user.id)
  const views: AuthView[] = []
  const controller = createAuthController(fake.client, view => views.push(view), undefined, verified)
  await controller.initialize()
  expect(views.at(-1)).toEqual({ status: 'guest' })
  // Simulate WebKit's missed/delayed SIGNED_IN notification.
  await controller.signIn('test@example.invalid', 'unrecorded-test-password')
  expect(views.at(-1)).toEqual({ status: 'account', accountId: id })
  expect(verified).toHaveBeenCalledOnce()
  controller.dispose()
})

it('rechecks a verified session if an Auth refresh event races with first sign-in', async () => {
  const fake = fakeClient()
  let saved: SessionCandidate | null = null
  let finishFirst!: (account: string | null) => void
  let attempts = 0
  const verify = vi.fn(() => {
    attempts++
    if (attempts === 1) return new Promise<string | null>(resolve => { finishFirst = resolve })
    return Promise.resolve(id)
  })
  fake.client.getSession = vi.fn(async () => ({ data: { session: saved }, error: null }))
  fake.client.signInWithPassword = vi.fn(async () => { saved = session; return { error: null } })
  const views: AuthView[] = []
  const controller = createAuthController(fake.client, view => views.push(view), undefined, verify)
  await controller.initialize()
  const pending = controller.signIn('test@example.invalid', 'test-password')
  await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(1))
  fake.notify('TOKEN_REFRESHED', session)
  finishFirst(id)
  await pending
  await vi.waitFor(() => expect(views.at(-1)).toEqual({ status: 'account', accountId: id }))
  expect(fake.client.getSession).toHaveBeenCalledTimes(3)
  controller.dispose()
})

it('does not open a linked account if the saved Auth session belongs to another user', async () => {
  const fake = fakeClient(session)
  const views: AuthView[] = []
  const controller = createAuthController(fake.client, view => views.push(view),
    undefined, async candidate => candidate.user.id)
  await expect(controller.confirmSession(secondId)).rejects.toThrow('Не удалось подтвердить сессию')
  expect(views).toEqual([])
  controller.dispose()
})

it('never publishes a saved session when server identity verification rejects it', async () => {
  const fake = fakeClient()
  fake.client.getSession = vi.fn(async () => ({ data: { session }, error: null }))
  const views: AuthView[] = []
  const controller = createAuthController(fake.client, view => views.push(view),
    undefined, async () => secondId)
  await expect(controller.confirmSession(id)).rejects.toThrow('Не удалось проверить аккаунт')
  expect(views).toEqual([])
  controller.dispose()
})

it('recovers a transient first verification failure with a normal retry, no page restart', async () => {
  const fake = fakeClient()
  let saved: SessionCandidate | null = null
  fake.client.getSession = vi.fn(async () => ({ data: { session: saved }, error: null }))
  fake.client.signInWithPassword = vi.fn(async () => { saved = session; return { error: null } })
  let verifyCount = 0
  const verify = async () => {
    if (++verifyCount === 1) throw { code: 'temporary_network', status: 503 }
    return id
  }
  const views: AuthView[] = []
  const controller = createAuthController(fake.client, view => views.push(view), undefined, verify)
  await expect(controller.signIn('test@example.invalid', 'test-password')).rejects.toMatchObject({ status: 503 })
  expect(views).toEqual([])
  await controller.signIn('test@example.invalid', 'test-password')
  expect(views.at(-1)).toEqual({ status: 'account', accountId: id })
  controller.dispose()
})


describe('active session recovery', () => {
  it('does not authorize work on a retained view after a transient failure, then rechecks successfully', async () => {
    const fake = fakeClient(session)
    const views: AuthView[] = []
    const verify = vi.fn<() => Promise<string | null>>().mockResolvedValue(id)
    const controller = createAuthController(fake.client, view => views.push(view), undefined, verify)
    await controller.initialize()
    verify.mockRejectedValueOnce(new Error('temporary network failure'))
    expect(await controller.recheckSession(id)).toBe(false)
    expect(views.at(-1)).toEqual({ status: 'account', accountId: id })
    expect(await controller.recheckSession(id)).toBe(true)
    verify.mockResolvedValueOnce(null)
    expect(await controller.recheckSession(id)).toBe(false)
    expect(views.at(-1)).toEqual({ status: 'guest' })
    controller.dispose()
  })
  it('bounds a stalled check and ignores its late result after a successful retry', async () => {
    vi.useFakeTimers()
    try {
      const fake = fakeClient(session)
      const views: AuthView[] = []
      let finish!: (value: string | null) => void
      const verify = vi.fn<() => Promise<string | null>>().mockResolvedValue(id)
      const controller = createAuthController(fake.client, view => views.push(view), undefined, verify)
      await controller.initialize()
      verify.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      const stalled = controller.recheckSession(id)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(await stalled).toBe(false)
      expect(await controller.recheckSession(id)).toBe(true)
      finish(null)
      await Promise.resolve()
      expect(views.at(-1)).toEqual({ status: 'account', accountId: id })
      controller.dispose()
    } finally { vi.useRealTimers() }
  })
  it('does not authorize the old account if the session changed during recovery', async () => {
    const fake = fakeClient(session)
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view), undefined, async candidate => candidate.user.id)
    await controller.initialize()
    fake.client.getSession = vi.fn(async () => ({ data: { session: { ...session, user: { id: secondId } } }, error: null }))
    expect(await controller.recheckSession(id)).toBe(false)
    expect(views).toContainEqual({ status: 'guest' })
    await vi.waitFor(() => expect(views.at(-1)).toEqual({ status: 'account', accountId: secondId }))
    controller.dispose()
  })
})

it('records a failed deleted-account SDK logout without lifting the guard, then records successful retry', async () => {
  const values = new Map<string, string>()
  const store = { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) } }
  vi.stubGlobal('sessionStorage', store)
  try {
    const guard = createSignOutGuard(store)
    const fake = fakeClient(session)
    fake.client.signOut = vi.fn<AuthClient['signOut']>()
      .mockResolvedValueOnce({ error: { message: 'private@example.test token=secret', status: 500 } } as Awaited<ReturnType<AuthClient['signOut']>>)
      .mockResolvedValueOnce({ error: null })
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, v => views.push(v), guard)
    await controller.initialize()
    await expect(controller.signOut('local')).rejects.toThrow()
    expect(guard.isPending()).toBe(true)
    expect(views.at(-1)).toEqual({ status: 'checking' })
    expect(exportAuthStages()).toContain('signout_sdk_error')
    expect(exportAuthStages()).toContain('http_500')
    expect(exportAuthStages()).not.toContain('private@example.test')
    expect(exportAuthStages()).not.toContain('token=secret')
    await controller.signOut('local')
    expect(guard.isPending()).toBe(false)
    expect(views.at(-1)).toEqual({ status: 'guest' })
    expect(exportAuthStages()).toContain('signout_sdk_success')
    controller.dispose()
  } finally { vi.unstubAllGlobals() }
})

it('joins overlapping verification only within one generation and never caches a finished result', async () => {
  const fake = fakeClient(session)
  let finish!: (value: string | null) => void
  const verify = vi.fn((_candidate: SessionCandidate) => new Promise<string | null>(resolve => { finish = resolve }))
  const controller = createAuthController(fake.client, () => {}, undefined, verify)
  const first = controller.initialize()
  const second = controller.confirmSession(id)
  await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(1))
  finish(id)
  await first
  await expect(second).resolves.toBe(id)
  const third = controller.confirmSession(id)
  await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(2))
  finish(id)
  await expect(third).resolves.toBe(id)
  controller.dispose()
})

it('does not reuse a pending verification after an auth event or reopen on its late completion', async () => {
  const fake = fakeClient(session)
  const resolvers: ((value: string | null) => void)[] = []
  const verify = vi.fn((_candidate: SessionCandidate) => new Promise<string | null>(resolve => { resolvers.push(resolve) }))
  const views: AuthView[] = []
  const controller = createAuthController(fake.client, view => views.push(view), undefined, verify)
  const first = controller.initialize()
  await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce())
  fake.notify('TOKEN_REFRESHED', session)
  await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(2))
  fake.notify('SIGNED_OUT', null)
  resolvers[0](id)
  resolvers[1](id)
  await first
  await Promise.resolve()
  expect(views.at(-1)).toEqual({ status: 'guest' })
  controller.dispose()
})

it('bounds concurrent startup checks and ignores a late session after recovery', async () => {
  vi.useFakeTimers()
  try {
    const fake = fakeClient(session)
    let finish!: (value: Awaited<ReturnType<AuthClient['getSession']>>) => void
    const read = vi.fn<AuthClient['getSession']>()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValue({ data: { session }, error: null })
    fake.client.getSession = read
    const views: AuthView[] = []
    const controller = createAuthController(fake.client, view => views.push(view), undefined, async () => id)
    const first = controller.initialize()
    const joined = controller.initialize()
    expect(read).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(15_000)
    await Promise.all([first, joined])
    expect(views.at(-1)?.status).toBe('unavailable')
    await controller.initialize()
    finish({ data: { session: null }, error: null })
    await Promise.resolve()
    expect(views.at(-1)).toEqual({ status: 'account', accountId: id })
    controller.dispose()
  } finally { vi.useRealTimers() }
})

it('rejects a revoked refresh session and ignores stale SDK notifications after intentional logout', async () => {
  const fake = fakeClient(session)
  const views: AuthView[] = []
  const invalid = vi.fn()
  const controller = createAuthController(fake.client, view => views.push(view), undefined, async () => id, undefined, invalid)
  await controller.initialize()
  vi.mocked(fake.client.getSession).mockResolvedValueOnce({
    data: { session: null }, error: { code: 'refresh_token_not_found', message: 'Revoked' },
  })
  expect(await controller.recheckSession(id)).toBe(false)
  expect(invalid).toHaveBeenCalledOnce()
  expect(controller.status()).toBe('guest')
  await controller.signOut()
  fake.notify('TOKEN_REFRESHED', session)
  await controller.initialize()
  expect(controller.status()).toBe('guest')
  expect(invalid).toHaveBeenCalledOnce()
  await controller.confirmSession(id)
  expect(controller.status()).toBe('account')
  controller.dispose()
})

it('AR-2 leaves automatic Auth dormant and fences a verification on suspension', async () => {
  const fake = fakeClient(session)
  const subscribe = vi.spyOn(fake.client, 'onAuthStateChange')
  const views: AuthView[] = []
  let resolve!: (account: string) => void
  const verify = vi.fn(() => new Promise<string>(r => { resolve = r }))
  const controller = createAuthController(fake.client, view => views.push(view), undefined, verify,
    undefined, undefined, { automatic: false, initialView: { status:'guest' } })
  expect(subscribe).not.toHaveBeenCalled()
  expect(fake.client.getSession).not.toHaveBeenCalled()
  controller.setAutomatic(true)
  expect(subscribe).toHaveBeenCalledOnce()
  const pending = controller.initialize()
  await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce())
  controller.setAutomatic(false)
  expect(fake.unsubscribe).toHaveBeenCalledOnce()
  resolve(id)
  await pending
  expect(views.some(view => view.status === 'account')).toBe(false)
  fake.notify('TOKEN_REFRESHED', session)
  expect(verify).toHaveBeenCalledOnce()
  controller.dispose()
})

it('hands off a verified admission only while the same auth and caller scope are current', async () => {
  vi.useFakeTimers()
  try {
    const fresh = { ...session, expires_at: Date.now() / 1000 + 60 }
    const fake = fakeClient(fresh)
    const verify = vi.fn(async () => id)
    const controller = createAuthController(fake.client, () => {}, undefined, verify)
    let current = true
    let proof: (() => boolean) | undefined
    expect(await controller.recheckSession(id, () => current, value => { proof = value })).toBe(true)
    expect(proof?.()).toBe(true)
    expect(verify).toHaveBeenCalledOnce()
    current = false
    expect(proof?.()).toBe(false)
    current = true
    fake.notify('TOKEN_REFRESHED', { ...fresh, access_token: 'new-token' })
    expect(proof?.()).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(await controller.recheckSession(id, () => current, value => { proof = value })).toBe(true)
    expect(proof?.()).toBe(true)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(proof?.()).toBe(false)
    controller.dispose()
  } finally { vi.useRealTimers() }
})

it('does not reopen an invalidated session while its independent deletion proof is pending', async () => {
  const fake = fakeClient(session)
  let release!: () => void
  const proof = vi.fn((_account: string, _current: () => boolean) => new Promise<void>(resolve => { release = resolve }))
  const views: AuthView[] = []
  const controller = createAuthController(fake.client, v => views.push(v), undefined,
    async () => id, undefined, undefined, { beforeInvalidation: proof })
  await controller.initialize()
  fake.notify('SIGNED_OUT', null)
  expect(proof).toHaveBeenCalledWith(id, expect.any(Function))
  controller.setAutomatic(false)
  expect(proof.mock.calls[0][1]()).toBe(false)
  release()
  await Promise.resolve()
  expect(views.at(-1)).toEqual({status:'account',accountId:id})
  controller.dispose()
})


describe('AR-6 shared deadline and late completion', () => {
  it('uses one budget across session read and verification, fences late proof and retries immediately', async () => {
    vi.useFakeTimers()
    try {
      const fake = fakeClient(session)
      let finishRead!: (value: Awaited<ReturnType<AuthClient['getSession']>>) => void
      let finishIdentity!: (value: string | null) => void
      const views: AuthView[] = []
      fake.client.getSession = vi.fn<AuthClient['getSession']>()
        .mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
        .mockResolvedValue({data:{session},error:null})
      const verify = vi.fn((_candidate: SessionCandidate, _current?: () => boolean) => Promise.resolve<string|null>(id))
        .mockImplementationOnce(() => new Promise(resolve => { finishIdentity = resolve }))
      const controller = createAuthController(fake.client, v => views.push(v), undefined, verify)
      const pending = expect(controller.confirmSession(id)).rejects.toMatchObject({name:'TimeoutError'})
      await vi.advanceTimersByTimeAsync(12_000)
      finishRead({data:{session},error:null})
      await vi.advanceTimersByTimeAsync(0)
      expect(verify).toHaveBeenCalledOnce()
      expect(verify.mock.calls[0][1]?.()).toBe(true)
      await vi.advanceTimersByTimeAsync(3_000)
      await pending
      expect(verify.mock.calls[0][1]?.()).toBe(false)
      expect(views).toEqual([])
      await expect(controller.confirmSession(id)).resolves.toBe(id)
      finishIdentity(null)
      await vi.advanceTimersByTimeAsync(0)
      expect(views).toEqual([{status:'account',accountId:id}])
      expect(verify).toHaveBeenCalledTimes(2)
      controller.dispose()
    } finally { vi.useRealTimers() }
  })

  it('does not start identity proof after a timed-out session read or authorize a suspended action', async () => {
    vi.useFakeTimers()
    try {
      const fake = fakeClient(session)
      let finishRead!: (value: Awaited<ReturnType<AuthClient['getSession']>>) => void
      fake.client.getSession = vi.fn<AuthClient['getSession']>()
        .mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
        .mockResolvedValue({data:{session},error:null})
      const verify = vi.fn(async () => id)
      const views: AuthView[] = []
      const controller = createAuthController(fake.client, v=>views.push(v), undefined, verify)
      const pending = expect(controller.confirmSession(id)).rejects.toMatchObject({name:'TimeoutError'})
      await vi.advanceTimersByTimeAsync(15_000)
      await pending
      finishRead({data:{session},error:null})
      await vi.advanceTimersByTimeAsync(0)
      expect(verify).not.toHaveBeenCalled()
      expect(views).toEqual([])
      let current = true
      let finishProof!: (value: string) => void
      verify.mockImplementationOnce(() => new Promise(resolve=>{finishProof=resolve}))
      const interrupted = expect(controller.confirmSession(id,()=>current)).rejects.toBeDefined()
      await vi.advanceTimersByTimeAsync(0)
      current=false
      finishProof(id)
      await interrupted
      expect(views).toEqual([])
      await expect(controller.confirmSession(id)).resolves.toBe(id)
      controller.dispose()
    } finally { vi.useRealTimers() }
  })

  it('finishes a definitive revocation at the deadline without accepting a late deletion callback', async () => {
    vi.useFakeTimers()
    try {
      const fake=fakeClient(session)
      const views: AuthView[]=[]
      let finish!: ()=>void
      const probe=vi.fn((_id:string,_current:()=>boolean)=>new Promise<void>(resolve=>{finish=resolve}))
      const invalid=vi.fn()
      const controller=createAuthController(fake.client,v=>views.push(v),undefined,async()=>id,undefined,invalid,{beforeInvalidation:probe})
      await controller.initialize()
      vi.mocked(fake.client.getSession).mockResolvedValueOnce({data:{session:null},error:{message:'revoked',code:'refresh_token_not_found'}})
      const pending=controller.recheckSession(id)
      await vi.advanceTimersByTimeAsync(0)
      expect(probe).toHaveBeenCalledOnce()
      expect(invalid).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(await pending).toBe(false)
      expect(probe.mock.calls[0][1]()).toBe(false)
      expect(controller.status()).toBe('guest')
      await controller.confirmSession(id)
      finish()
      await vi.advanceTimersByTimeAsync(0)
      expect(views.at(-1)).toEqual({status:'account',accountId:id})
      controller.dispose()
    } finally {vi.useRealTimers()}
  })

  it('ignores a late abandoned logout after successful retry and a new confirmed session', async () => {
    vi.useFakeTimers()
    try {
      const fake=fakeClient(session)
      let finish!: (value:{error:null})=>void
      const values=new Map<string,string>()
      const guard=createSignOutGuard({getItem:key=>values.get(key)??null,setItem:(key,value)=>{values.set(key,value)},removeItem:key=>{values.delete(key)}})
      fake.client.signOut=vi.fn<AuthClient['signOut']>()
        .mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
        .mockResolvedValue({error:null})
      const oldSuccess=vi.fn(), retrySuccess=vi.fn()
      const views:AuthView[]=[]
      const controller=createAuthController(fake.client,v=>views.push(v),guard,async candidate=>candidate.user.id)
      await controller.initialize()
      const first=expect(controller.signOut('local',oldSuccess)).rejects.toThrow('Sign-out timed out')
      await vi.advanceTimersByTimeAsync(12_000)
      await first
      expect(guard.isPending()).toBe(true)
      await controller.signOut('local',retrySuccess)
      expect(retrySuccess).toHaveBeenCalledOnce()
      vi.mocked(fake.client.getSession).mockResolvedValue({data:{session:{...session,user:{id:secondId},access_token:'next'}},error:null})
      await controller.confirmSession(secondId)
      finish({error:null})
      await vi.advanceTimersByTimeAsync(0)
      expect(oldSuccess).not.toHaveBeenCalled()
      expect(guard.isPending()).toBe(false)
      expect(views.at(-1)).toEqual({status:'account',accountId:secondId})
      controller.dispose()
    } finally {vi.useRealTimers()}
  })
})


describe('AR-8.1 one-shot startup proof', () => {
  const verified = {id,email:'server@example.test'}
  it('passes the server response once and rejects silent same-UUID token replacement, even if the old token returns', async () => {
    const fresh={...session,expires_at:Date.now()/1000+60}
    const fake=fakeClient(fresh)
    const verify=vi.fn(async()=>verified)
    const controller=createAuthController(fake.client,()=>{},undefined,verify,undefined,undefined,
      {initialView:{status:'offline-account',accountId:id}})
    await controller.initialize()
    const proof=controller.takePreparationIdentity(id)
    expect(proof?.user).toEqual(verified)
    expect(controller.takePreparationIdentity(id)).toBeUndefined()
    expect(await proof?.matchesSession()).toBe(true)
    expect(verify).toHaveBeenCalledOnce()
    vi.mocked(fake.client.getSession).mockResolvedValue({data:{session:{...fresh,access_token:'replacement'}},error:null})
    expect(await proof?.matchesSession()).toBe(false)
    expect(proof?.current()).toBe(false)
    vi.mocked(fake.client.getSession).mockResolvedValue({data:{session:fresh},error:null})
    expect(await proof?.matchesSession()).toBe(false)
    controller.dispose()
  })

  it.each(['expiry','refresh','hidden','logout','dispose'] as const)('invalidates an issued startup proof on %s',async event=>{
    vi.useFakeTimers()
    try {
      const fresh={...session,expires_at:Date.now()/1000+60}
      const fake=fakeClient(fresh)
      const controller=createAuthController(fake.client,()=>{},undefined,async()=>verified,undefined,undefined,
        {initialView:{status:'offline-account',accountId:id}})
      await controller.initialize()
      const proof=controller.takePreparationIdentity(id)
      expect(proof?.current()).toBe(true)
      if(event==='expiry')await vi.advanceTimersByTimeAsync(15_000)
      if(event==='refresh')fake.notify('TOKEN_REFRESHED',{...fresh,access_token:'new-token'})
      if(event==='hidden')controller.setAutomatic(false)
      if(event==='logout')await controller.signOut()
      if(event==='dispose')controller.dispose()
      expect(proof?.current()).toBe(false)
      expect(await proof?.matchesSession()).toBe(false)
      controller.dispose()
    }finally{vi.useRealTimers()}
  })

  it('does not hand off cached view, unverified user, or expired token',async()=>{
    const fresh={...session,expires_at:Date.now()/1000+60}
    for(const result of [null,{id:secondId,email:'other@example.test'},id]){
      const fake=fakeClient(fresh)
      const controller=createAuthController(fake.client,()=>{},undefined,async()=>result,undefined,undefined,
        {initialView:{status:'offline-account',accountId:id}})
      await controller.initialize()
      expect(controller.takePreparationIdentity(id)).toBeUndefined()
      controller.dispose()
    }
  })
})

it('AR-8.3 archive scope cannot revive after A to B to A or token refresh', async () => {
  const fake=fakeClient(session)
  const controller=createAuthController(fake.client,()=>{})
  await controller.initialize()
  const current=controller.captureSessionScope(id)
  expect(current()).toBe(true)
  fake.notify('SIGNED_IN',{user:{id:secondId},access_token:'other'})
  fake.notify('SIGNED_IN',session)
  expect(current()).toBe(false)
  const next=controller.captureSessionScope(id)
  expect(next()).toBe(true)
  fake.notify('TOKEN_REFRESHED',{...session,access_token:'new'})
  expect(next()).toBe(false)
  controller.dispose()
})


describe('AR-9.2 shared preparation identity',()=>{
  const verified={id,email:'server@example.test'}
  it('promotes only an explicit verified candidate and consumes it once across the exact INITIAL_SESSION echo',async()=>{
    const fresh={...session,expires_at:Date.now()/1000+60}
    const fake=fakeClient(fresh)
    const verify=vi.fn(async()=>verified)
    const controller=createAuthController(fake.client,()=>{},undefined,verify,undefined,undefined,{automatic:false,initialView:{status:'guest'}})
    await controller.confirmSession(id,()=>true,()=>true)
    controller.setAutomatic(true)
    const proof=controller.takePreparationIdentity(id)
    expect(proof?.user).toEqual(verified)
    fake.notify('INITIAL_SESSION',fresh)
    expect(await proof?.matchesSession()).toBe(true)
    expect(verify).toHaveBeenCalledOnce()
    expect(controller.takePreparationIdentity(id)).toBeUndefined()
    controller.dispose()
  })
  it.each(['scope','expiry','refresh','different-initial','logout','suspend'] as const)('rejects explicit preparation on %s',async event=>{
    vi.useFakeTimers()
    try {
      const fresh={...session,expires_at:Date.now()/1000+60}
      const fake=fakeClient(fresh)
      let scope=true
      const controller=createAuthController(fake.client,()=>{},undefined,async()=>verified,undefined,undefined,{automatic:false,initialView:{status:'guest'}})
      await controller.confirmSession(id,()=>true,()=>scope)
      if(event==='scope')scope=false
      if(event==='expiry')await vi.advanceTimersByTimeAsync(15_000)
      controller.setAutomatic(true)
      if(event==='refresh')fake.notify('TOKEN_REFRESHED',{...fresh,access_token:'changed'})
      if(event==='different-initial')fake.notify('INITIAL_SESSION',{...fresh,access_token:'changed'})
      if(event==='logout')await controller.signOut()
      if(event==='suspend')controller.setAutomatic(false)
      expect(controller.takePreparationIdentity(id)).toBeUndefined()
      controller.dispose()
    }finally{vi.useRealTimers()}
  })
  it('fresh recheck supplies the same server user together with its scoped proof',async()=>{
    const fresh={...session,expires_at:Date.now()/1000+60}
    const fake=fakeClient(fresh)
    const verify=vi.fn(async()=>verified)
    const controller=createAuthController(fake.client,()=>{},undefined,verify,undefined,undefined)
    let scope=true
    const observed=vi.fn()
    expect(await controller.recheckSession(id,()=>scope,observed)).toBe(true)
    expect(observed).toHaveBeenCalledOnce()
    const [current,matches,user]=observed.mock.calls[0]
    expect(user).toEqual(verified)
    expect(await matches()).toBe(true)
    expect(verify).toHaveBeenCalledOnce()
    scope=false
    expect(current()).toBe(false)
    controller.dispose()
  })
})


it('AR-10.1 selects only a matching dormant saved copy and grants no server proof',async()=>{
  const fresh={...session,expires_at:Date.now()/1000+60}
  const fake=fakeClient(fresh)
  const verify=vi.fn(async()=>({id,email:'server@example.test'}))
  const views:AuthView[]=[]
  const controller=createAuthController(fake.client,v=>views.push(v),undefined,verify,undefined,undefined,
    {automatic:false,initialView:{status:'account',accountId:id}})
  expect(controller.activateSavedCopy(secondId)).toBe(false)
  expect(controller.activateSavedCopy(id)).toBe(true)
  expect(views.at(-1)).toEqual({status:'offline-account',accountId:id})
  expect(fake.client.getSession).not.toHaveBeenCalled()
  expect(verify).not.toHaveBeenCalled()
  expect(controller.takePreparationIdentity(id)).toBeUndefined()
  controller.setAutomatic(true)
  await controller.initialize()
  expect(views.at(-1)).toEqual({status:'account',accountId:id})
  expect(verify).toHaveBeenCalledOnce()
  expect(controller.takePreparationIdentity(id)?.user.id).toBe(id)
  expect(controller.activateSavedCopy(id)).toBe(false)
  controller.setAutomatic(false)
  expect(controller.activateSavedCopy(id)).toBe(true)
  expect(controller.takePreparationIdentity(id)).toBeUndefined()
  controller.dispose()
})


it('AR-10.1 cold dormant selection uses only the matching saved hint, never creates a proof',()=>{
  const fake=fakeClient(session)
  const verified=vi.fn(async()=>({id,email:'server@example.test'}))
  let candidate:string|null=id
  const views:AuthView[]=[]
  const controller=createAuthController(fake.client,v=>views.push(v),undefined,verified,undefined,undefined,
    {automatic:false,initialView:{status:'guest'},savedAccount:()=>candidate})
  expect(controller.canActivateSavedCopy(secondId)).toBe(false)
  expect(controller.canActivateSavedCopy(id)).toBe(true)
  expect(controller.activateSavedCopy(id)).toBe(true)
  expect(views.at(-1)).toEqual({status:'offline-account',accountId:id})
  expect(fake.client.getSession).not.toHaveBeenCalled()
  expect(verified).not.toHaveBeenCalled()
  expect(controller.takePreparationIdentity(id)).toBeUndefined()
  candidate=secondId
  expect(controller.canActivateSavedCopy(id)).toBe(false)
  controller.dispose()
})
