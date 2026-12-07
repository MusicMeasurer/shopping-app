import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { parseCloudConfig } from './cloud-config'
import { accountIdFromSessionCandidate } from './auth-scope'
import { markAuthTransport, nextAuthRequest, type AuthEndpoint } from './auth-flow-diagnostics'

// Preserve Supabase's existing default storage key for *.supabase.co projects.
// A saved value is only a local activation hint, never a verified identity.
const workspaceSessionKey = (url: string) => 'sb-' + new URL(url).hostname.split('.')[0] + '-auth-token'
function readSavedCandidate(url: string): string | null {
  try {
    const raw = localStorage.getItem(workspaceSessionKey(url))
    if (!raw) return null
    const saved = JSON.parse(raw)
    if (!saved || typeof saved.refresh_token !== 'string' || !saved.refresh_token.trim()) return null
    // An expired access token may still have a valid refresh token.
    // Deliberately omit expiry only for this local hint.
    return accountIdFromSessionCandidate({user:saved.user,access_token:saved.access_token})
  } catch { return null }
}

const authRequestTimeoutMs = 8000
const dataRequestTimeoutMs = 12000

// Only fixed, privacy-safe labels. Never retain the URL or any request content.
function diagnosticEndpoint(url: URL): AuthEndpoint | undefined {
  switch (url.pathname) {
    case '/auth/v1/token': return url.searchParams.get('grant_type') === 'password' ? 'password' : 'token'
    case '/auth/v1/user': return 'user'
    case '/auth/v1/logout': return 'logout'
    case '/auth/v1/verify': return 'verify'
    case '/auth/v1/recover': return 'recover'
    case '/auth/v1/resend': return 'resend'
    case '/rest/v1/rpc/account_deletion_installation_status': return 'installation_status'
    default: return undefined
  }
}

/** Bound Auth and Data API requests so their UI actions can be retried. */
export function fetchWithCloudTimeout(authOrigin: string, fetcher: typeof fetch): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== authOrigin) return fetcher(input, init)
    const timeoutMs = url.pathname.startsWith('/auth/v1/') ? authRequestTimeoutMs
      : url.pathname.startsWith('/rest/v1/') ? dataRequestTimeoutMs : null
    if (timeoutMs === null) return fetcher(input, init)
    const inheritedSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = inheritedSignal ? AbortSignal.any([inheritedSignal, timeout]) : timeout
    const endpoint = diagnosticEndpoint(url)
    if (!endpoint) return fetcher(input, { ...init, signal }).then(response => {
      signal.throwIfAborted()
      return response
    })
    const request = nextAuthRequest()
    const started = performance.now()
    const fields = () => ({ request, endpoint, elapsedMs: Math.max(0, Math.round(performance.now() - started)) })
    markAuthTransport('fetch_start', fields())
    // Fetch resolves at headers, not at body consumption. Keep the existing
    // SDK/body path intact; the higher-level Auth stages record its outcome.
    // Do not clone, read or buffer the sensitive response.
    const failure = (cause: unknown): never => {
      markAuthTransport(signal.aborted
        ? (timeout.aborted && signal.reason === timeout.reason ? 'fetch_timeout' : 'fetch_aborted')
        : 'fetch_failed', fields())
      throw cause
    }
    try {
      return fetcher(input, { ...init, signal }).then(response => {
        // A transport that resolves after abort (including a late WebKit
        // callback) must not deliver successful headers to the SDK.
        if (signal.aborted) return failure(signal.reason)
        markAuthTransport('fetch_headers', { ...fields(), status: response.status })
        return response
      }, failure)
    } catch (cause) {
      return Promise.reject(cause).catch(failure)
    }
  }
}

/**
 * Browser-only public client. Never pass a service-role or secret API key here.
 * No cloud client is created when the build has no cloud configuration.
 */
export function createCloudClient(
  url: string | undefined = import.meta.env.VITE_SUPABASE_URL,
  key: string | undefined = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
  mode: 'workspace' | 'email-code' | 'installation' = 'workspace',
  managed?: { permits: () => boolean },
): SupabaseClient | null {
  const config = parseCloudConfig(url, key)
  if (!config) return null
  const bounded = fetchWithCloudTimeout(new URL(config.url).origin, globalThis.fetch.bind(globalThis))
  return createClient(config.url, config.publishableKey, {
    global: { fetch: managed ? (input, init) => managed.permits() ? bounded(input, init)
      : Promise.reject(new TypeError('Cloud workspace suspended')) : bounded },
    auth: {
      persistSession: mode === 'workspace',
      autoRefreshToken: mode === 'workspace' && !managed,
      detectSessionInUrl: mode === 'workspace',
      storageKey: mode === 'workspace' ? workspaceSessionKey(config.url) : 'shopping-auth-' + mode + '-' + crypto.randomUUID(),
    },
  })
}

/** Email confirmation and password recovery use a throwaway, in-memory session. */
export function createAccountEmailClient() {
  return createCloudClient(undefined, undefined, 'email-code')
}

/** A single persisted workspace client, constructed only on first permitted
 * cloud use. Supabase itself registers an INITIAL_SESSION subscriber during
 * construction, so skipAutoInitialize alone is not a cold-local guarantee.
 * The proxy exposes the SDK methods bound to that one instance. */
type WorkspaceLifecycle = { active(value: boolean): void; explicit(): () => void; savedAccount(): string | null }
const workspaceLifecycles = new WeakMap<SupabaseClient, WorkspaceLifecycle>()
const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible'

export function createDeferredWorkspaceClient(
  url: string | undefined = import.meta.env.VITE_SUPABASE_URL,
  key: string | undefined = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
): SupabaseClient | null {
  const config = parseCloudConfig(url, key)
  if (!config) return null
  let sdk: SupabaseClient | undefined
  let ready: Promise<unknown> | undefined
  let active = false, explicit = 0, revision = 0
  const permits = () => visible() && (active || explicit > 0)
  function applyRefresh() {
    const current = ++revision, instance = sdk
    if (!instance) return
    if (!active || !visible()) {
      // Remove the SDK visibility handler as well as its timer. Do not sign
      // out, discard the persisted session, or recreate the Auth client.
      void instance.auth.stopAutoRefresh().catch(() => {})
      instance.realtime.disconnect()
    }
    void ready?.then(async () => {
      if (current !== revision) return
      if (active && visible()) await instance.auth.startAutoRefresh()
      else await instance.auth.stopAutoRefresh()
      // startAutoRefresh itself is asynchronous; an intervening suspension
      // must not leave the ticker armed.
      if (current !== revision && (!active || !visible())) await instance.auth.stopAutoRefresh()
    }).catch(() => {})
  }
  const proxy = new Proxy({} as SupabaseClient, {
    get(_target, property) {
      if (!sdk) {
        if (!permits()) throw new Error('Cloud workspace is not activated')
        sdk = createCloudClient(config.url, config.publishableKey, 'workspace', {
          permits: () => permits() && (typeof navigator === 'undefined' || navigator.onLine !== false)
        })!
        ready = sdk.auth.initialize()
        applyRefresh()
      }
      const value = Reflect.get(sdk, property, sdk)
      return typeof value === 'function' ? value.bind(sdk) : value
    },
  })
  workspaceLifecycles.set(proxy, {
    savedAccount: () => readSavedCandidate(config.url),
    active(value) {
      if (active === value) return
      active = value
      applyRefresh()
    },
    explicit() {
      explicit++
      let released = false
      return () => { if (!released) { released = true; explicit-- } }
    },
  })
  return proxy
}
export function setWorkspaceCloudActive(client: SupabaseClient | null, active: boolean) {
  if (client) workspaceLifecycles.get(client)?.active(active)
}
export function beginWorkspaceCloudAction(client: SupabaseClient | null): () => void {
  return client ? workspaceLifecycles.get(client)?.explicit() ?? (() => {}) : () => {}
}

/** No SDK initialization, network, token refresh or authorization. */
export function readSavedWorkspaceAccount(client: SupabaseClient | null): string | null {
  return client ? workspaceLifecycles.get(client)?.savedAccount() ?? null : null
}
