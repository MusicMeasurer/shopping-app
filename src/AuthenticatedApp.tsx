import { admitScPush, flushScOrdinary } from './data/sc-ordinary-sync'
import { ScUpdateRequired } from './data/sc-ordinary-contract'
import { createLateOperationActions, reconsiderLateItemDelete } from './data/late-operation-review'
import { enqueueCandidateCompletion, primeListIntentOrigin } from './data/list-intent-enqueue'
import { cloudListSymbolsEnabled, initialListSymbol } from './domain/list-symbols'
import { createListIntentIntegration, listIntentCandidateEnabled, listIntentRecheckEnabled } from './data/list-intent-integration'
import { beginSync, markSync, traceSync } from './data/sync-diagnostics'
import { pullAccountFeed as pullLegacyAccountFeed } from './data/account-feed'
import { pullSemanticAccountFeed, workspaceSemanticFeedEnabled } from './data/sync-event-runtime'
import { flushAccountBatch } from './data/account-batch'
import { syncAccountDrafts, reviewAccountDraftCreation, reconsiderAccountDraftCreation } from './data/sync-account-drafts'
import { fetchRemoteItems } from './data/remote-snapshot'
import { PurchaseHistory } from './PurchaseHistory'
import type { ListActionMessage } from './ListActionNotice'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { isAuthApiError, isAuthRetryableFetchError, type SupabaseClient } from '@supabase/supabase-js'
import { WorkspaceDialog } from './WorkspaceDialog'
import { AccountDeletionDialog } from './AccountDeletionDialog'
import { useAccountDeletion } from './hooks/useAccountDeletion'
import { deletionCheckDelay } from './data/account-deletion'
import { AccountEmailDialog, type AccountEmailMode } from './AccountEmailDialog'
import { beginWorkspaceCloudAction, createAccountEmailClient, setWorkspaceCloudActive, readSavedWorkspaceAccount } from './data/cloud-client'
import { LocalProfileLimitError, profileName, type LocalProfile } from './data/local-profiles'
import { App } from './App'
import { syncGuestImports, syncScGuestImports } from './data/guest-import'
import { SiriSetup } from './SiriSetup'
import { lists, type Item, type ListId } from './domain/shopping'
import { fetchOwnedCloudLists, type OwnedCloudList } from './data/owned-cloud-lists'
import { fetchCloudListMetadata, type CloudListMetadata } from './data/e4-cloud-list-metadata'
import { watchCloudListChanges } from './data/cloud-list-watch'
import { metadataIntentOutcome, retainLateCloudListChange, sendCloudListChange, type CloudListChange } from './data/e4-cloud-list-operations'
import { createCloudList } from './data/e4-cloud-list-create'
import { fetchCloudArchive, type CloudArchiveCompletion } from './data/cloud-archive'
import { inspectCloudCompletion } from './data/cloud-completion-preflight'
import { createCloudCompletionCoordinator } from './data/cloud-completion-coordinator'
import type { CompletionMode } from './data/cloud-completion-rpc'
import { bindVerifiedOwnedList } from './data/verified-list-binding'
import { createAccountSync, serializeAccountItemFlush } from './data/account-sync'
import { ListIntentPreparationBlocked, type CloudCompletionRequest, type Storage } from './data/storage'
import { ProfileTransferPreference, type ProfileSyncState } from './ProfileMenu'
import type { ListOperationStatus } from './App'
import type { SyncWorkKind } from './data/list-sync-ledger'
import { createAuthController, type PreparationIdentity, type SessionProof } from './data/auth-controller'
import { coversReadinessPull, createSyncPullRequests, createSyncRecovery, isRetryableSyncFailure, shouldRecoverSync, syncReasons, type PreparedPull, type SyncPullOutcome } from './data/sync-recovery'
import { markAuthStage, exportAuthStages } from './data/auth-flow-diagnostics'
import { createSignOutGuard } from './data/signout-guard'
import { createOperationAdmission, invalidSession, readCloudSession, verifiedAccountId, verifySessionUser, withSessionBudget, SessionTimeout, SessionInterrupted, sessionTimeoutMs } from './data/verified-account'
import type { AuthView } from './data/auth-view'
import { accountIdFromSessionCandidate, type SessionCandidate } from './data/auth-scope'

const pullAccountFeed = workspaceSemanticFeedEnabled ? pullSemanticAccountFeed : pullLegacyAccountFeed

type Controller = ReturnType<typeof createAuthController>

const accountDeletionEnabled = import.meta.env.VITE_ACCOUNT_DELETION === 'true'
const accountEmailEnabled = import.meta.env.VITE_ACCOUNT_EMAIL_CODES === 'true'
const showLabControls = import.meta.env.VITE_LAB_CONTROLS === 'true'

export function AuthenticatedApp({ storage, client, initialWorkspace }: { storage: Storage; client: SupabaseClient | null;
  initialWorkspace?: Awaited<ReturnType<Storage['restoreWorkspaceSelection']>> }) {
  const initialAccount = client && initialWorkspace?.mode === 'cloud' ? initialWorkspace.accountId : null
  const [view, setView] = useState<AuthView>(() => initialAccount ? { status:'offline-account', accountId:initialAccount } : { status:'guest' })
  const [localBrowsing, setLocalBrowsing] = useState(!initialAccount)
  const localBrowsingRef = useRef(!initialAccount)
  const expectedAccount = useRef(initialAccount)
  // UI-only deadline. It cannot grant an Auth proof or authorize a worker.
  type InitialRead = { account: string; until: number }
  const [initialRead, setInitialRead] = useState<InitialRead | null>(() =>
    initialAccount && navigator.onLine ? {account:initialAccount,until:performance.now()+3000} : null)
  const [syncOnline, setSyncOnline] = useState(() => navigator.onLine)
  useEffect(() => {
    if (!initialRead) return
    const release = () => setInitialRead(current => current === initialRead ? null : current)
    if (!navigator.onLine) { release(); return }
    const timer = setTimeout(release, Math.max(0, initialRead.until-performance.now()))
    window.addEventListener('offline', release)
    return () => { clearTimeout(timer); window.removeEventListener('offline', release) }
  }, [initialRead])
  const verifiedSessionAccount = useRef<string | null>(null)
  const explicitActions = useRef(0)
  const scopeGeneration = useRef(0)
  const archiveActionGeneration = useRef(0)
  const [linkedLoginRequired, setLinkedLoginRequired] = useState<string | null>(null)
  const [foreground, setForeground] = useState(() => document.visibilityState === 'visible')
  const permitsCloud = useCallback(() => document.visibilityState === 'visible' &&
    (!localBrowsingRef.current || explicitActions.current > 0), [])
  function beginCloudAction() {
    explicitActions.current++
    const release = beginWorkspaceCloudAction(client)
    return () => { explicitActions.current--; release() }
  }
  const deletion = useAccountDeletion(accountDeletionEnabled ? client : null, storage, permitsCloud)
  const { check: checkDeletedAccount, checkStatus: checkDeletionStatus, markConfirmed: markDeletionConfirmed,
    watch: watchDeletion, api: deletionApi } = deletion
  type DeletionActivation = { account: string; task: Promise<boolean>; current: () => boolean; settled: boolean }
  const deletionActivation = useRef<DeletionActivation | undefined>(undefined)
  const checkActivation = useCallback((account: string, current: () => boolean = () => true) => {
    const previous = deletionActivation.current
    if (previous?.account === account && (previous.settled || previous.current())) return previous.task
    // Installation status belongs to the selected UUID and activation,
    // not to a particular Auth token. An SDK refresh may supersede an Auth
    // generation without invalidating this same bounded installation probe.
    // The caller still enforces its own Auth deadline before reading/sending.
    const selected = !localBrowsingRef.current && expectedAccount.current === account
    const generation = scopeGeneration.current, action = archiveActionGeneration.current
    const until = performance.now() + sessionTimeoutMs
    const probeCurrent = selected ? () => !localBrowsingRef.current && expectedAccount.current === account &&
      scopeGeneration.current === generation && archiveActionGeneration.current === action &&
      permitsCloud() && navigator.onLine && performance.now() < until : current
    const task = checkDeletionStatus(account, probeCurrent).then(status => {
      // A late confirmed deletion can still clean its own UUID in the hook;
      // an expired or superseded probe cannot cover a fresh activation.
      const probe = deletionActivation.current
      if (probe?.task === task) {
        if (probeCurrent()) probe.settled = true
        else deletionActivation.current = undefined
      }
      return status === 'deleted'
    })
    deletionActivation.current = { account, task, current: probeCurrent, settled: false }
    return task
  }, [checkDeletionStatus, permitsCloud])
  const [deleteDialogAccount, setDeleteDialogAccount] = useState<string | null>(null)
  const [deletionNotice, setDeletionNotice] = useState(false)
  const [controller, setController] = useState<Controller | null>(null)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [accountDialogOpen, setAccountDialogOpen] = useState(false)
  const [sessionInvalid, setSessionInvalid] = useState(false)
  const [verifiedEmail, setVerifiedEmail] = useState('')
  const localReturnProfile = useRef<string | undefined>(undefined)
  const offerTransfer = useRef(false)
  type LinkedTransfer = {account:string; sourceId:string; targetId:string; action:number; until:number; offered:boolean}
  const linkedTransfer = useRef<LinkedTransfer | undefined>(undefined)
  function cancelUnshownLinked(candidate: LinkedTransfer | undefined) {
    if (candidate && !candidate.offered && linkedTransfer.current === candidate)
      linkedTransfer.current = undefined
  }
  function selectLocalBrowsing(value: boolean) {
    localBrowsingRef.current = value
    if (value) {
      scopeGeneration.current++
      activeAccount.current = null
      expectedAccount.current = null
      deletionActivation.current = undefined
      linkedTransfer.current = undefined
      setInitialRead(null)
      setReadyAccount(null)
      setReadyOfflineAccount(null)
      controller?.setAutomatic(false)
    }
    setWorkspaceCloudActive(client, !value && navigator.onLine && document.visibilityState === 'visible')
    setLocalBrowsing(value)
  }
  // Manage SDK visibility ourselves. In particular, foreground/online must
  // not initialize a dormant local session.
  useEffect(() => {
    const update = () => {
      const shown = document.visibilityState === 'visible'
      if (!shown) { scopeGeneration.current++; archiveActionGeneration.current++; activeAccount.current = null; controller?.setAutomatic(false) }
      setWorkspaceCloudActive(client, !localBrowsingRef.current && shown && navigator.onLine)
      setForeground(shown)
    }
    document.addEventListener('visibilitychange', update)
    update()
    return () => document.removeEventListener('visibilitychange', update)
  }, [client, controller])
  useEffect(() => {
    const awake = !localBrowsing && foreground
    if (awake && !navigator.onLine) return
    setWorkspaceCloudActive(client, awake)
    controller?.setAutomatic(awake)
    if (awake && controller && controller.status() !== 'account') void controller.initialize()
  }, [client, controller, localBrowsing, foreground, syncOnline])
  useEffect(() => () => setWorkspaceCloudActive(client, false), [client])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [signOutError, setSignOutError] = useState('')
  const [removingLocalCopy, setRemovingLocalCopy] = useState(false)
  const [localCopyRemovalError, setLocalCopyRemovalError] = useState('')
  const deletedSignOutAccount = useRef<string | null>(null)
  const [accountEmailMode, setAccountEmailMode] = useState<AccountEmailMode | null>(null)
  const [accountEmailNotice, setAccountEmailNotice] = useState('')
  const [cloudLists, setCloudLists] = useState<OwnedCloudList[]>([])
  const [cloudMetadata, setCloudMetadata] = useState<CloudListMetadata[] | null>(null)
  const [cloudMetadataError, setCloudMetadataError] = useState('')
  const [cloudMutationBusy, setCloudMutationBusy] = useState(false)
  const [loadedArchive, setLoadedArchive] = useState<{ accountId: string; snapshots: CloudArchiveCompletion[] } | null>(null)
  const [cloudArchiveError, setCloudArchiveError] = useState('')
  const [cloudArchiveBusy, setCloudArchiveBusy] = useState(false)
  const archiveWorkers = useRef(new Map<string, { generation: number; task: Promise<void> }>())
  const archiveRefreshRequested = useRef(new Map<string, number>())
  const [completionNotice, setCompletionNotice] = useState<(ListActionMessage & { accountId: string })>()
  const [completionError, setCompletionError] = useState('')
  const [completionPreflight, setCompletionPreflight] = useState('')
  const [completionBusy, setCompletionBusy] = useState(false)
  const [cloudBindings, setCloudBindings] = useState<Record<string, string>>({})
  const [cloudLoading, setCloudLoading] = useState(false)
  const [selectedLocal, setSelectedLocal] = useState<ListId>('groceries')
  const [selectedRemote, setSelectedRemote] = useState('')
  const [cloudPreview, setCloudPreview] = useState<string | null>(null)
  const [deletionReview, setDeletionReview] = useState<{ accountId: string; localListId: ListId; remoteListId: string; items: { id: string; name: string }[] } | null>(null)
  const [workspaceRevision, setWorkspaceRevision] = useState(0)
  const [cloudMappingRevision, setCloudMappingRevision] = useState(0)
  const requestCloudRefresh = useRef<((invalidate?: boolean) => Promise<SyncPullOutcome> | undefined) | undefined>(undefined)
  const pullRunningFor = useRef<string | null>(null)
  const deferredCloudRefresh = useRef<string | null>(null)
  const requestRecovery = useRef<((force: boolean, workspaceReady?: boolean, reasons?: number) => void) | undefined>(undefined)
  const recoveryReadyAccount = useRef<string | null>(null)
  const preparedRecoveryProof = useRef<{ account: string; generation: number; proof: SessionProof; feed?: PreparedPull } | undefined>(undefined)
  const queuedCompletionProof = useRef<{ account: string; generation: number; proof: SessionProof } | undefined>(undefined)
  const feedInvalidation = useRef(0)
  const scheduleRecoveryRetry = useRef<(() => void) | undefined>(undefined)
  const [recoveryState, setRecoveryState] = useState<{ account: string | null; status: 'checking' | 'unavailable' | 'syncing' | 'done' | 'error' }>()
  const lastCloudCheck = useRef<{ accountId: string; at: number } | undefined>(undefined)
  const [cloudRefreshStatus, setCloudRefreshStatus] = useState('')
  const [syncError, setSyncError] = useState('')
  const cardRetries = useRef(new Set<string>())
  const [listOperations, setListOperations] = useState<ListOperationStatus[]>([])
  const [pushState, setPushState] = useState<{ account: string; status: 'syncing' | 'done' | 'error' }>()
  const [pullState, setPullState] = useState<{ account: string; status: 'syncing' | 'done' | 'error' }>()
  const pendingRecoveryWork = useRef<{ account: string; runnable: boolean } | undefined>(undefined)
  const [pendingSync, setPendingSync] = useState<{ account: string; pending: boolean }>()
  const [syncQueueRevision, setSyncQueueRevision] = useState(0)
  const [dismissedSyncError, setDismissedSyncError] = useState(false)
  const recheckWork = useRef<{accountId:string; pending:boolean; observations:Map<string,string>} | undefined>(undefined)
  const completionWorkers = useRef(new Map<string, Promise<'retry' | void>>())
  const completionRequested = useRef(new Set<string>())
  const viewAccount = view.status === 'account' || view.status === 'offline-account' ? view.accountId : null
  const accountWasDeleted = !!viewAccount && deletion.deleted.has(viewAccount)
  const signedInAccount = view.status === 'account' && !accountWasDeleted && !deletion.booting ? view.accountId : null
  const sessionAccount = signedInAccount ?? (view.status === 'offline-account' && !accountWasDeleted ? view.accountId : null)
  const currentAccount = localBrowsing ? null : signedInAccount
  const offlineAccount = !localBrowsing && view.status === 'offline-account' && !accountWasDeleted && !deletion.booting ? view.accountId : null
  const workspaceAccount = currentAccount ?? offlineAccount
  const cloudArchives = loadedArchive?.accountId === workspaceAccount ? loadedArchive.snapshots : null
  useEffect(() => {
    if (currentAccount && foreground) return watchDeletion(currentAccount, () => requestRecovery.current?.(true))
  }, [currentAccount, foreground, watchDeletion])
  useEffect(() => {
    if (localBrowsing || !accountWasDeleted || !controller || !viewAccount ||
        deletedSignOutAccount.current === viewAccount) return
    // Deletion is already confirmed. Do not await another getSession() before
    // hiding the revoked account: that call can stall on the Auth storage lock.
    deletedSignOutAccount.current = viewAccount
    setSignOutError('')
    void controller.signOut('local', () => {
      // Also runs when Supabase finishes AFTER the UI sign-out timeout.
      if (deletedSignOutAccount.current === viewAccount) {
        deletedSignOutAccount.current = null
        setSignOutError('')
      }
    }).catch(() => {
      // Keep the sign-out guard in place but provide a retry without reloading Safari.
      if (deletedSignOutAccount.current === viewAccount)
        setSignOutError('Не удалось завершить выход с устройства. Повторите попытку.')
    })
  }, [accountWasDeleted, controller, viewAccount, localBrowsing])
  useEffect(() => {
    const update = () => {
      markSync(navigator.onLine ? 'online' : 'offline', 'ok')
      if (navigator.onLine && !localBrowsingRef.current && document.visibilityState === 'visible') {
        setWorkspaceCloudActive(client, true)
        controller?.setAutomatic(true)
      }
      setSyncOnline(navigator.onLine)
    }
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [client, controller])
  useEffect(() => {
    if (!workspaceAccount) return
    const account = workspaceAccount
    let active = true
    void Promise.all([storage.hasAccountSyncWork(account), storage.readListSyncWork(account)]).then(([pending, work]) => {
      if (!active) return
      pendingRecoveryWork.current = { account, runnable: storage.scOrdinary&&pending||work.some(row => row.phase !== 'error' &&
        row.kind !== 'feed' && row.listIntent?.status !== 'review' && !row.legacyReview) }
      if(!storage.scOrdinary&&listIntentCandidateEnabled){
        const same=recheckWork.current?.accountId===account?recheckWork.current:undefined
        const review=work.filter(row=>row.lateOperation==='item'||row.listAction==='create'&&row.phase==='error'||
          listIntentRecheckEnabled&&row.listIntent?.status==='conflict')
        const ids=new Set(review.map(row=>row.id))
        const observations=same?.observations??new Map<string,string>()
        for(const id of observations.keys())if(!ids.has(id))observations.delete(id)
        recheckWork.current={accountId:account,pending:review.length>0,observations}
      }
      markSync('profile-pending', 'ok', { pending })
      setPendingSync({ account, pending })
    }).catch(() => {
      if (active) { markSync('profile-pending', 'error'); setPendingSync(undefined) }
    })
    return () => { active = false }
  }, [storage, workspaceAccount, workspaceRevision, pushState, pullState, listOperations, accountDialogOpen, syncQueueRevision])
  useEffect(() => { setSyncError(''); setRecoveryState(undefined) }, [workspaceAccount, localBrowsing])

  useEffect(() => {
    if (currentAccount) { setAccountDialogOpen(false); setPassword('') }
  }, [currentAccount])
  const [offlineLists, setOfflineLists] = useState<{
    accountId: string; bindings: Record<string, string>;
    lists: { id: string; name: string; kind: 'permanent' | 'oneoff'; symbol?: string }[]
  } | null>(null)
  const [readyCloudAccount, setReadyAccount] = useState<string | null>(null)
  const [readyOfflineAccount, setReadyOfflineAccount] = useState<string | null>(null)
  const readyAccount = offlineAccount ? readyOfflineAccount : readyCloudAccount
  const [profileError, setProfileError] = useState('')
  const [authDiagnosticsCopied, setAuthDiagnosticsCopied] = useState(false)
  function copyAuthDiagnostics() {
    void navigator.clipboard.writeText(exportAuthStages())
      .then(() => setAuthDiagnosticsCopied(true))
      .catch(() => setAuthDiagnosticsCopied(false))
  }
  const [profileAttempt, setProfileAttempt] = useState(0)
  const retryProfilePreparation = useRef<string | null>(null)
  const [transferError, setTransferError] = useState('')
  const [transferPrompt, setTransferPrompt] = useState<{ phase: 'consent' | 'collision'; name: string; existing: boolean; collisions: string[]; linked?: boolean } | null>(null)
  const [rememberDecline, setRememberDecline] = useState(false)
  type TransferAnswer = 'skip' | 'skip-saved' | 'separate' | 'merge' | 'yes'
  const declineTransferButton = useRef<HTMLButtonElement>(null)
  const transferAnswer = useRef<((answer: TransferAnswer) => void) | null>(null)
  function answerTransfer(answer: TransferAnswer) {
    transferAnswer.current?.(answer)
    transferAnswer.current = null
    setTransferPrompt(null)
  }
  // No uncommitted linked consent survives connectivity or context loss.
  // The persisted outbox, if already committed, is owned by normal recovery.
  useEffect(() => {
    const cancel = () => {
      if (!linkedTransfer.current) return
      linkedTransfer.current = undefined
      transferAnswer.current?.('skip')
      transferAnswer.current = null
      setTransferPrompt(current => current?.linked ? null : current)
    }
    const visibility = () => { if (document.visibilityState !== 'visible') cancel() }
    window.addEventListener('offline', cancel)
    document.addEventListener('visibilitychange',visibility)
    return () => { window.removeEventListener('offline',cancel); document.removeEventListener('visibilitychange',visibility) }
  }, [])
  // A durable selected binding is sufficient for LOCAL display only.
  // Keep this read independent of Auth status transitions for the same UUID.
  const [localBindingError,setLocalBindingError] = useState('')
  const localProjectionEpoch = useRef(0)
  useEffect(() => {
    setLocalBindingError('')
    if (!workspaceAccount || !client) { setReadyOfflineAccount(null); setOfflineLists(null); return }
    let cancelled = false
    const account = workspaceAccount
    const observedProjection = localProjectionEpoch.current
    const requireBinding = offlineAccount === account
    void Promise.all([storage.readLocalProfiles(), storage.readLocalListMappings(account), storage.isDeletedAccount(account)]).then(([registry,mappings,deleted]) => {
      if (cancelled || localBrowsingRef.current || expectedAccount.current !== account) return
      if (deleted || registry?.workspaceMode !== 'cloud' ||
          !registry.profiles.some(p => p.id === registry.activeProfileId && p.cloudAccountId === account)) {
        if (requireBinding) setLocalBindingError('Локальный профиль не подтверждён. Доступ заблокирован.')
        return
      }
      if (observedProjection === localProjectionEpoch.current) setOfflineLists({accountId:account,
        bindings:Object.fromEntries(mappings.map(row => [row.localListId,row.remoteListId])),
        lists:mappings.filter(row=>row.metadata).sort((a,b)=>a.metadata!.position-b.metadata!.position)
          .map(row=>({id:row.localListId,name:row.metadata!.name,kind:row.metadata!.kind,symbol:row.metadata!.symbol}))})
      setReadyOfflineAccount(account)
    }).catch(() => { if (!cancelled) setLocalBindingError('Не удалось прочитать локальный профиль аккаунта.') })
    return () => { cancelled = true }
  }, [client, workspaceAccount, storage, profileAttempt])
  const localWorkspaceReady = !!workspaceAccount && readyOfflineAccount === workspaceAccount && !sessionInvalid && !signOutError
  const displayPaused = !!workspaceAccount && (offlineAccount !== null || readyCloudAccount !== workspaceAccount)
  const activationLocked = !!workspaceAccount && (sessionInvalid || (initialRead?.account === workspaceAccount && syncOnline))
  // Server preparation stays on the original verified path.
  useEffect(() => {
    setTransferError('')
    if (!workspaceAccount || !client) { setReadyAccount(null); setProfileError(''); return }
    if (offlineAccount) { setReadyAccount(null); setProfileError(''); return }
    if (!currentAccount || !foreground || readyCloudAccount === currentAccount) return
    let cancelled = false
    setReadyAccount(null)
    setProfileError('')
    retryProfilePreparation.current = null
    markAuthStage('profile_open_start')
    const preparationGeneration = scopeGeneration.current
    const preparationIntent = archiveActionGeneration.current
    const linked = linkedTransfer.current
    const activation = initialRead
    const preparationCurrent = () => !cancelled && permitsCloud() && !localBrowsingRef.current &&
      expectedAccount.current === currentAccount && scopeGeneration.current === preparationGeneration &&
      archiveActionGeneration.current === preparationIntent
    const linkedCurrent = () => !!linked && linkedTransfer.current === linked &&
      linked.account === currentAccount && linked.action === preparationIntent &&
      (linked.offered || performance.now() < linked.until) && navigator.onLine && preparationCurrent()
    const inherited = controller?.takePreparationIdentity(currentAccount)
    const preparationActive = preparationCurrent
    preparedRecoveryProof.current = undefined
    let admission: PreparationIdentity | undefined = inherited
    // All entry paths use the same exact-token server proof. A local session
    // comparison is only a guard; a lost proof requires fresh server Auth.
    const ensureAdmission = async (fresh = false): Promise<PreparationIdentity> => {
      if (!preparationCurrent() || !controller) throw new SessionInterrupted()
      if (!fresh && admission?.current() && await admission.matchesSession() && preparationCurrent()) return admission
      const result: { proof?: PreparationIdentity } = {}
      const confirmed = await controller.recheckSession(currentAccount, preparationCurrent,
        (current, matchesSession, user) => { if (user) result.proof = {current, matchesSession, user} })
      const proof = result.proof
      if (!confirmed || !proof || proof.user.id !== currentAccount || !await proof.matchesSession() || !preparationCurrent())
        throw new Error('Account verification changed')
      admission = proof
      return proof
    }
    const verifyAccount = async () => { await ensureAdmission(true) }
    void (async () => {
      // Status has a different purpose from Auth, and is shared for the
      // selected UUID across the explicit and automatic phases.
      if (deletionApi && await checkActivation(currentAccount, preparationCurrent))
        throw new SessionInterrupted()
      if (!preparationActive()) return
      const firstAdmission = await ensureAdmission()
      markAuthStage('startup_reuse', {code: inherited === firstAdmission ? 'accepted' : 'fresh'})
      if (!await storage.readGuestCutoverOwner()) {
        await storage.migrateLegacyGuestToProfile()
        await storage.markGuestCutoverReady()
      }
      if (!preparationActive()) return
      await ensureAdmission()
      let registeredAt: number | undefined
      if (deletionApi) {
        try {
          const device = await storage.readInstallationIdentity()
          if (!preparationActive()) return
          await deletionApi.register(currentAccount, device)
          registeredAt = Date.now()
        } catch {
          if (!preparationActive()) return
          throw new Error('Could not register installation')
        }
        if (!preparationActive()) return
      }
      const registry = await storage.readLocalProfiles()
      if (!registry) throw new SessionInterrupted()
      const linkedSource = linkedCurrent() && registry.workspaceMode === 'cloud' &&
        registry.activeProfileId === linked!.targetId &&
        registry.profiles.some(p=>p.id===linked!.targetId&&p.cloudAccountId===currentAccount)
        ? registry.profiles.find(p=>p.id===linked!.sourceId&&!p.cloudAccountId) : undefined
      const source = linkedSource ?? registry.profiles.find(p => p.id === registry.activeProfileId && !p.cloudAccountId)
      const pending = await storage.readGuestImports(currentAccount)
      let collisionMode: 'separate' | 'merge' | undefined
      let scConsent=false
      if (source && (linkedSource ? linkedCurrent() : offerTransfer.current) && !source.skipTransferPrompt && !pending.some(batch => !batch.archiveOnly)) {
        const prompt = { name: profileName(source, registry!.profiles.indexOf(source)),
          existing: registry!.profiles.some(p => p.cloudAccountId === currentAccount), collisions: [] as string[] }
        const ask = (phase: 'consent' | 'collision', collisions: string[] = []) => new Promise<TransferAnswer>(resolve => {
          if (cancelled || (linkedSource && !linkedCurrent())) { resolve('skip'); return }
          if (linkedSource && linked) linked.offered = true
          transferAnswer.current = resolve
          setRememberDecline(false)
          setTransferPrompt({ ...prompt, phase, collisions, linked:!!linkedSource })
        })
        const answer = await ask('consent')
        if (!preparationActive()) return
        const validAnswer = !linkedSource || linkedCurrent()
        if (validAnswer && answer === 'skip-saved') await storage.setProfileTransferPromptSkipped(source.id, true)
        if(validAnswer&&answer==='yes'&&storage.scOrdinary)scConsent=true
        else if (validAnswer && answer === 'yes') {
          await ensureAdmission()
          const [local, remote] = await Promise.all([storage.readProfileLists(source.id), fetchCloudListMetadata(client, currentAccount)])
          if (!preparationActive()) return
          const collisions = local.filter(list => remote.some(row => row.name.trim().toLowerCase() === list.name.trim().toLowerCase())).map(list => list.name)
          const choice = collisions.length ? await ask('collision', collisions) : 'separate'
          if (!preparationActive()) return
          if ((!linkedSource || linkedCurrent()) && (choice === 'separate' || choice === 'merge')) collisionMode = choice
        }
      }
      if (!preparationActive()) return
      // User consent or an asynchronous registration may outlive the first
      // proof. Renew only the invalidated proof, not the completed steps.
      const bindingProof = await ensureAdmission()
      if (!preparationActive()) return
      const consent = source && (!linkedSource || linkedCurrent()) && (scConsent || collisionMode)
      const linkedConsent = !!linkedSource && !!consent
      await storage.ensureVerifiedAccountProfile(currentAccount, { login: bindingProof.user.email,
        activationSelection: {profileId: registry.activeProfileId, mode: registry.workspaceMode,
          ...(linkedConsent ? {linkedSourceProfileId:linkedSource!.id} : {}),
          isCurrent: () => preparationCurrent() && bindingProof.current() && (!linkedConsent || linkedCurrent())},
        ...(consent && source ? (scConsent ? {sourceProfileId:source.id,scConsent:true as const} : {sourceProfileId:source.id,collisionMode}) : {}) })
      if (linkedTransfer.current === linked) linkedTransfer.current = undefined
      if (!preparationActive()) return
      setVerifiedEmail(bindingProof.user.email ?? '')
      if (registeredAt !== undefined) await markDeletionConfirmed(currentAccount, () => !cancelled && permitsCloud(), registeredAt)
      if (!preparationActive()) return
      try {
        markAuthStage('merge_sync_start')
        if(storage.scOrdinary){
          if((await storage.readGuestImports(currentAccount)).length){
            const transferCurrent = controller?.captureSessionScope(currentAccount)
            const active = () => preparationActive() && !!transferCurrent?.()
            await syncScGuestImports(storage,client,currentAccount,active,async fresh => {
              const transferProof = await ensureAdmission(fresh)
              return active() && transferProof.user.id === currentAccount
            })
          }
        }else await syncGuestImports(storage, client, currentAccount,
          async () => preparationActive() && await verifiedAccountId(client, preparationActive) === currentAccount, 'profile')
        markAuthStage('merge_sync_complete')
      } catch (error) {
        markAuthStage('merge_sync_failed', error)
        if (!cancelled) setTransferError((error as { code?: string })?.code === '23505'
          ? 'Перенос остановлен: в аккаунте уже есть список с таким названием. Локальные данные сохранены.'
          : 'Перенос локального профиля не завершён. Данные сохранены. Повторите вход после восстановления связи.')
      }
      if (!preparationActive()) return
      const restore = await storage.needsAccountCacheRestore(currentAccount)
      if (storage.scOrdinary || workspaceSemanticFeedEnabled) {
        try {
          const selected = localStorage.getItem('shopping-workspace:' + currentAccount + ':list')
          if (selected) await storage.recordAccountSyncContext(currentAccount, selected)
        } catch { /* optional context capture; existing data synchronization remains authoritative */ }
      }
      // Only a completed, actually applied feed from this prepared workspace
      // is eligible for the first recovery. The existing boolean contract
      // alone also accepts a bounded batch or a lost cursor comparison.
      const pullProof = await ensureAdmission()
      const canPrepareRead = pullProof.current() &&
        !await storage.hasAccountSyncWork(currentAccount)
      const revision = feedInvalidation.current
      const prepared: { feed?: PreparedPull } = {}
      let appliedInitialRead = false
      const caughtUp = (position: string) => {
        if (preparationCurrent() && pullProof.current()) {
          appliedInitialRead = true
          if (canPrepareRead) prepared.feed = {position, at: Date.now(), revision}
        }
      }
      const feed = await (storage.scOrdinary
        ? serializeAccountItemFlush(storage,currentAccount,()=>pullSemanticAccountFeed(client,storage,currentAccount,preparationActive,undefined,true,caughtUp))
        : workspaceSemanticFeedEnabled
          ? pullSemanticAccountFeed(client, storage, currentAccount, preparationActive, undefined, false, caughtUp)
          : pullLegacyAccountFeed(client, storage, currentAccount, preparationActive, undefined, caughtUp))
      if(storage.scOrdinary&&!feed)throw new ScUpdateRequired()
      if (!preparationActive()) return
      if (feed) await markDeletionConfirmed(currentAccount, () => !cancelled && permitsCloud())
      const rows = feed ? await storage.readAccountFeedLists(currentAccount)
        : await fetchCloudListMetadata(client, currentAccount)
      if (!feed) {
        const mappings = await storage.readAccountListMappings(currentAccount)
        const byRemote = new Map(mappings.map(row => [row.remoteListId, row]))
        const hydrate = restore ? rows : rows.filter(row => !byRemote.get(row.id)?.metadata)
        for (let offset = 0; offset < hydrate.length; offset += 8) {
          if (!preparationActive()) return
          await verifyAccount()
          await Promise.all(hydrate.slice(offset, offset + 8).map(async row => {
            const localListId = byRemote.get(row.id)?.localListId ?? row.id
            await storage.bindAccountList(currentAccount, localListId, row.id)
            await createAccountSync(storage, client, {
              accountId: currentAccount, localListId, remoteListId: row.id,
              isActive: () => !cancelled,
            }).importRemoteOnly()
          }))
        }
        if (!preparationActive()) return
        await verifyAccount()
        await storage.cacheAccountListMetadata(currentAccount, rows)
      }
      if (!preparationActive()) return
      if (restore) await storage.confirmAccountCacheRestore(currentAccount)
      const confirmedMappings = await storage.readAccountListMappings(currentAccount)
      if (preparationCurrent()) {
        const bindings = Object.fromEntries(confirmedMappings.map(row => [row.localListId, row.remoteListId]))
        setCloudMetadata(rows)
        setCloudLists(rows.map(row => ({ id: row.id, name: row.name })))
        setCloudBindings(bindings)
        localProjectionEpoch.current++
        setOfflineLists({accountId:currentAccount,bindings,
          lists:rows.map(row=>({id:Object.keys(bindings).find(id=>bindings[id]===row.id)??row.id,
            name:row.name,kind:row.kind,symbol:row.symbol}))})
        setWorkspaceRevision(value=>value+1)
        if (appliedInitialRead && activation?.account === currentAccount)
          setInitialRead(current=>current===activation?null:current)
      }
      if (preparationActive() && controller) {
        // Keep one fresh verification after the preparation Pull. Hand it
        // to the very first recovery, not to an arbitrary later cycle.
        const readyGeneration = preparationGeneration + 1
        const handoffCurrent = () => !cancelled && permitsCloud() && !localBrowsingRef.current &&
          expectedAccount.current === currentAccount && archiveActionGeneration.current === preparationIntent &&
          navigator.onLine && (scopeGeneration.current === preparationGeneration ||
            (scopeGeneration.current === readyGeneration && activeAccount.current === currentAccount))
        // The first proof must still match after the feed. A changed token
        // does not inherit the prepared-read coverage.
        const coveredFeed = prepared.feed && await pullProof.matchesSession() && preparationCurrent()
          ? prepared.feed : undefined
        const handoff: { proof?: SessionProof } = {}
        const confirmed = await controller.recheckSession(currentAccount, handoffCurrent,
          (current, matchesSession) => { handoff.proof = {current, matchesSession} })
        const proof = handoff.proof
        if (!confirmed || !preparationCurrent()) throw new Error('Account verification changed')
        if (proof && await proof.matchesSession() && preparationCurrent()) {
          markAuthStage('startup_handoff', {code:'prepared'})
          preparedRecoveryProof.current = {account: currentAccount, generation: readyGeneration, proof, feed: coveredFeed}
        } else { markAuthStage('startup_handoff', {code:'not_prepared'}); await verifyAccount() }
      } else if (preparationActive()) await verifyAccount()
      if (preparationActive()) {
        offerTransfer.current = false
        markAuthStage('profile_open_ready')
        setReadyAccount(currentAccount)
        setReadyOfflineAccount(currentAccount)
        localReturnProfile.current = undefined
      }
    })().catch(async (cause: unknown) => {
      markAuthStage('profile_open_failed', cause)
      if (linkedTransfer.current === linked) linkedTransfer.current = undefined
      if (!cancelled && deletionApi && permitsCloud())
        await checkDeletionStatus(currentAccount, () => !cancelled && permitsCloud(), false)
      if (!cancelled) {
        if (!(cause instanceof LocalProfileLimitError)) retryProfilePreparation.current = currentAccount
        setProfileError(cause instanceof LocalProfileLimitError ? cause.message : 'Не удалось безопасно открыть локальный профиль аккаунта. Покупки сохранены; повторите открытие.')
      }
    })
    return () => {
      cancelled = true
      if (linked && linkedTransfer.current === linked) linkedTransfer.current = undefined
      transferAnswer.current?.('skip')
      transferAnswer.current = null
      setTransferPrompt(null)
    }
  }, [client, controller, currentAccount, deletionApi, offlineAccount, workspaceAccount, storage, profileAttempt, foreground, checkActivation])
  const activeAccount = useRef<string | null>(null)
  // A verified session is not enough: the account workspace must have a
  // durable local profile before any background sync or refresh may run.
  const nextActiveAccount = foreground && !sessionInvalid && !localBrowsingRef.current && readyAccount === currentAccount ? currentAccount : null
  if (activeAccount.current !== nextActiveAccount) scopeGeneration.current++
  activeAccount.current = nextActiveAccount
  type FlushOutcome = 'done' | 'changed' | 'retry' | 'error' | 'cancelled'
  const automaticFlushRunning = useRef(new Map<string, { generation: number; task: Promise<FlushOutcome> }>())
  const flushRequested = useRef(new Map<string, number>())
  async function flushScWorkspace(accountId:string,connection:SupabaseClient,stillActive:()=>boolean,onlyListId?:string,onlyItemId?:string,
    verify:(fresh?:boolean)=>Promise<string|null>=()=>verifiedAccountId(connection,stillActive)){
    if(!await admitScPush(storage,accountId,stillActive,verify,!!(onlyListId||onlyItemId)))return false
    let reconciled=false
    try{
      if(!onlyListId&&!onlyItemId){
        await syncScGuestImports(storage,connection,accountId,stillActive,
          async fresh=>stillActive()&&await verify(fresh)===accountId,()=>{reconciled=true})
        if(stillActive()&&!(await storage.readGuestImports(accountId)).length)setTransferError('')
      }else await flushScOrdinary(storage,connection,accountId,stillActive,()=>{reconciled=true},onlyListId,onlyItemId)
      return reconciled
    }finally{
      if(stillActive()&&reconciled){
        const [mappings,rows,archive]=await Promise.all([storage.readAccountListMappings(accountId),storage.readAccountFeedLists(accountId),storage.readAccountArchive(accountId)])
        if(stillActive()){
          setCloudBindings(Object.fromEntries(mappings.map(r=>[r.localListId,r.remoteListId])))
          setCloudMetadata(rows)
          setCloudLists(rows.map(r=>({id:r.id,name:r.name})))
          if(archive)setLoadedArchive({accountId,snapshots:archive})
          setWorkspaceRevision(v=>v+1)
          setSyncQueueRevision(v=>v+1)
        }
      }
    }
  }

  const flushQueued = useCallback((notify = true, verify?: (fresh?: boolean) => Promise<string | null>): Promise<FlushOutcome> | undefined => {
    if (notify) {
      feedInvalidation.current++
      storage.listSyncLedger.changed()
      setSyncQueueRevision(revision => revision + 1)
    }
    if (!client || !currentAccount || readyAccount !== currentAccount || !navigator.onLine || !foreground || localBrowsingRef.current) return
    const accountId = currentAccount
    const generation = scopeGeneration.current
    const stillActive = () => activeAccount.current === accountId && scopeGeneration.current === generation
    const running = automaticFlushRunning.current.get(accountId)
    if (running) {
      if (notify || running.generation !== generation) flushRequested.current.set(accountId, generation)
      return running.task
    }
    flushRequested.current.delete(accountId)
    setPushState({ account: accountId, status: 'syncing' })
    setDismissedSyncError(false)
    const finishPush = beginSync('push')
    let pushOutcome: 'ok' | 'error' | 'cancelled' = 'cancelled'
    let retryable = false
    let changed = false
    const task = (async () => {
      try {
        if (!stillActive()) return
        if(storage.scOrdinary){
          changed=await flushScWorkspace(accountId,client,()=>stillActive(),undefined,undefined,verify)
          if(stillActive()){
            pushOutcome='ok'
            setSyncError('')
            setPushState({account:accountId,status:'done'})
          }
          return
        }
        if ((await storage.readGuestImports(accountId)).some(batch => batch.archiveOnly)) {
          await syncGuestImports(storage, client, accountId, async () => {
            if (!stillActive()) return false
            if (await verifiedAccountId(client) !== accountId) throw new Error('Account could not be verified')
            return stillActive()
          }, 'archive')
          const snapshots = await storage.readAccountArchive(accountId)
          if (!stillActive()) return
          if (snapshots) setLoadedArchive({ accountId, snapshots })
          setSyncQueueRevision(revision => revision + 1)
          setSyncError('')
        }
        const pendingCount = (await storage.readAccountPending(accountId)).length
        markSync('queue', 'ok', { count: pendingCount })
        if (!pendingCount) {
          if (stillActive()) {
            pushOutcome = 'ok'
            setSyncError('')
            setPushState({ account: accountId, status: 'done' })
          }
          return
        }
        if (!stillActive()) return
        if (await verifiedAccountId(client) !== accountId) throw new Error('Account could not be verified')
        if (!stillActive()) return
        do {
          if (await storage.readAccountFeedPosition(accountId) !== undefined) {
            await flushAccountBatch(storage, client, accountId, () => stillActive(),
              () => setWorkspaceRevision(value => value + 1),undefined,undefined,listIntentCandidateEnabled)
            continue
          }
          const [mappings, owned] = await Promise.all([
            storage.readAccountListMappings(accountId),
            fetchOwnedCloudLists(client, accountId),
          ])
          if (!stillActive()) return
          const ownedIds = new Set(owned.map(row => row.id))
          for (const mapping of mappings) {
          if (!stillActive()) return
          if (!ownedIds.has(mapping.remoteListId)) continue
          await createAccountSync(storage, client, {
            accountId, localListId: mapping.localListId as ListId,
            remoteListId: mapping.remoteListId,
            isActive: () => stillActive(),
            onReconciled: () => setWorkspaceRevision(value => value + 1),
            v2Removal:listIntentCandidateEnabled,
          }).flush()
          }
        } while (stillActive() && flushRequested.current.get(accountId) === generation && flushRequested.current.delete(accountId))
        if (stillActive()) {
          pushOutcome = 'ok'
          setCloudMappingRevision(value => value + 1)
          setSyncError('')
          setPushState({ account: accountId, status: 'done' })
        }
      } catch (cause) {
        retryable = !(cause instanceof ScUpdateRequired)&&isRetryableSyncFailure(cause)
        pushOutcome = 'error'
        if (stillActive()) {
          setSyncError(cause instanceof ScUpdateRequired?cause.message:'Не удалось отправить изменения. Повторите синхронизацию.')
          setPushState({ account: accountId, status: 'error' })
        }
      } finally { finishPush(pushOutcome) }
    })().then(async (): Promise<FlushOutcome> => {
      automaticFlushRunning.current.delete(accountId)
      const requested = flushRequested.current.get(accountId)
      flushRequested.current.delete(accountId)
      // A fresh activation may have joined this old worker. Only the fresh
      // scope may request another pass, using its current callback.
      if (requested === scopeGeneration.current && activeAccount.current === accountId)
        return await latestRecovery.current.flushQueued(false) ?? 'cancelled'
      if (retryable && stillActive()) scheduleRecoveryRetry.current?.()
      return !stillActive() ? 'cancelled' : pushOutcome === 'ok' ? changed ? 'changed' : 'done' : retryable ? 'retry' : pushOutcome
    })
    automaticFlushRunning.current.set(accountId, { generation, task })
    return task
  }, [client, currentAccount, readyAccount, storage, foreground])

  const onQueued = useCallback((): Promise<FlushOutcome> | undefined => {
    if (!storage.scOrdinary) return flushQueued()
    // Ordinary edits only publish a durable-work hint. The recovery owner
    // selects Push and any required follow-up Pull, never a second full cycle.
    feedInvalidation.current++
    storage.listSyncLedger.changed()
    setSyncQueueRevision(revision => revision + 1)
    if (client && currentAccount && readyAccount === currentAccount && foreground &&
        navigator.onLine && !localBrowsingRef.current)
      requestRecovery.current?.(false, false, syncReasons.push)
  }, [client, currentAccount, readyAccount, storage, foreground, flushQueued])

  // Subscriptions are effects, not render-time side effects. React StrictMode
  // may mount, dispose and mount again during development.
  useEffect(() => {
    if (!client) {
      setView({ status: 'guest' })
      setController(null)
      return
    }
    const guard = createSignOutGuard(window.localStorage)
    if (guard.isPending()) {
      setSignOutError('Предыдущий выход не завершён. Повторите выход из аккаунта.')
      setView({ status:'checking' })
    }
    const next = createAuthController({
      getSession: async (current = () => true) => {
        const expected = expectedAccount.current
        const candidate = linkedTransfer.current
        try {
          if (!localBrowsingRef.current && expected && await checkActivation(expected, current))
            return { data: { session: null }, error: null }
          if (!current()) throw new SessionInterrupted()
          const result = await readCloudSession(client.auth, current)
          if (!current()) throw new SessionInterrupted()
          if (result.error) cancelUnshownLinked(candidate)
          return { data: { session: result.data.session as SessionCandidate | null }, error: result.error }
        } catch (cause) {
          if (!(cause instanceof SessionInterrupted) && (current() || cause instanceof SessionTimeout))
            cancelUnshownLinked(candidate)
          throw cause
        }
      },
      onAuthStateChange: callback => client.auth.onAuthStateChange((event, session) => callback(event, session as SessionCandidate | null)),
      signInWithPassword: credentials => client.auth.signInWithPassword(credentials),
      signOut: scope => scope ? client.auth.signOut({ scope }) : client.auth.signOut(),
    }, nextView => {
      setView(nextView)
      if (nextView.status === 'guest') {
        linkedTransfer.current = undefined
        setInitialRead(null)
        setReadyOfflineAccount(null)
        setReadyAccount(null)
        scopeGeneration.current++
        activeAccount.current = null
        verifiedSessionAccount.current = null
        setSignOutError('')
        if (!localBrowsingRef.current) {
          localBrowsingRef.current = true
          expectedAccount.current = null
          deletionActivation.current = undefined
          setWorkspaceCloudActive(client, false)
          setLocalBrowsing(true)
          void storage.selectLocalWorkspace().catch(() => setError('Не удалось сохранить режим работы.'))
        }
      }
      if (nextView.status === 'account') {
        verifiedSessionAccount.current = nextView.accountId
        setLinkedLoginRequired(null)
        setSessionInvalid(false)
      }
    }, guard, async (session, current = () => true) => {
      const id = session.user?.id?.toLowerCase()
      if (!current() || !permitsCloud()) throw new SessionInterrupted()
      // A different actual SDK candidate is a definitive mismatch, not a
      // transport failure. Close only the selected view; never sign out the
      // other session or request its data.
      if (!localBrowsingRef.current && expectedAccount.current && id !== expectedAccount.current) return null
      const allowed = () => current() && permitsCloud() && (localBrowsingRef.current || !expectedAccount.current || id === expectedAccount.current)
      if (!allowed()) throw new SessionInterrupted()
      if (id && await storage.isDeletedAccount(id)) return null
      if (!allowed()) throw new SessionInterrupted()
      if (id && !localBrowsingRef.current && id === expectedAccount.current && await checkActivation(id, allowed)) return null
      if (!allowed()) throw new SessionInterrupted()
      const candidate = linkedTransfer.current
      try {
        const confirmed = await verifySessionUser(client, session, allowed)
        if (!allowed()) throw new SessionInterrupted()
        return confirmed
      } catch (cause) {
        if (!(cause instanceof SessionInterrupted) && (allowed() || cause instanceof SessionTimeout))
          cancelUnshownLinked(candidate)
        throw cause
      }
    }, async session => {
      if (guard.isPending()) return null
      const id = session.user?.id?.toLowerCase()
      if (id && await storage.isDeletedAccount(id)) return null
      if (!localBrowsingRef.current && expectedAccount.current && expectedAccount.current !== id) return null
      const registry = await storage.readLocalProfiles()
      return registry?.profiles.some(profile => profile.cloudAccountId === id) ? id : null
    }, () => { scopeGeneration.current++; activeAccount.current = null; setSessionInvalid(true) }, {
      automatic: false,
      savedAccount: () => readSavedWorkspaceAccount(client),
      beforeInvalidation: async (account, isCurrent) => {
        // Proof is independent of the revoked workspace session. Do not query
        // another profile or turn an unavailable result into deletion.
        if (permitsCloud() && !localBrowsingRef.current && expectedAccount.current === account)
          await checkDeletionStatus(account, () => isCurrent() && !localBrowsingRef.current && expectedAccount.current === account)
      },
      initialView: guard.isPending() ? { status:'checking' } : initialAccount
        ? { status:'offline-account', accountId:initialAccount } : { status:'guest' },
    })
    setController(next)
    return () => {
      next.dispose()
      setController(null)
    }
  }, [client, storage, checkActivation, checkDeletionStatus, permitsCloud, initialAccount])

  // Clear transient controls on identity change; startup publishes verified
  // metadata and bindings together after the snapshot has been restored.
  useEffect(() => {
    setCloudLists([])
    setCloudMetadata(null)
    setCloudMetadataError('')
    setCloudRefreshStatus('')
    setCloudBindings({})
    setSelectedRemote('')
    setCloudPreview(null)
    setDeletionReview(null)
  }, [workspaceAccount])

  useEffect(() => {
    if (!currentAccount || readyAccount !== currentAccount || !cloudMetadata ||
        cloudMetadata.some(row => row.ownerId !== currentAccount)) return
    void storage.readAccountFeedPosition(currentAccount).then(position => {
      if (position === undefined && activeAccount.current === currentAccount)
        return storage.cacheAccountListMetadata(currentAccount, cloudMetadata)
    }).catch(() => {
      if (activeAccount.current === currentAccount)
        setCloudRefreshStatus('Не удалось сохранить списки для офлайн-доступа.')
    })
  }, [currentAccount, readyAccount, cloudMetadata, cloudBindings, storage])

  // Read-only cloud refresh for verified, bound lists. Never apply remote
  // deletions or overwrite local edits without explicit user review.
  useEffect(() => {
    if (!client || !currentAccount || readyAccount !== currentAccount || !foreground) return
    const accountId = currentAccount
    let disposed = false
    const pulledRevisions = new Map<string, number>()
    const reads = createSyncPullRequests(read)
    function refresh(mode: 'all' | 'changed' = 'all', invalidate = true) {
      if (!client || disposed || !navigator.onLine || localBrowsingRef.current) return
      if (document.visibilityState === 'hidden') {
        deferredCloudRefresh.current = accountId
        return
      }
      return reads.request(mode, invalidate)
    }
    function read(mode: 'all' | 'changed'): Promise<SyncPullOutcome> | undefined {
      if (!client || disposed || !navigator.onLine || localBrowsingRef.current) return
      if (document.visibilityState === 'hidden') {
        deferredCloudRefresh.current = accountId
        return
      }
      deferredCloudRefresh.current = null
      const generation = scopeGeneration.current
      const stillActive = () => !disposed && activeAccount.current === accountId && scopeGeneration.current === generation
      pullRunningFor.current = accountId
      const finishPull = beginSync('pull')
      let outcome: SyncPullOutcome = 'cancelled'
      const task = (async () => {
      let imported = 0
      let failed = false
      let retryable = false
      const started = performance.now()
      let stage = 'session'
      let requests = 0
      const reportFailure = (cause: unknown) => {
        const code = (cause as { code?: unknown } | null)?.code
        console.warn('Cloud list refresh failed', {
          stage, requests, elapsedMs: Math.round(performance.now() - started),
          code: typeof code === 'string' && /^[A-Z0-9]{5,10}$/.test(code) ? code : undefined,
        })
      }
      try {
        if (!stillActive()) return
        stage = 'account-feed'
        const beforeFeed=await storage.readAccountFeedPosition(accountId)
        if (!stillActive()) return
        if (beforeFeed !== undefined || storage.scOrdinary) {
          setPullState({ account: accountId, status: 'syncing' })
          const pulled=await (storage.scOrdinary?serializeAccountItemFlush(storage,accountId,()=>pullSemanticAccountFeed(client,storage,accountId,stillActive,()=>requests++,true)):pullAccountFeed(client, storage, accountId, stillActive, () => requests++))
          if(storage.scOrdinary&&!pulled)throw new ScUpdateRequired()
          if (!stillActive()) return
          if (pulled && requests > 0) await markDeletionConfirmed(accountId, stillActive)
          if (!stillActive()) return
          const [rows, mappings] = await Promise.all([
            storage.readAccountFeedLists(accountId), storage.readAccountListMappings(accountId),
          ])
          if (!stillActive()) return
          setCloudMetadata(rows)
          setCloudLists(rows.map(({ id, name }) => ({ id, name })))
          setCloudBindings(Object.fromEntries(mappings.map(row => [row.localListId, row.remoteListId])))
          setWorkspaceRevision(value => value + 1)
          if(!storage.scOrdinary&&recheckWork.current?.accountId===accountId&&recheckWork.current.pending&&
            await storage.readAccountFeedPosition(accountId)!==beforeFeed&&stillActive())void processListOperations(accountId)
          return
        }
        stage = 'session'
        if (await verifiedAccountId(client) !== accountId) throw new Error('Account could not be verified')
        stage = 'local-index'
        const [mappings, completions, merges] = await Promise.all([
          storage.readAccountListMappings(accountId), storage.readAccountCompletions(accountId), storage.readQueuedListMerges(accountId),
        ])
        if (!stillActive()) return
        stage = 'list-index'
        const owned = await fetchCloudListMetadata(client, accountId)
        const mappingsByRemoteId = new Map(mappings.map(mapping => [mapping.remoteListId, mapping]))
        const completing = new Set([...completions.map(row => row.remoteListId), ...merges.flatMap(row => [row.source.remoteListId, row.target.remoteListId])])
        const activeIds = new Set(owned.map(row => row.id))
        const retired = new Set(mappings.filter(row => row.metadata && !activeIds.has(row.remoteListId) &&
          !completing.has(row.remoteListId)).map(row => row.remoteListId))
        if (retired.size && stillActive()) {
          setCloudMetadata(rows => rows?.filter(row => !retired.has(row.id)) ?? null)
          setCloudLists(rows => rows.filter(row => !retired.has(row.id)))
        }
        const toPull = owned.filter(row => !completing.has(row.id) &&
          (mode === 'all' || pulledRevisions.get(row.id) !== row.revision))
        if (!stillActive() || !toPull.length) return
        stage = 'list-items'
        setPullState({ account: accountId, status: 'syncing' })
        setDismissedSyncError(false)
        for (const row of toPull) {
          if (!stillActive()) return
          const mapping = mappingsByRemoteId.get(row.id)
          const localListId = mapping?.localListId ?? row.id
          try {
            if (!mapping) await storage.bindAccountList(accountId, localListId, row.id)
            imported += await createAccountSync(storage, client, {
              accountId,
              localListId,
              remoteListId: row.id,
              isActive: stillActive,
            }).importRemoteOnly({ reconcileNames: true })
            if (!stillActive()) return
            if (!mapping?.metadata) {
              await storage.cacheAccountListMetadata(accountId, [row], { partial: true })
              if (!stillActive()) return
              setCloudBindings(current => ({ ...current, [localListId]: row.id }))
              setCloudMetadata(current => current?.some(list => list.id === row.id) ? current
                : [...(current ?? []), row].sort((a, b) => a.position - b.position))
              setCloudLists(current => current.some(list => list.id === row.id) ? current
                : [...current, { id: row.id, name: row.name }])
            }
            pulledRevisions.set(row.id, row.revision)
          } catch (cause) {
            // Scope a known legacy list read failure, not an account-wide poll.
            if (stillActive()) {
              storage.listSyncLedger.begin(accountId, 'legacy-feed:' + localListId, [localListId], 'feed', false, 'items')
              storage.listSyncLedger.fail(accountId, 'legacy-feed:' + localListId)
            }
            // Keep processing other bound lists, but never import conflicting
            // items from this list or hide the error from the account owner.
            if (!stillActive()) return
            pulledRevisions.delete(row.id)
            reportFailure(cause)
            failed = true
          }
        }
      } catch (cause) {
        if (stillActive()) {
          reportFailure(cause)
          retryable = storage.scOrdinary && !(cause instanceof ScUpdateRequired) && isRetryableSyncFailure(cause)
          if (retryable) scheduleRecoveryRetry.current?.()
        }
        failed = true
      } finally {
        outcome = !stillActive() ? 'cancelled' : failed ? retryable ? 'retry' : 'error' : 'done'
        finishPull(outcome === 'done' ? 'ok' : outcome === 'cancelled' ? 'cancelled' : 'error', { count: requests })
        if (stillActive()) {
          if (failed) lastCloudCheck.current = undefined
          else {
            lastCloudCheck.current = { accountId, at: Date.now() }
          }
        }
        if (stillActive()) {
          setPullState({ account: accountId, status: failed ? 'error' : 'done' })
          if (imported > 0) setWorkspaceRevision(value => value + 1)
          if (failed) setCloudRefreshStatus(imported > 0
            ? 'Обновлено покупок: ' + imported + '. Некоторые списки не удалось обновить.'
            : 'Не удалось обновить некоторые списки. Повторите синхронизацию.')
          else setCloudRefreshStatus(imported > 0 ? 'Обновлено покупок из облака: ' + imported : '')
        }
      }
      })().then(() => outcome).finally(() => {
        if (!disposed && pullRunningFor.current === accountId) pullRunningFor.current = null
      })
      return task
    }
    requestCloudRefresh.current = (invalidate = true) => {
      if (invalidate) feedInvalidation.current++
      return refresh('changed', invalidate)
    }
    const stopWatching = watchCloudListChanges(client, accountId, () => {
      if (disposed || activeAccount.current !== accountId) return
      if (requestRecovery.current) requestRecovery.current(false, false, syncReasons.pull)
      else deferredCloudRefresh.current = accountId
    }, () => { if (!disposed && activeAccount.current === accountId) feedInvalidation.current++ })
    // Ready-workspace recovery is the initial read owner; watcher hints
    // are genuine invalidations rather than a second readiness read.
    return () => {
      disposed = true
      reads.dispose()
      requestCloudRefresh.current = undefined
      if (pullRunningFor.current === accountId) pullRunningFor.current = null
      if (deferredCloudRefresh.current === accountId) deferredCloudRefresh.current = null
      stopWatching()
    }
  }, [client, currentAccount, readyAccount, storage, foreground])

  useEffect(() => {
    if (cloudMappingRevision > 0) requestRecovery.current?.(false, false, syncReasons.pull)
  }, [cloudMappingRevision])

  async function loadCloudMetadata() {
    if (!client || !currentAccount || readyAccount !== currentAccount || cloudLoading) return
    const accountId = currentAccount
    setCloudLoading(true)
    setCloudMetadataError('')
    setCloudMetadata(null)
    try {
      if (await verifiedAccountId(client) !== accountId) throw new Error('Account changed')
      const records = await fetchCloudListMetadata(client, accountId)
      if (activeAccount.current !== accountId || await verifiedAccountId(client) !== accountId)
        throw new Error('Account changed')
      setCloudMetadata(records)
    } catch {
      if (activeAccount.current === accountId)
        setCloudMetadataError('Не удалось проверить метаданные облачных списков. Данные не изменены.')
    } finally { setCloudLoading(false) }
  }

  async function addCloudList(newCloudListName: string, newCloudListKind: 'permanent' | 'oneoff', symbol?: string) {
    if (!client || !currentAccount || readyAccount !== currentAccount ||
        cloudMutationBusy || cloudLoading || !newCloudListName.trim()) return
    const accountId = currentAccount
    setCloudMutationBusy(true)
    setCloudMetadataError('')
    try {
      if (activeAccount.current !== accountId || await verifiedAccountId(client) !== accountId)
        throw new Error('Account changed')
      if(storage.scOrdinary){
        const id=crypto.randomUUID()
        await storage.saveAccountDraftList(accountId,{id,name:newCloudListName.trim(),kind:'permanent',symbol:symbol??initialListSymbol(newCloudListName),createdAt:Date.now()})
        void onQueued()
        return id
      }
      const created = await createCloudList(client, accountId, crypto.randomUUID(), newCloudListName, newCloudListKind, cloudListSymbolsEnabled() ? (symbol ?? initialListSymbol(newCloudListName)) : undefined)
      void storage.markAccountListsChanged(accountId).catch(() => {})
      if (activeAccount.current !== accountId || await verifiedAccountId(client) !== accountId)
        throw new Error('Account changed')
      const refreshed = await fetchCloudListMetadata(client, accountId)
      if (activeAccount.current !== accountId || await verifiedAccountId(client) !== accountId)
        throw new Error('Account changed')
      // A newly created cloud list has no legacy local ID. Bind its verified
      // server UUID to the same account-scoped local ID before enabling edits.
      // Never infer ownership from the displayed name or fall back to guest data.
      await bindVerifiedOwnedList(storage, client, accountId, created.id, created.id,
        () => activeAccount.current === accountId)
      if (activeAccount.current !== accountId || await verifiedAccountId(client) !== accountId)
        throw new Error('Account changed')
      if (!cloudListSymbolsEnabled() && symbol && symbol !== '🛒') {
        try {
          await storage.setAccountListSymbol(accountId, created.id, created.id, symbol)
        } catch {
          if (activeAccount.current === accountId)
            setCloudMetadataError('Список создан. Не удалось сохранить пиктограмму на устройстве.')
        }
      }
      if (activeAccount.current !== accountId) return
      await storage.cacheAccountListMetadata(accountId, refreshed, { partial: true })
      if (activeAccount.current !== accountId) return
      setCloudBindings(previous => ({ ...previous, [created.id]: created.id }))
      setCloudMappingRevision(value => value + 1)
      setCloudMetadata(refreshed)
      setCloudLists(refreshed.map(row => ({ id: row.id, name: row.name })))
      storage.listSyncLedger.confirm(accountId, 'create:' + created.id, [created.id], Date.now(), 'lists')
      return created.id
    } catch (error) {
      if (activeAccount.current === accountId)
        setCloudMetadataError((error as { code?: string })?.code === '23505' ? 'Список с таким названием уже существует.' : 'Создание не подтверждено. Проверьте состояние облака перед повторной попыткой.')
    } finally { setCloudMutationBusy(false) }
  }

  async function changeCloudMetadata(row: CloudListMetadata, change: CloudListChange) {
    if (!client || !currentAccount || readyAccount !== currentAccount ||
        cloudMutationBusy || cloudLoading || row.ownerId !== currentAccount ||
        !cloudMetadata?.some(value => value.id === row.id && value.revision === row.revision)) return
    const accountId = currentAccount
    const operationId = crypto.randomUUID()
    const localListId = Object.keys(cloudBindings).find(id => cloudBindings[id] === row.id) ?? row.id
    if(storage.scOrdinary){
      if(change.action!=='rename'&&change.action!=='symbol')return false
      await storage.queueLocalListChange(accountId,localListId,change.action,change.action==='rename'?change.name:change.symbol)
      void onQueued()
      return true
    }
    const target = change.action === 'reorder' ? cloudMetadata?.find(value => value.position === change.position) : undefined
    const affected = [localListId, ...(target && target.id !== row.id ? [Object.keys(cloudBindings).find(id => cloudBindings[id] === target.id) ?? target.id] : [])]
    let running = false
    const run = async (): Promise<boolean | undefined> => {
      if (running || activeAccount.current !== accountId || !navigator.onLine) return
      running = true
      setCloudMutationBusy(true)
      setCloudMetadataError('')
    try {
      if (activeAccount.current !== accountId || await verifiedAccountId(client) !== accountId)
        throw new Error('Account changed')
      storage.listSyncLedger.begin(accountId, operationId, affected, 'lists', false)
      await sendCloudListChange(client, row, operationId, change)
      void storage.markAccountListsChanged(accountId).catch(() => {})
      const refreshed = await fetchCloudListMetadata(client, accountId)
      if (activeAccount.current !== accountId || await verifiedAccountId(client) !== accountId)
        throw new Error('Account changed')
      await storage.cacheAccountListMetadata(accountId, refreshed, { partial: true })
      if (activeAccount.current !== accountId) return
      setCloudMetadata(refreshed)
      setCloudLists(refreshed.map(value => ({ id: value.id, name: value.name })))
      storage.listSyncLedger.confirm(accountId, operationId, affected)
      return true
    } catch (error) {
      if (activeAccount.current === accountId) {
        const cause = error as { code?: string; message?: string }
        if (cause?.code === '23505' || ['List revision conflict', 'List unavailable'].includes(cause?.message ?? '')) {
          storage.listSyncLedger.cancel(accountId, operationId)
          setCloudMetadataError(cause?.code === '23505' ? 'Список с таким названием уже существует.' :
            'Список изменился. Проверьте его и подтвердите изменение заново.')
        } else {
          // Replay precisely the original verified operation, not a new write.
          storage.listSyncLedger.registerRetry(accountId, operationId, run)
          storage.listSyncLedger.fail(accountId, operationId)
          setCloudMetadataError('Изменение не подтверждено сервером. Проверьте список заново; не повторяйте операцию до проверки состояния.')
        }
      }
    } finally {
      if (activeAccount.current !== accountId) storage.listSyncLedger.cancel(accountId, operationId)
      setCloudMutationBusy(false)
      running = false
    }
    }
    return run()
  }

  async function loadCloudLists() {
    if (!client || view.status !== 'account' || cloudLoading) return
    const accountId = view.accountId
    setCloudLoading(true)
    setError('')
    try {
      const [remote, mappings] = await Promise.all([
        fetchOwnedCloudLists(client, accountId),
        storage.readAccountListMappings(accountId),
      ])
      if ((await verifiedAccountId(client)) !== accountId) throw new Error('Account changed')
      setCloudLists(remote)
      setCloudBindings(Object.fromEntries(mappings.map(row => [row.localListId, row.remoteListId])))
      setCloudMappingRevision(value => value + 1)
      setSelectedRemote('')
    } catch {
      setError('Не удалось проверить облачные списки. Повторите загрузку.')
    } finally {
      setCloudLoading(false)
    }
  }

  async function bindCloudList(event: FormEvent) {
    event.preventDefault()
    if (!client || view.status !== 'account' || !selectedRemote || cloudLoading) return
    const accountId = view.accountId
    setCloudLoading(true)
    setError('')
    try {
      await bindVerifiedOwnedList(storage, client, accountId, selectedLocal, selectedRemote,
        () => view.status === 'account' && view.accountId === accountId)
      if ((await verifiedAccountId(client)) !== accountId) throw new Error('Account changed')
      setCloudBindings(current => ({ ...current, [selectedLocal]: selectedRemote }))
      setCloudMappingRevision(value => value + 1)
      setSelectedRemote('')
    } catch {
      setError('Не удалось привязать список. Проверьте аккаунт и выбранный список.')
    } finally {
      setCloudLoading(false)
    }
  }

  async function flushCloudQueue() {
    if (!client || view.status !== 'account' || cloudLoading) return
    const accountId = view.accountId
    const remoteListId = cloudBindings[selectedLocal]
    if (!remoteListId) return
    setCloudLoading(true)
    setError('')
    try {
      if ((await verifiedAccountId(client)) !== accountId) throw new Error('Account changed')
      const sync = createAccountSync(storage, client, {
        accountId, remoteListId, localListId: selectedLocal,
        isActive: () => activeAccount.current === accountId,
        onReconciled: () => setWorkspaceRevision(value => value + 1),
      })
      const count = await sync.flush()
      if ((await verifiedAccountId(client)) !== accountId) throw new Error('Account changed')
      setError(count === 0 ? 'Нет подготовленных изменений.' : 'Отправлено изменений: ' + count)
    } catch {
      setError('Отправка не завершена. Неподтверждённые изменения остаются в очереди.')
    } finally {
      setCloudLoading(false)
    }
  }

  async function compareCloudList() {
    if (!client || view.status !== 'account' || cloudLoading) return
    const accountId = view.accountId
    const localListId = selectedLocal
    const remoteListId = cloudBindings[localListId]
    if (!remoteListId) return
    setCloudLoading(true)
    setCloudPreview(null)
    try {
      if (await verifiedAccountId(client) !== accountId) throw new Error('Account changed')
      const result = await createAccountSync(storage, client, {
        accountId, localListId, remoteListId,
        isActive: () => activeAccount.current === accountId,
      }).preview()
      if (activeAccount.current !== accountId) throw new Error('Account changed')
      setCloudPreview('Только просмотр: новых в облаке — ' + result.remoteOnly.length +
        ', расхождений — ' + result.conflicts.length +
        ', ожидают отправки — ' + result.pendingCount + '. Локальные покупки не изменены.')
    } catch {
      setCloudPreview('Сравнение не удалось. Локальные покупки не изменены.')
    } finally {
      setCloudLoading(false)
    }
  }

  async function compareCloudDeletions() {
    if (!client || view.status !== 'account' || cloudLoading) return
    const accountId = view.accountId
    const localListId = selectedLocal
    const remoteListId = cloudBindings[localListId]
    if (!remoteListId) return
    setCloudLoading(true)
    setCloudPreview(null)
    setDeletionReview(null)
    try {
      if (await verifiedAccountId(client) !== accountId) throw new Error('Account changed')
      const result = await createAccountSync(storage, client, {
        accountId, localListId, remoteListId,
        isActive: () => activeAccount.current === accountId,
      }).previewDeletions()
      if (activeAccount.current !== accountId) throw new Error('Account changed')
      setDeletionReview({ accountId, localListId, remoteListId, items: result.reviewItems })
      setCloudPreview('Удаления в облаке: подтверждённые версии — ' +
        result.confirmedDeletions.length + ', конфликты — ' + result.conflicts.length +
        ', без известной версии — ' + result.unknownVersions.length +
        '. Ничего не удалено.')
    } catch {
      setCloudPreview('Проверка удалений не удалась. Локальные покупки не изменены.')
    } finally {
      setCloudLoading(false)
    }
  }

  async function confirmCloudDeletions() {
    const review = deletionReview
    if (!client || !review || view.status !== 'account' || cloudLoading ||
        review.accountId !== view.accountId || review.localListId !== selectedLocal ||
        review.remoteListId !== cloudBindings[selectedLocal] || !review.items.length) return
    const names = review.items.map(item => item.name).join(', ')
    if (!window.confirm('Удалить с этого устройства ' + review.items.length +
      ' товаров, уже удалённых в облаке? ' + names)) return
    setCloudLoading(true)
    setDeletionReview(null)
    setCloudPreview(null)
    try {
      if (await verifiedAccountId(client) !== review.accountId) throw new Error('Account changed')
      const count = await createAccountSync(storage, client, {
        accountId: review.accountId, localListId: review.localListId, remoteListId: review.remoteListId,
        isActive: () => activeAccount.current === review.accountId,
      }).applyConfirmedDeletions(review.items.map(item => item.id))
      if (activeAccount.current !== review.accountId) throw new Error('Account changed')
      setWorkspaceRevision(value => value + 1)
      setCloudPreview('Подтверждённых удалений применено: ' + count + '.')
    } catch {
      setCloudPreview('Удаления не применены: состояние изменилось или проверка не пройдена. Повторите сравнение.')
    } finally {
      setCloudLoading(false)
    }
  }

  async function importCloudItems() {
    if (!client || view.status !== 'account' || cloudLoading) return
    const accountId = view.accountId
    const localListId = selectedLocal
    const remoteListId = cloudBindings[localListId]
    if (!remoteListId) return
    setCloudLoading(true)
    setCloudPreview(null)
    try {
      if (await verifiedAccountId(client) !== accountId) throw new Error('Account changed')
      const count = await createAccountSync(storage, client, {
        accountId, localListId, remoteListId,
        isActive: () => activeAccount.current === accountId,
      }).importRemoteOnly()
      if (activeAccount.current !== accountId) throw new Error('Account changed')
      setWorkspaceRevision(value => value + 1)
      setCloudPreview('Импортировано новых покупок: ' + count + '.')
    } catch {
      setCloudPreview('Импорт остановлен: есть конфликт или ошибка проверки. Существующие покупки не перезаписаны.')
    } finally {
      setCloudLoading(false)
    }
  }

  function enterLocalWorkspace() {
    markAuthStage('local_profile_selected')
    offerTransfer.current = false
    setPassword('')
    setError('')
    setLinkedLoginRequired(null)
    selectLocalBrowsing(true)
    setAccountDialogOpen(false)
  }
  async function openLinkedWorkspace(profile: LocalProfile, previousProfileId?: string, independentSourceId?: string, promptForCredentials = false) {
    const account = profile.cloudAccountId
    if (!account || !controller || busy) return
    enterLocalWorkspace()
    const action = ++archiveActionGeneration.current
    const generation = scopeGeneration.current
    const actionCurrent = () => action === archiveActionGeneration.current && document.visibilityState === 'visible' && scopeGeneration.current === generation
    const started = performance.now()
    // Both warm and cold dormant sessions follow one local-only activation
    // path. The local candidate is a routing hint; the durable binding and
    // deletion marker are checked in the selection transaction.
    if (sessionInvalid || !controller.canActivateSavedCopy(account)) {
      setLinkedLoginRequired(account)
      setEmail(profile.login ?? '')
      // Selecting a saved local copy has already succeeded. Only an explicit
      // account-opening action should keep the credential menu open.
      if (promptForCredentials) setAccountDialogOpen(true)
      return
    }
    try {
      await storage.selectSavedCloudWorkspace(profile.id, account, actionCurrent)
      if (!actionCurrent()) return
      expectedAccount.current = account
      localReturnProfile.current = previousProfileId
      setInitialRead(navigator.onLine ? {account,until:started+3000} : null)
      if (!controller.activateSavedCopy(account)) throw new SessionInterrupted()
      if (independentSourceId && independentSourceId === previousProfileId && navigator.onLine)
        linkedTransfer.current = {account,sourceId:independentSourceId,targetId:profile.id,action,
          until:started+sessionTimeoutMs,offered:false}
      selectLocalBrowsing(false)
    } catch {
      if (!actionCurrent()) return
      setInitialRead(null)
      linkedTransfer.current = undefined
      expectedAccount.current = null
      await storage.selectLocalWorkspace().catch(()=>{})
      if (!actionCurrent()) return
      setError('Не удалось открыть сохранённый профиль. Повторите попытку.')
      setLinkedLoginRequired(account)
      setEmail(profile.login ?? '')
      setAccountDialogOpen(true)
    }
  }
  async function returnToLocalProfiles() {
    if (busy) return
    setBusy(true)
    try {
      const previous = localReturnProfile.current
      if (previous) await storage.switchLocalProfile(previous)
      else await storage.selectLocalWorkspace()
      localReturnProfile.current = undefined
      enterLocalWorkspace()
    } catch {
      setProfileError('Не удалось вернуться к локальному профилю. Повторите попытку.')
    } finally {
      setBusy(false)
    }
  }
  function openAccountEmail(mode: AccountEmailMode, address = email) {
    archiveActionGeneration.current++
    setEmail(address)
    setError('')
    setPassword('')
    setAccountEmailNotice('')
    setAccountDialogOpen(false)
    setAccountEmailMode(mode)
  }
  async function signIn(event: FormEvent, profile?: LocalProfile) {
    event.preventDefault()
    if (!controller || !client || busy) return
    const target = profile?.cloudAccountId
    const address = (target ? profile.login ?? '' : email).trim()
    if (!address) { setError('Не удалось определить email этого профиля.'); return }
    const action = ++archiveActionGeneration.current
    const actionCurrent = () => action === archiveActionGeneration.current && document.visibilityState === 'visible'
    const assertCurrent = () => { if (!actionCurrent()) throw new SessionInterrupted() }
    const preparationScope = () => {
      const generation = scopeGeneration.current
      return () => actionCurrent() && scopeGeneration.current === generation && navigator.onLine
    }
    localReturnProfile.current = profile?.id
    setBusy(true)
    setError('')
    setAccountEmailNotice('')
    let submittingCredentials = false
    const release = beginCloudAction()
    try {
      deletionActivation.current = undefined
      // Resolve the target deletion status and saved session under one
      // pre-credential budget. The user's password and later replacement
      // of a distinct session are separate explicit actions.
      const saved = await withSessionBudget(async current => {
        if (target && await checkActivation(target, current)) return null
        if (!current()) throw new SessionInterrupted()
        return readCloudSession(client.auth, current)
      }, actionCurrent)
      if (!saved) { setDeletionNotice(true); return }
      const previousCopies = !target && deletionApi ? (await storage.readLocalProfiles())?.profiles.filter(row =>
        row.cloudAccountId && row.login?.trim().toLowerCase() === address.toLowerCase()) ?? [] : []
      assertCurrent()
      if (saved.error && !invalidSession(saved.error)) throw saved.error
      const previousAccount = accountIdFromSessionCandidate(saved.data.session as SessionCandidate | null) ?? sessionAccount
      offerTransfer.current = !target
      submittingCredentials = true
      if (previousAccount || target || previousCopies.length) {
        if (!navigator.onLine) throw new Error('Подключитесь к интернету для смены аккаунта.')
        const isolated = createAccountEmailClient()
        if (!isolated) throw new Error('Подключение к аккаунту недоступно.')
        // Validate credentials before replacing the currently authorized session.
        markAuthStage('credentials_requested')
        const { data, error: credentialsError } = await withSessionBudget(() => isolated.auth.signInWithPassword({ email: address, password }), actionCurrent)
        assertCurrent()
        if (credentialsError) throw credentialsError
        markAuthStage('credentials_accepted')
        submittingCredentials = false
        if (!data.session || !data.user || (target && data.user.id.toLowerCase() !== target))
          throw new Error('Вход выполнен в другой аккаунт. Проверьте адрес выбранного профиля.')
        const newAccount = data.user.id.toLowerCase()
        for (const copy of previousCopies) {
          const old = copy.cloudAccountId!
          if (old === newAccount) {
            if (await withSessionBudget(current => checkActivation(old, current), actionCurrent)) throw new Error('Облачный аккаунт удалён.')
            continue
          }
          // Credentials have proved the new UUID. A same-email copy belongs
          // to the old UUID, never merge it into the new account.
          if (await withSessionBudget(current => checkDeletionStatus(old, current), actionCurrent) !== 'deleted' ||
              (await storage.readLocalProfiles())?.profiles.some(row => row.cloudAccountId === old))
            throw new Error('Не удалось подтвердить удаление прежнего аккаунта. Его локальные данные сохранены. Повторите вход позже.')
        }
        assertCurrent()
        const checkedActivation = deletionActivation.current as DeletionActivation | undefined
        selectLocalBrowsing(true)
        if (checkedActivation?.account === newAccount) deletionActivation.current = checkedActivation
        if (previousAccount && previousAccount !== data.user.id.toLowerCase()) {
          setSignOutError('')
          try {
            await controller.signOut('local')
          } catch (cause) {
            setSignOutError('Не удалось завершить прежнюю сессию. Повторите выход после восстановления связи.')
            throw cause
          }
        }
        assertCurrent()
        const credentials = data.session
        await withSessionBudget(async current => {
          const result = await client.auth.setSession({
            access_token: credentials.access_token, refresh_token: credentials.refresh_token,
          })
          if (!current()) throw new SessionInterrupted()
          if (result.error) throw result.error
          if (result.data.user?.id !== newAccount) throw new Error('Не удалось подтвердить сессию. Повторите вход.')
          markAuthStage('linked_session_set')
          await controller.confirmSession(newAccount, current, preparationScope())
        }, actionCurrent)
      } else {
        await controller.signIn(address, password, actionCurrent, preparationScope())
        submittingCredentials = false
      }
      assertCurrent()
      setPassword('')
      expectedAccount.current = verifiedSessionAccount.current
      selectLocalBrowsing(false)
    } catch (cause) {
      markAuthStage('credentials_rejected', cause)
      offerTransfer.current = false
      if (isAuthApiError(cause) && cause.code === 'invalid_credentials') {
        setError('Неверный email или пароль.')
      } else if (cause instanceof SessionTimeout) {
        setError('Не удалось вовремя подтвердить сессию. Проверьте подключение и повторите вход.')
      } else if (!navigator.onLine || isAuthRetryableFetchError(cause)) {
        setError('Не удалось подключиться. Проверьте интернет и повторите вход.')
      } else {
        setError(submittingCredentials ? 'Не удалось войти. Повторите попытку.'
          : cause instanceof Error ? cause.message : 'Не удалось войти.')
      }
    } finally {
      release()
      setBusy(false)
    }
  }
  async function previewCloudCompletion() {
    if (!client || !currentAccount || cloudLoading) return
    const remoteListId = cloudBindings[selectedLocal]
    if (!remoteListId) {
      setCompletionPreflight('Сначала привяжите локальный список к облачному.')
      return
    }
    setCloudLoading(true)
    setCompletionPreflight('')
    const accountId = currentAccount
    try {
      if (await verifiedAccountId(client) !== accountId) throw new Error('Аккаунт изменился')
      const result = await inspectCloudCompletion(
        storage, client, accountId, selectedLocal, remoteListId,
        () => activeAccount.current === accountId,
      )
      if (await verifiedAccountId(client) !== accountId) throw new Error('Аккаунт изменился')
      setCompletionPreflight(result.ready
        ? 'Список согласован с облаком (ревизия ' + result.revision + '). Завершение доступно в панели выбранного списка.'
        : 'Завершение пока небезопасно: ' + result.reason)
    } catch {
      setCompletionPreflight('Проверка завершения не удалась. Изменения не выполнялись.')
    } finally { setCloudLoading(false) }
  }

  function setListOperation(operation: ListOperationStatus) {
    setListOperations(rows => [...rows.filter(row => row.accountId !== operation.accountId || row.localListId !== operation.localListId), operation])
  }
  function clearListOperation(accountId: string, localListId: string) {
    setListOperations(rows => rows.filter(row => row.accountId !== accountId || row.localListId !== localListId))
  }

  // The feed may already have advanced past a remote removal while the
  // durable local operation fenced that list/item. Releasing the fence is a
  // recovery trigger even when there is no new server event or outgoing edit.
  // Use the existing account-scoped, coalescing recovery owner; never invent
  // a receipt or remove a local list on the strength of a cancelled request.
  function recoverAfterLocalResolution(accountId: string) {
    if (activeAccount.current !== accountId) return
    deferredCloudRefresh.current = accountId
    if(recheckWork.current?.accountId===accountId)recheckWork.current.observations.clear()
    requestRecovery.current?.(false)
  }

  async function cancelUnsentListRequest(request: CloudCompletionRequest) {
    if (!await storage.cancelUnsentAccountCompletion(request)) return
    storage.listSyncLedger.cancel(request.accountId, request.operationId)
    storage.listSyncLedger.changed()
    recoverAfterLocalResolution(request.accountId)
    clearListOperation(request.accountId, request.localListId)
  }

  async function syncLocalListChanges(accountId: string, client: SupabaseClient, stillActive: () => boolean,
    onlyListId?: string, retryLater?:()=>void) {
    const queue = (await storage.readSyncableLocalListChanges(accountId)).filter(row => !onlyListId ||
      row.localListId === onlyListId || row.targetId === (cloudBindings[onlyListId] ?? onlyListId))
    if (!queue.length) return true
    if (await verifiedAccountId(client) !== accountId || !stillActive()) return false
    let metadata = await fetchCloudListMetadata(client, accountId)
    const blocked=new Set<string>()
    for (const operation of queue) {
      if(blocked.has(operation.remoteListId)||operation.targetId&&blocked.has(operation.targetId))continue
      if (!stillActive() || !navigator.onLine) return false
      const current = metadata.find(row => row.id === operation.remoteListId)
      if(listIntentCandidateEnabled&&!current&&await retainLateCloudListChange(storage,client,accountId,operation,stillActive)){
        setWorkspaceRevision(value=>value+1)
        continue
      }
      const { change, before, prepared, targetId } = operation
      const affected = [operation.localListId, ...(targetId ? [Object.keys(cloudBindings).find(id => cloudBindings[id] === targetId) ?? targetId] : [])]
      try {
      const unchanged = current && (change.action === 'rename' ? current.name === before.name
        : change.action === 'kind' ? current.kind === before.kind
          : change.action === 'symbol' ? current.symbol === before.symbol
          : current.position === before.position && metadata.some(row => row.id === targetId && row.position === change.position))
      const outcome=listIntentCandidateEnabled?metadataIntentOutcome(change,before,current):'different'
      let conflict = !prepared && !unchanged && outcome!=='satisfied'
      let base=prepared
      let failureReason:'changed'|'occupied'='changed'
      if (!conflict && (prepared||outcome!=='satisfied')) {
        base = prepared ?? await storage.prepareLocalListChange(accountId, operation, current!)
        if (!stillActive()) return false
        try {
          storage.listSyncLedger.begin(accountId, operation.operationId, affected, 'lists')
          await sendCloudListChange(client, base, operation.operationId, change)
        } catch (error) {
          const failure = error as { code?: string; message?: string }
          if(listIntentCandidateEnabled&&failure.message==='List unavailable'&&
            await retainLateCloudListChange(storage,client,accountId,{...operation,prepared:base},stillActive)){
            setWorkspaceRevision(value=>value+1)
            continue
          }
          if(listIntentCandidateEnabled&&failure.message==='List unavailable')throw error
          if(failure.code==='23505')failureReason='occupied'
          conflict = failure.code === '23505' || (failure.code === 'P0001' &&
            ['List revision conflict', 'List unavailable'].includes(failure.message ?? ''))
          if (!conflict) throw error
        }
      }
      if (!stillActive()) return false
      if(prepared||outcome!=='satisfied')metadata = await fetchCloudListMetadata(client, accountId)
      if (!stillActive()) return false
      await storage.cacheAccountListMetadata(accountId, metadata)
      if(conflict&&listIntentCandidateEnabled){
        const fresh=metadata.find(row=>row.id===operation.remoteListId)
        const rejected=base?{...operation,prepared:base}:operation
        if(!fresh){
          if(await retainLateCloudListChange(storage,client,accountId,rejected,stillActive)){
            setWorkspaceRevision(value=>value+1)
            continue
          }
          throw new Error('Исход списка ещё уточняется.')
        }
        const observed=metadataIntentOutcome(change,before,fresh)
        if(observed!=='satisfied'){
          blocked.add(operation.remoteListId)
          if(targetId)blocked.add(targetId)
          const next=await storage.updateLocalMetadataConflict(accountId,rejected,fresh,
            failureReason==='changed'&&observed==='unchanged'&&base&&fresh.revision>base.revision?'rebase':failureReason,stillActive)
          if(next&&next.operationId!==operation.operationId){
            if(onlyListId||operation.rejectedAttempts?.length)retryLater?.()
            else completionRequested.current.add(accountId)
          }
          setCloudMetadata(metadata)
          setCloudLists(metadata.map(row=>({id:row.id,name:row.name})))
          setWorkspaceRevision(value=>value+1)
          continue
        }
        conflict=false
      }
      await storage.finishLocalListChange(accountId, operation)
      if (!conflict) await storage.markAccountListsChanged(accountId)
      if (!stillActive()) return false
      setCloudMetadata(metadata)
      setCloudLists(metadata.map(row => ({ id: row.id, name: row.name })))
      setWorkspaceRevision(value => value + 1)
      if (conflict) {
        storage.listSyncLedger.cancel(accountId, operation.operationId)
        setCompletionError('Список изменился на другом устройстве или название занято. Проверьте список и повторите изменение.')
      } else storage.listSyncLedger.confirm(accountId, operation.operationId, affected)
      } catch (error) {
        if (stillActive()) storage.listSyncLedger.fail(accountId, operation.operationId)
        throw error
      } finally {
        if (!stillActive()) storage.listSyncLedger.cancel(accountId, operation.operationId)
      }
    }
    return true
  }

  function listIntentIntegration(accountId:string,connection:SupabaseClient,stillActive:()=>boolean){
    return createListIntentIntegration(storage,connection,accountId,stillActive,(domainChanged,released,archiveChanged)=>{
      setWorkspaceRevision(value=>value+1)
      if(domainChanged && !released) setCloudMappingRevision(value=>value+1)
      if(archiveChanged) void loadCloudArchive(true)
      if(released) recoverAfterLocalResolution(accountId)
    })
  }

  function processListOperations(accountId: string, onlyListId?: string): Promise<'retry' | void> | undefined {
    if (!client || activeAccount.current !== accountId || !navigator.onLine) return
    if(storage.scOrdinary)return onQueued()?.then(result=>result==='retry'?'retry':undefined)
    if (!onlyListId) completionRequested.current.add(accountId)
    const running = completionWorkers.current.get(accountId)
    if (running) return onlyListId ? running.then(() => processListOperations(accountId, onlyListId)) : running
    setCompletionBusy(true)
    const generation = scopeGeneration.current
    const stillActive = () => activeAccount.current === accountId && scopeGeneration.current === generation
    let createdDrafts = false
    let retry = false
    const task = (async (): Promise<void> => {
    try {
      setCompletionError('')
      const coordinator = createCloudCompletionCoordinator(storage, client, accountId, stillActive)
      const attempted = new Set<string>()
      const attemptedDrafts = new Set<string>()
      const candidates=listIntentCandidateEnabled?listIntentIntegration(accountId,client,stillActive):undefined
      do {
        if (!onlyListId) completionRequested.current.delete(accountId)
        const recheck=recheckWork.current
        if(!onlyListId&&candidates&&recheck?.accountId===accountId&&recheck.pending){
          const position=await storage.readAccountFeedPosition(accountId)
          if(position!==undefined){
            const [drafts,late]=await Promise.all([storage.readAccountDraftLists(accountId),storage.readLateItemReviews(accountId)])
            const checks=[
              ...drafts.filter(row=>row.creationConflict&&!row.creationDecision&&!row.creationReceipt)
                .map(row=>({id:row.operationId,run:()=>reconsiderAccountDraftCreation(storage,client,row,stillActive)})),
              ...late.filter(row=>row.operation.kind==='cloud-delete')
                .map(row=>({id:row.operation.operationId,run:async()=>{
                  if(await reconsiderLateItemDelete(storage,client,accountId,row.operation.operationId,stillActive)){
                    setWorkspaceRevision(value=>value+1)
                    recoverAfterLocalResolution(accountId)
                  }
                }})),
            ]
            for(const check of checks){
              if(recheck.observations.get(check.id)===position)continue
              if(!navigator.onLine||!stillActive()||await verifiedAccountId(client)!==accountId||!stillActive())return
              try{
                await check.run()
                recheck.observations.set(check.id,position)
              }catch(error){
                if(!stillActive())return
                if(isRetryableSyncFailure(error))retry=true
                else recheck.observations.set(check.id,position)
              }
            }
          }
        }
        if ((await storage.readAccountDraftLists(accountId)).some(row => (!onlyListId || row.id === onlyListId) && (!row.nameConflict||!!row.creationDecision||!!row.creationReceipt) && !attemptedDrafts.has(row.operationId))) {
          if (await verifiedAccountId(client) !== accountId || !stillActive()) return
          const result = await syncAccountDrafts(storage, client, accountId, stillActive, attemptedDrafts, onlyListId)
          if (!stillActive()) return
          retry ||= result.retryable
          if (result.failed) setCompletionError('Не удалось подтвердить создание локальных списков. Повторите синхронизацию.')
          if (result.nameConflict || result.promoted.length) setWorkspaceRevision(value => value + 1)
          for (const { draftId, localListId, remote } of result.promoted) {
            createdDrafts = true
            if (draftId !== localListId) clearListOperation(accountId, draftId)
            setCloudBindings(rows => ({ ...rows, [localListId]: remote.id }))
            setCloudMetadata(rows => rows?.some(row => row.id === remote.id) ? rows
              : [...(rows ?? []), remote].sort((a, b) => a.position - b.position))
            setCloudLists(rows => rows.some(row => row.id === remote.id) ? rows : [...rows, { id: remote.id, name: remote.name }])
          }
        }
        if (!await syncLocalListChanges(accountId, client, stillActive, onlyListId,()=>{retry=true})) return
        const draftIds = new Set((await storage.readAccountDraftLists(accountId)).map(draft => draft.id))
        const [requests, intents] = await Promise.all([
          storage.readAccountCompletionRequests(accountId),
          storage.readAccountCompletions(accountId),
        ])
        if(candidates){
          const rows=requests.filter(row=>(row.v2||row.draftProof)&&!draftIds.has(row.localListId)).map(row=>({
            key:{accountId,kind:'completion' as const,operationId:row.operationId,localListId:row.localListId,remoteListId:row.remoteListId},
            ids:[row.localListId],state:row.v2,
          }))
          for(const {key,ids,state} of rows){
            if(onlyListId&&!ids.includes(onlyListId)||attempted.has(key.operationId)||state?.fence)continue
            const conflict=!state?.unknown&&!state?.command&&!!state?.receipt?.conflicts.length
            if(conflict&&!listIntentRecheckEnabled)continue
            if(!stillActive()||!navigator.onLine)return
            attempted.add(key.operationId)
            try{
              if(conflict){
                const position=await storage.readAccountFeedPosition(accountId)
                if(position===undefined||recheckWork.current?.accountId!==accountId||
                  recheckWork.current.observations.get(key.operationId)===position)continue
                if(await verifiedAccountId(client)!==accountId||!stillActive())return
                await candidates.recheck(key,ids)
                recheckWork.current?.observations.set(key.operationId,position)
                continue
              }
              if(await verifiedAccountId(client)!==accountId||!stillActive())return
              // Ordinary dependencies must settle through their own receipts.
              if(!state||state.delivery==='unsent'){
                const mappings=await storage.readAccountListMappings(accountId)
                for(const listId of ids){
                  const mapping=mappings.find(row=>row.localListId===listId)
                  if(mapping)await createAccountSync(storage,client,{accountId,localListId:listId,
                    remoteListId:mapping.remoteListId,isActive:stillActive,v2Removal:true}).flush()
                }
              }
              if(!state&&!await storage.preparePromotedAccountCompletion(key,stillActive))continue
              await candidates.process(key,ids)
            }catch(error){
              if(!stillActive())return
              if(!(error instanceof ListIntentPreparationBlocked)&&isRetryableSyncFailure(error))retry=true
            }
          }
        }
        const queue = [
          ...requests.filter(row => !row.v2&&!row.reviewOnly&&!draftIds.has(row.localListId)),
          ...intents.filter(intent => !requests.some(request => request.operationId === intent.operationId))
            .map(intent => ({ ...intent, name: cloudMetadata?.find(row => row.id === intent.remoteListId)?.name ?? 'Облачный список' })),
        ]
        for (const request of queue) {
          if (onlyListId && request.localListId !== onlyListId) continue
          if (!stillActive() || !navigator.onLine) return
          if (attempted.has(request.operationId)) continue
          attempted.add(request.operationId)
          const { localListId, remoteListId, mode, operationId } = request
          const status = { accountId, operationId, localListId, name: request.name, mode, fromLocalCopy: 'fromLocalCopy' in request && request.fromLocalCopy }
          setListOperation({ ...status, phase: 'running' })
          try {
            if (await verifiedAccountId(client) !== accountId || !stillActive()) throw new Error('Account changed')
            const intent = (await storage.readAccountCompletions(accountId)).find(row => row.operationId === operationId)
            if (!intent) {
              if (!requests.some(row => row.operationId === operationId)) {
                clearListOperation(accountId, localListId)
                continue
              }
              await createAccountSync(storage, client, { accountId, localListId, remoteListId, isActive: stillActive }).flush()
            }
            storage.listSyncLedger.begin(accountId, operationId, [localListId], 'lists')
            const receipt = intent ? await coordinator.resume(intent) :
              await coordinator.begin(localListId, remoteListId, mode, 'confirmedMarked' in request ? request.confirmedMarked : undefined, operationId, ('localKind' in request && request.localKind) ? { kind: request.localKind, name: request.name } : undefined)
            if (!stillActive()) return
            if (receipt.mode === 'delete_list' || (receipt.kind === 'oneoff' && receipt.mode !== 'archive_purchased')) {
              setCloudMetadata(rows => rows?.filter(row => row.id !== remoteListId) ?? null)
              setCloudLists(rows => rows.filter(row => row.id !== remoteListId))
            }
            if (receipt.mode === 'delete_list')
              setCloudBindings(rows => Object.fromEntries(Object.entries(rows).filter(([, id]) => id !== remoteListId)))
            storage.listSyncLedger.confirm(accountId, operationId, [localListId])
            clearListOperation(accountId, localListId)
            setCompletionNotice({
              accountId, at: Date.now(),
              text: receipt.mode === 'delete_list' ? 'Список удалён.' : receipt.mode === 'archive_purchased'
                ? 'Отмеченные покупки перемещены в архив.' : 'Список завершён.',
            })
            setLoadedArchive(null)
            setWorkspaceRevision(value => value + 1)
            void loadCloudArchive(true)
            try {
              const refreshed = await fetchCloudListMetadata(client, accountId)
              if (stillActive()) {
                setCloudMetadata(refreshed)
                setCloudLists(refreshed.map(row => ({ id: row.id, name: row.name })))
              }
            } catch {
              if (stillActive()) setPullState({ account: accountId, status: 'error' })
            }
          } catch (cause) {
            if (!stillActive()) return
            const [saved, prepared] = await Promise.all([
              storage.readAccountCompletionRequests(accountId),
              storage.readAccountCompletions(accountId),
            ])
            if (!stillActive()) return
            const uncertain = prepared.some(row => row.operationId === operationId)
            let unsent = saved.find(row => row.operationId === operationId)
            const stale = !!cause && typeof cause === 'object' && 'message' in cause &&
              typeof cause.message === 'string' && (cause.message.startsWith('Список изменился.') ||
                ['Локальный и облачный списки расходятся', 'Пустой облачный список',
                  'Облачный список изменился во время проверки', 'List revision conflict', 'List unavailable'].includes(cause.message))
            if (unsent?.fromLocalCopy && stale && !uncertain && await storage.cancelUnsentAccountCompletion(unsent)) {
              unsent = undefined
              try {
                await createAccountSync(storage, client, { accountId, localListId, remoteListId,
                  isActive: stillActive }).importRemoteOnly({ reconcileNames: true })
              } catch { if (stillActive()) setPullState({ account: accountId, status: 'error' }) }
              if (stillActive()) setWorkspaceRevision(value => value + 1)
            }
            if (!stillActive()) return
            const retry = uncertain || !!unsent
            if (retry) storage.listSyncLedger.fail(accountId, operationId)
            else storage.listSyncLedger.cancel(accountId, operationId)
            storage.listSyncLedger.changed()
            setListOperation({
              ...status, phase: 'error', retry: retry ? () => void processListOperations(accountId) : undefined,
              message: retry ? (cause instanceof Error && cause.message.startsWith('Список изменился.') ? cause.message
                : mode === 'delete_list' ? 'Не удалось подтвердить удаление' : 'Не удалось подтвердить завершение')
                : (mode === 'delete_list' ? 'Список изменился. Проверьте его и подтвердите удаление заново.'
                  : 'Список изменился. Проверьте его и подтвердите завершение заново.'),
              dismiss: unsent && !uncertain ? () => cancelUnsentListRequest(unsent)
                : retry ? undefined : () => clearListOperation(accountId, localListId),
            })
            // A definite RPC rejection or an already cancelled request has
            // also released the fence. Revisit deferred feed changes without
            // waiting for an unrelated future mutation.
            if (!retry) recoverAfterLocalResolution(accountId)
            if (showLabControls && cause instanceof Error) setCompletionPreflight(cause.message)
          } finally {
            if (!stillActive()) storage.listSyncLedger.cancel(accountId, operationId)
          }
        }
      } while (!onlyListId && completionRequested.current.has(accountId) && stillActive())
    } catch {
      if (stillActive()) setCompletionError('Не удалось синхронизировать операции со списками. Повторите синхронизацию.')
    }
    })().then(async (): Promise<'retry' | void> => {
      completionWorkers.current.delete(accountId)
      const requested = completionRequested.current.delete(accountId)
      if (stillActive()) {
        setCompletionBusy(false)
        if (createdDrafts) void onQueued()
        if (requested && navigator.onLine) retry = await processListOperations(accountId) === 'retry' || retry
        if (retry && stillActive()) {
          scheduleRecoveryRetry.current?.()
          return 'retry'
        }
      }
    })
    completionWorkers.current.set(accountId, task)
    return task
  }
  useEffect(() => {
    if (storage.scOrdinary || !workspaceAccount || workspaceAccount !== readyAccount) return
    const account = workspaceAccount
    let cancelled = false
    void storage.readAccountCompletionRequests(account).then(requests => {
      if (cancelled) return
      for (const request of requests.filter(row=>!row.v2&&!row.reviewOnly)) setListOperations(rows => rows.some(row =>
        row.accountId === account && row.localListId === request.localListId) ? rows : [...rows, { ...request, phase: 'queued',
          dismiss: () => cancelUnsentListRequest(request),
        }])
      if (currentAccount === account) void processListOperations(account)
    }).catch(() => { if (!cancelled) setCompletionError('Не удалось прочитать очередь операций со списками.') })
    return () => { cancelled = true }
    // A stored operation is resumed only for the verified account after reconnection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceAccount, readyAccount, currentAccount, syncOnline, syncQueueRevision])

  async function completeCloudList(localListId: ListId, mode: CompletionMode, confirmedMarked?: boolean, confirmedItemIds?: readonly string[],candidateItems?:readonly Item[]) {
    if (!client || !currentAccount || activeAccount.current !== currentAccount) return
    const accountId = currentAccount
    const remoteListId = cloudBindings[localListId]
    const row = cloudMetadata?.find(list => list.id === remoteListId)
    if (!remoteListId || !row) return
    if (mode !== 'delete_list' && mode !== 'archive_purchased' && !window.confirm(mode === 'none_purchased'
      ? 'Завершить список без покупок? Товары будут очищены, архив покупок не пополнится.'
      : 'Завершить облачный список? Купленные товары попадут в архив, активные товары будут очищены.')) return
    const request: CloudCompletionRequest = {
      accountId, localListId, remoteListId, name: row.name, mode, confirmedMarked, confirmedItemIds,
      operationId: crypto.randomUUID(), createdAt: Date.now(),
    }
    setCompletionError('')
    try {
      if(storage.scOrdinary){
        const generation = scopeGeneration.current
        const current = () => activeAccount.current === accountId && scopeGeneration.current === generation
        const admission: { proof?: SessionProof } = {}
        if(!candidateItems || !controller || !await controller.recheckSession(accountId,current,
          (proofCurrent,matchesSession)=>{admission.proof={current:proofCurrent,matchesSession}}) || !current())
          throw new Error('Список изменился. Проверьте его и подтвердите действие заново.')
        const sessionCurrent = controller.captureSessionScope(accountId)
        await storage.queueScComposition({...request,localKind:row.kind},false,candidateItems,()=>current() && sessionCurrent())
        if (admission.proof?.current() && current())
          queuedCompletionProof.current = {account:accountId,generation,proof:admission.proof}
      }else if(listIntentCandidateEnabled){
        const stillActive=()=>activeAccount.current===accountId&&navigator.onLine
        if(!candidateItems||await verifiedAccountId(client)!==accountId||!stillActive())
          throw new Error('Список изменился. Проверьте его и подтвердите действие заново.')
        await enqueueCandidateCompletion(storage,{...request,localKind:row.kind},false,candidateItems,{client,isActive:stillActive})
      }else await storage.queueAccountCompletion(request)
      storage.listSyncLedger.changed()
      if (activeAccount.current !== accountId) return
      if(!listIntentCandidateEnabled&&!storage.scOrdinary)setListOperation({ ...request, phase: 'queued' })
      void processListOperations(accountId)
    } catch (error) {
      if (activeAccount.current === accountId) setCompletionError(error instanceof Error && error.message.startsWith('Список изменился.')
        ? error.message : 'Не удалось поставить операцию со списком в очередь.')
    }
  }

  async function recoverCloudCompletions() {
    if (currentAccount) await processListOperations(currentAccount)
  }
  function loadCloudArchive(refresh = false, verify?: () => Promise<string | null>): Promise<void> | undefined {
    if (!client || !currentAccount || activeAccount.current !== currentAccount) return
    const accountId = currentAccount
    const generation = scopeGeneration.current
    const action = archiveActionGeneration.current
    const stillActive = () => activeAccount.current === accountId && scopeGeneration.current === generation &&
      archiveActionGeneration.current === action && permitsCloud() && !localBrowsingRef.current
    const running = archiveWorkers.current.get(accountId)
    if (running) {
      if (refresh || running.generation !== generation) archiveRefreshRequested.current.set(accountId, generation)
      return running.task
    }
    setCloudArchiveBusy(true)
    setCloudArchiveError('')
    const finishArchive = beginSync('archive')
    let archiveOutcome: 'ok' | 'error' | 'cancelled' = 'cancelled'
    const task = (async () => {
    try {
      // Verify the active identity; never show snapshots from an old account.
      if (await (verify ?? (() => verifiedAccountId(client, stillActive)))() !== accountId) throw new Error('Аккаунт не подтверждён')
      if (!stillActive()) return
      // Local session equality is only a guard, not server identity proof.
      const authCurrent = controller?.captureSessionScope(accountId) ?? (() => false)
      const live = () => stillActive() && authCurrent()
      const initial = await readCloudSession(client.auth, live)
      const session = initial.data.session
      if (!live() || initial.error || !session || accountIdFromSessionCandidate(session) !== accountId ||
          session.expires_at === undefined) throw new SessionInterrupted()
      const candidate: SessionCandidate = {user:{id:accountId},access_token:session.access_token,expires_at:session.expires_at}
      const current = () => live() && accountIdFromSessionCandidate(candidate) === accountId
      const snapshots = await fetchCloudArchive(client, true, {ownerId:accountId,accessToken:candidate.access_token,isCurrent:current})
      if (!current()) return
      // A JWT may still authorize Data API reads after server-side logout.
      // Keep independent Auth confirmation of the exact request token.
      // Do not join an identity request started before the archive response.
      const post = await withSessionBudget(stageCurrent => {
        if (!stageCurrent()) throw new SessionInterrupted()
        return traceSync('identity', () => client.auth.getUser(candidate.access_token), {}, result => !result.error)
      }, current)
      if (!current() || post.error || post.data.user?.id.toLowerCase() !== accountId)
        throw new Error('Аккаунт изменился')
      const latest = await readCloudSession(client.auth, current)
      if (!current() || latest.error || accountIdFromSessionCandidate(latest.data.session) !== accountId ||
          latest.data.session?.access_token !== candidate.access_token || latest.data.session?.expires_at !== candidate.expires_at)
        throw new SessionInterrupted()
      const cached = await storage.cacheAccountArchive(accountId, snapshots, current)
      if (cached && current()) {
        archiveOutcome = 'ok'
        setLoadedArchive({ accountId: currentAccount, snapshots: cached })
      }
    } catch (err) {
      archiveOutcome = 'error'
      if (stillActive())
        setCloudArchiveError(err instanceof Error ? err.message : 'Не удалось загрузить архив')
    } finally { finishArchive(archiveOutcome) }
    })().finally((): void | Promise<void> => {
      archiveWorkers.current.delete(accountId)
      const requested = archiveRefreshRequested.current.get(accountId)
      archiveRefreshRequested.current.delete(accountId)
      if (activeAccount.current === accountId) {
        setCloudArchiveBusy(false)
        if (requested === scopeGeneration.current) return latestRecovery.current.loadCloudArchive()
      }
    })
    archiveWorkers.current.set(accountId, { generation, task })
    return task
  }
  useEffect(() => {
    setLoadedArchive(null)
    setCloudArchiveBusy(false)
    setCloudArchiveError('')
    setCompletionPreflight('')
    setCompletionError('')
    setCompletionNotice(undefined)
  }, [workspaceAccount])

  useEffect(() => {
    if (!workspaceAccount || !displayPaused || !localWorkspaceReady) return
    let cancelled = false
    const account = workspaceAccount
    void storage.readLocalCompletionView(account).then(({ snapshots }) => {
      if (!cancelled && snapshots) setLoadedArchive({ accountId: account, snapshots })
    }).catch(() => {
      if (!cancelled) setCloudArchiveError('Не удалось прочитать сохранённый архив.')
    })
    return () => { cancelled = true }
  }, [workspaceAccount, displayPaused, localWorkspaceReady, storage])

  // Resume, reconnect, queue and feed hints wake the same account-scoped owner.
  const recoveryContext = {
    currentAccount, offlineAccount, readyAccount, workspaceAccount, busy, signOutError,
    booting: deletion.booting, pushState, pullState, recoveryState, cloudArchiveError,
    cloudArchives, completionError, listOperations,
    flushQueued, processListOperations, loadCloudArchive,
  }
  const latestRecovery = useRef(recoveryContext)
  latestRecovery.current = recoveryContext
  useEffect(() => {
    if (!controller || localBrowsing || !foreground) return
    const account = workspaceAccount
    const stillCurrent = () => latestRecovery.current.workspaceAccount === account &&
      !latestRecovery.current.busy && !latestRecovery.current.signOutError && !latestRecovery.current.booting
    let archiveRequestedGeneration: number | undefined
    const runner = createSyncRecovery(async (force, isCurrent, reasons, takeQueued, retain) => {
      const state = latestRecovery.current
      const status = controller.status()
      if (state.workspaceAccount !== account || state.signOutError ||
          (!account && status !== 'checking' && status !== 'unavailable')) {
        markSync('request', 'skipped', { reason: 'inactive' })
        return
      }
      if (!stillCurrent()) {
        markSync('request', 'deferred', { reason: 'busy' })
        return 'paused'
      }
      if (!navigator.onLine || document.visibilityState !== 'visible') {
        markSync('request', 'deferred', { reason: navigator.onLine ? 'hidden' : 'offline' })
        return 'paused'
      }
      const checkingSavedSession = !account || !!state.offlineAccount
      const preparingProfile = !!account && !checkingSavedSession && activeAccount.current !== account
      if (preparingProfile && retryProfilePreparation.current !== account) {
        markSync('request', 'deferred', { reason: 'profile-not-ready' })
        return 'paused'
      }
      const valid = () => isCurrent() && stillCurrent()
      const full = force || !!(reasons & syncReasons.full) || checkingSavedSession || preparingProfile
      const finish = beginSync('recovery')
      if (full) setRecoveryState({ account, status: 'checking' })
      setDismissedSyncError(false)
      try {
        let proof: SessionProof | undefined
        let preparedFeed: PreparedPull | undefined
        let confirmed = !full
        if (full && checkingSavedSession) {
          await controller.initialize()
          confirmed = controller.status() === 'account'
        } else if (full && account) {
          const handoff = preparedRecoveryProof.current
          preparedRecoveryProof.current = undefined
          if (!force && !preparingProfile && handoff && account === handoff.account &&
              activeAccount.current === account && scopeGeneration.current === handoff.generation &&
              handoff.proof.current() && await handoff.proof.matchesSession() && valid()) {
            markAuthStage('startup_handoff', {code:'consumed'})
            proof = handoff.proof
            preparedFeed = handoff.feed
            confirmed = true
          } else if (valid()) {
            if (handoff) markAuthStage('startup_handoff', {code:'rejected'})
            confirmed = await controller.recheckSession(account, valid, (current,matchesSession) => { proof = {current,matchesSession} })
          }
        }
        if (!valid()) { finish('cancelled', { reason: 'scope-changed' }); return }
        if (!confirmed) {
          if (account && deletionApi && valid() && controller.status() !== 'guest' && navigator.onLine &&
              document.visibilityState === 'visible') {
            // initialize() can finish a superseded Auth generation while
            // the SDK event is still verifying the same selected account.
            // Do not turn that overlap into a second installation probe.
            // Reuse only the live bounded activation, never a stale result
            // for a later recovery or a different selection.
            const activation = deletionActivation.current
            if (checkingSavedSession && activation?.account === account && activation.current())
              await activation.task
            else await checkDeletionStatus(account, () => valid() && !localBrowsingRef.current, false)
          }
          if (!valid()) { finish('cancelled', { reason: 'scope-changed' }); return }
          if (!navigator.onLine || document.visibilityState !== 'visible') {
            setRecoveryState(undefined)
            finish('deferred', { reason: navigator.onLine ? 'hidden' : 'offline' })
            return 'paused'
          }
          if (controller.status() === 'guest') {
            finish('rejected', { reason: 'session-invalid' })
            return
          }
          setRecoveryState({ account, status: 'unavailable' })
          finish('deferred', { reason: 'temporary-session' })
          return 'retry'
        }
        // The ready-workspace effect wakes the runner once the confirmed
        // account's durable binds and startup snapshot have been prepared.
        if (checkingSavedSession || !account || activeAccount.current !== account) {
          if (preparingProfile) {
            retryProfilePreparation.current = null
            setProfileAttempt(value => value + 1)
          }
          // Auth has finished; profile preparation now owns readiness.
          // Do not leave a completed check masking a preparation failure.
          setRecoveryState(previous => previous?.account === account && previous.status === 'checking'
            ? undefined : previous)
          finish('deferred', { reason: 'profile-not-ready' })
          return 'paused'
        }
        // A ready transition can occur during the Auth check. Bind the work
        // generation only after both identity and durable readiness agree.
        const generation = scopeGeneration.current
        const canSync = () => valid() && activeAccount.current === account && scopeGeneration.current === generation &&
          navigator.onLine && document.visibilityState === 'visible'
        // Reuse proof only within this cycle, for the exact saved session.
        // Transfer cleanup and post-archive verification remain independent.
        let cycleOpen = true
        let operationAdmission: ReturnType<typeof createOperationAdmission> | undefined
        const verify = async (fresh = false) => {
          if (!canSync() || !cycleOpen || !client) return null
          if (!fresh && proof?.current() && await proof.matchesSession() && canSync()) return account
          if (!operationAdmission) {
            const result = await readCloudSession(client.auth,canSync)
            const saved = result.data.session
            if (result.error || !saved || !canSync() || accountIdFromSessionCandidate(saved) !== account) return null
            operationAdmission = createOperationAdmission(client,account,saved,()=>cycleOpen && canSync())
          }
          return await operationAdmission(fresh) ? account : null
        }
        if (full) setRecoveryState({ account, status: 'syncing' })
        try {
        const idleBeforePush = !!preparedFeed && canSync() && !automaticFlushRunning.current.has(account) &&
          !completionWorkers.current.has(account) && !pullRunningFor.current &&
          !await storage.hasAccountSyncWork(account)
        const queuedPush = takeQueued(syncReasons.push)
        const needPush = full || !!((reasons | queuedPush) & syncReasons.push)
        if (needPush) {
          const queued = queuedCompletionProof.current
          queuedCompletionProof.current = undefined
          if (!full && queued?.account === account && queued.generation === generation) proof = queued.proof
        }
        let sent = canSync() && needPush ? await latestRecovery.current.flushQueued(false, verify) : undefined
        const listWork = canSync() && needPush && !storage.scOrdinary
          ? await traceSync('list-work', async () => latestRecovery.current.processListOperations(account)) : undefined
        const push = automaticFlushRunning.current.get(account)
        if (canSync() && push) {
          const trailing = await push.task
          if (sent !== 'retry' && sent !== 'error') sent = trailing
        }
        // Recheck local state after the push phase, then consume actual
        // queued hints. A join/broadcast received during these awaits must
        // not be treated as part of the earlier read.
        const idleAfterPush = idleBeforePush && canSync() && !await storage.hasAccountSyncWork(account)
        const position = idleAfterPush ? await storage.readAccountFeedPosition(account) : undefined
        const semantic = idleAfterPush && (storage.scOrdinary || workspaceSemanticFeedEnabled)
          ? await storage.readAccountSemanticState(account) : undefined
        const queuedPull = takeQueued(syncReasons.pull | (full ? syncReasons.full : 0))
        const needPull = full || sent === 'changed' || !!((reasons | queuedPull) & syncReasons.pull)
        const covered = needPull && coversReadinessPull(preparedFeed, {
          force, reasons: reasons | queuedPush | queuedPull, revision: feedInvalidation.current, position,
          idle: !!idleAfterPush && !automaticFlushRunning.current.has(account) && !completionWorkers.current.has(account) &&
            !pullRunningFor.current && (!storage.scOrdinary && !workspaceSemanticFeedEnabled ||
              semantic?.evidence?.position === position && semantic?.evidence?.caughtUp === true && semantic?.ready === true),
          pushDone: sent === 'done' && listWork !== 'retry', current: canSync() && !!proof?.current(),
          deferred: deferredCloudRefresh.current === account, now: Date.now(),
        })
        if (needPull) retain(syncReasons.pull)
        let pulled: SyncPullOutcome | undefined
        if (covered && preparedFeed) {
          lastCloudCheck.current = {accountId: account, at: preparedFeed.at}
          setPullState({account, status:'done'})
          setCloudRefreshStatus('')
          markSync('pull', 'skipped')
          pulled = 'done'
        } else if (canSync() && needPull) pulled = await requestCloudRefresh.current?.(false)
        // A guarded feed confirms status without a second HTTP call. If
        // transport or rights are uncertain, fall back to installation proof.
        if (canSync() && deletionApi) {
          const uncertain = (needPull && pulled !== 'done') || sent === 'error' || sent === 'retry'
          // A legacy path with no validated account feed cannot indefinitely
          // postpone the 24h status check simply by returning a local success.
          const due = !uncertain && full &&
            deletionCheckDelay(await storage.readAccountDeletionConfirmation(account), Date.now()) === 0
          if (canSync() && (uncertain || due)) await checkDeletionStatus(account, canSync, false)
        }
        if (canSync() && full) {
          // A cached offline archive is not the first cloud read of this
          // generation; preserve the readiness read without a second owner.
          const latest = latestRecovery.current
          if (archiveRequestedGeneration !== generation || force || latest.cloudArchiveError || latest.cloudArchives === null) {
            archiveRequestedGeneration = generation
            void latest.loadCloudArchive(false, verify)
          }
          // Non-forced lifecycle wakes in the same live generation are
          // already covered by this successful Pull; actual feed/queue
          // hints and forced reconnect/manual requests remain queued.
          if (pulled === 'done') takeQueued(syncReasons.full)
        }
        if (!valid()) { finish('cancelled', { reason: 'scope-changed' }); return }
        if (!canSync()) {
          deferredCloudRefresh.current = account
          if (full) setRecoveryState(undefined)
          finish('deferred', { reason: navigator.onLine ? 'hidden' : 'offline' })
          return 'paused'
        }
        if (listWork === 'retry' || sent === 'retry' || sent === 'error') {
          if (full) setRecoveryState({ account, status: 'error' })
          finish('error', { reason: 'write-failed' })
          return listWork === 'retry' || sent === 'retry' || (needPull && pulled !== 'done' && pulled !== 'error') ? 'retry' : undefined
        }
        if (needPull && pulled !== 'done') {
          if (full) setRecoveryState({ account, status: 'error' })
          finish('error', { reason: 'read-failed' })
          return pulled === 'error' ? undefined : 'retry'
        }
        if (full) setRecoveryState({ account, status: 'done' })
        finish('ok')
        } finally { cycleOpen = false }
      } catch {
        if (!valid()) { finish('cancelled', { reason: 'scope-changed' }); return }
        setRecoveryState({ account, status: 'error' })
        finish('error')
        return 'retry'
      }
    }, delayMs => markSync('recovery', 'waiting', { reason: 'retry-delay', delayMs }))
    const request = (force: boolean, workspaceReady = false, reasons: number = syncReasons.full) => {
      if (force || (reasons & (syncReasons.push | syncReasons.pull))) feedInvalidation.current++
      const state = latestRecovery.current
      const last = lastCloudCheck.current
      // A prior successful cycle for the same UUID must not suppress the
      // initial recovery owner for a newly selected, unconfirmed workspace.
      const unhealthy = !account || !!state.offlineAccount || state.currentAccount !== account ||
        state.readyAccount !== account || state.pushState?.account !== account || state.pushState.status !== 'done' ||
        state.pullState?.account !== account || state.pullState.status !== 'done' ||
        (state.recoveryState?.account === account && state.recoveryState.status !== 'done') ||
        !!state.cloudArchiveError || !!state.completionError
      if (reasons !== syncReasons.full || shouldRecoverSync({
        force, unhealthy: unhealthy || workspaceReady,
        pending: pendingRecoveryWork.current?.account === account && !!pendingRecoveryWork.current?.runnable,
        working: runner.running() || (!!account && (automaticFlushRunning.current.has(account) ||
          completionWorkers.current.has(account) || pullRunningFor.current === account)),
        deferred: runner.waiting() || (!!account && deferredCloudRefresh.current === account),
        lastSuccess: last?.accountId === account ? last.at : undefined,
        now: Date.now(),
      })) {
        markSync('request', runner.running() ? 'queued' : 'start')
        runner.request(force, reasons)
      } else markSync('request', 'skipped', { reason: 'healthy-idle' })
    }
    requestRecovery.current = request
    scheduleRecoveryRetry.current = () => {
      if (navigator.onLine && document.visibilityState === 'visible') runner.retry()
    }
    const suspend = () => runner.suspend()
    const onVisible = () => {
      const visible = document.visibilityState === 'visible'
      markSync(visible ? 'visible' : 'hidden', 'ok')
      if (visible) request(false)
      else suspend()
    }
    const onOnline = () => request(true)
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) { markSync('pageshow', 'ok'); request(false) } }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', suspend)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      runner.dispose()
      if (requestRecovery.current === request) {
        requestRecovery.current = undefined
        scheduleRecoveryRetry.current = undefined
      }
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', suspend)
      window.removeEventListener('pageshow', onPageShow)
    }
  }, [controller, localBrowsing, workspaceAccount, foreground])
  useEffect(() => {
    const ready = currentAccount && readyAccount === currentAccount ? currentAccount : null
    if (!ready) recoveryReadyAccount.current = null
    if (busy || deletion.booting || signOutError || localBrowsing || !foreground) return
    const request = requestRecovery.current
    if (!request) return
    if (workspaceAccount || view.status === 'checking' || view.status === 'unavailable') {
      const becameReady = !!ready && recoveryReadyAccount.current !== ready
      recoveryReadyAccount.current = ready
      // Initial readiness drains the durable queue. Subsequent foreground
      // wakes use the normal health, queue and last-success checks.
      request(false, becameReady)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, busy, deletion.booting, localBrowsing, readyAccount, currentAccount, workspaceAccount, signOutError, foreground])

  useEffect(() => {
    if (profileError && currentAccount && retryProfilePreparation.current === currentAccount)
      scheduleRecoveryRetry.current?.()
  }, [profileError, currentAccount, controller])

  async function signOut() {
    if (!controller || busy) return
    archiveActionGeneration.current++
    setBusy(true)
    setSessionInvalid(false)
    setSignOutError('')
    const deletedAccount = deletedSignOutAccount.current
    const release = beginCloudAction()
    try {
      await controller.signOut(deletedAccount ? 'local' : undefined, deletedAccount
        ? () => {
          // Clear the marker on actual SDK completion, not only when await resolves.
          if (deletedSignOutAccount.current === deletedAccount) {
            deletedSignOutAccount.current = null
            setSignOutError('')
          }
        }
        : undefined)
      await storage.selectLocalWorkspace()
      setAccountDialogOpen(false)
      selectLocalBrowsing(true)
      setVerifiedEmail('')
    } catch {
      setSignOutError(deletedAccount
        ? 'Не удалось завершить выход с устройства. Повторите попытку.'
        : 'Не удалось завершить выход на сервере. Проверьте подключение.')
    } finally {
      release()
      setBusy(false)
    }
  }
  // This operation belongs to the auth owner, not App: its cloud workspace
  // unmounts as soon as signOut enters checking. Do not expose a new workspace
  // until the exact confirmed local copy has been removed or safely retained.
  async function removeAuthorizedLocalCopy(profileId: string, accountId: string, discardPending: boolean) {
    if (!controller || busy || removingLocalCopy || accountId !== sessionAccount) return
    archiveActionGeneration.current++
    setBusy(true)
    setRemovingLocalCopy(true)
    setLocalCopyRemovalError('')
    setSignOutError('')
    let logoutStarted = false
    let signedOut = false
    const release = beginCloudAction()
    try {
      const registry = await storage.readLocalProfiles()
      if (!registry?.profiles.some(row => row.id === profileId && row.cloudAccountId === accountId))
        throw new Error('Profile changed')
      if (!discardPending && (await storage.hasAccountSyncWork(accountId) || (await storage.readProfilePending(profileId)).length))
        throw new Error('Profile has unsynced operations')
      // Reject any late receipt or continuation from the old active scope.
      scopeGeneration.current++
      activeAccount.current = null
      logoutStarted = true
      // Use the same scope as ordinary sign-out, never account deletion.
      // A timed-out or rejected request cannot authorize purging the copy.
      let confirmed = false
      await controller.signOut(undefined, () => { confirmed = true })
      if (!confirmed) throw new Error('Sign-out not confirmed')
      signedOut = true
      await storage.selectLocalWorkspace()
      setAccountDialogOpen(false)
      selectLocalBrowsing(true)
      setVerifiedEmail('')
      // The storage transaction rechecks the UUID and the explicit consent
      // to lose pending work before clearing this copy, never server data.
      await storage.deleteLocalProfile(profileId, profileId, undefined, { accountId, discardPending })
    } catch (cause) {
      const pending = cause instanceof Error && cause.message.includes('unsynced operations')
      const message = pending
        ? 'Появились несинхронизированные изменения. Локальная копия сохранена. Откройте диалог удаления снова.'
        : logoutStarted && !signedOut
          ? 'Не удалось завершить выход. Локальная копия не удалена.'
          : 'Не удалось удалить локальную копию. Данные сохранены.'
      setLocalCopyRemovalError(message)
      if (logoutStarted && !signedOut) setSignOutError(message)
    } finally {
      release()
      setRemovingLocalCopy(false)
      setBusy(false)
    }
  }
  // A user-authorized archive transfer is the only explicit data-exchange
  // exception in local mode. No profile activation, controller initialization,
  // regular Push/Pull or Realtime subscription is requested by this action.
  async function syncTransferredArchive(account: string, operationId: string) {
    if (!client || !navigator.onLine || document.visibilityState !== 'visible' ||
        (sessionAccount && sessionAccount !== account) || createSignOutGuard(window.localStorage).isPending()) return
    const generation = scopeGeneration.current, actionGeneration = archiveActionGeneration.current
    const stillActive = () => generation === scopeGeneration.current && actionGeneration === archiveActionGeneration.current &&
      document.visibilityState === 'visible' && navigator.onLine &&
      (!verifiedSessionAccount.current || verifiedSessionAccount.current === account) &&
      !createSignOutGuard(window.localStorage).isPending()
    let release: (() => void) | undefined
    let matchingSession = false
    try {
      if (!(await storage.readGuestImports(account)).some(batch => batch.archiveOnly && batch.operationId === operationId) || !stillActive()) return
      if (await storage.isDeletedAccount(account) || !stillActive()) return
      release = beginCloudAction()
      const saved = await readCloudSession(client.auth, stillActive)
      if (!stillActive() || saved.error || !saved.data.session || accountIdFromSessionCandidate(saved.data.session) !== account) return
      matchingSession = true
      const checkAdmission = createOperationAdmission(client, account, saved.data.session, stillActive)
      const verify = async (fresh?: boolean) => {
        if (!stillActive() || await storage.isDeletedAccount(account) || !stillActive()) return false
        const registry = await storage.readLocalProfiles()
        if (!stillActive() || !registry?.profiles.some(row => row.cloudAccountId === account)) return false
        return storage.scOrdinary ? checkAdmission(fresh) : await verifiedAccountId(client, stillActive) === account && stillActive()
      }
      const reconciled = () => {
        if (stillActive()) {
          storage.listSyncLedger.changed()
          setWorkspaceRevision(v => v + 1)
          setSyncQueueRevision(v => v + 1)
        }
      }
      if (storage.scOrdinary)
        await syncScGuestImports(storage, client, account, stillActive, verify, reconciled, operationId)
      else {
        await serializeAccountItemFlush(storage, account, () => syncGuestImports(storage, client, account, verify, 'archive', operationId))
        reconciled()
      }
      if (stillActive() && currentAccount === account) {
        const snapshots = await storage.readAccountArchive(account)
        if (stillActive() && snapshots) setLoadedArchive({accountId:account,snapshots})
      }
    } catch {
      // The source is already atomically transferred into durable storage.
      // No failure or interrupted proof clears that batch. The regular owner
      // will retry its same stable identifiers on the next cloud activation.
      if (matchingSession && deletionApi && stillActive())
        await checkDeletionStatus(account, stillActive, false).catch(() => {})
    } finally { release?.() }
  }
  if (removingLocalCopy) return <main><p role="status">Выходим из аккаунта и удаляем локальную копию…</p></main>
  if (deletion.booting) return <main><p role="status">Проверяем сохранённые профили…</p></main>
  const transferDialog = transferPrompt && <WorkspaceDialog label={transferPrompt.phase === 'consent' ? 'Синхронизация локального профиля' : 'Совпадают названия списков'} className="e4-create profile-transfer-dialog"
      initialFocusRef={declineTransferButton} onDismiss={() => answerTransfer('skip')}>
      {transferPrompt.phase === 'consent' ? <>
        <h2>Синхронизировать профиль «{transferPrompt.name}» с аккаунтом?</h2>
        <p>Списки, товары и архив будут перенесены в аккаунт. Профиль будет называться логином аккаунта.</p>
        {storage.scOrdinary?<p>Списки и товары будут добавлены по общим правилам синхронизации, без удаления других покупок аккаунта. Исходный профиль удалится только после подтверждения переноса.</p>:transferPrompt.existing&&<p>На устройстве уже есть профиль этого аккаунта. Данные будут объединены с ним, а исходный локальный профиль удалён после успешного переноса.</p>}
        <p>Если отказаться, локальный профиль останется отдельным.</p>
        <ProfileTransferPreference checked={rememberDecline} onChange={setRememberDecline}>
          Больше не спрашивать для этого профиля
        </ProfileTransferPreference>
        <button type="button" onClick={() => answerTransfer('yes')}>Синхронизировать профиль</button>
        <button type="button" ref={declineTransferButton} onClick={() => answerTransfer(rememberDecline ? 'skip-saved' : 'skip')}>Не синхронизировать</button>
      </> : <>
        <h2>Совпадают названия списков</h2>
        <p>Выберите действие для всех совпадений ({transferPrompt.collisions.length}).</p>
        <ul>{transferPrompt.collisions.map(name => <li key={name}>{name}</li>)}</ul>
        <button type="button" onClick={() => answerTransfer('separate')}>Создать отдельные списки с постфиксом (2)</button>
        <button type="button" onClick={() => answerTransfer('merge')}>Объединить товары</button>
        <p>При объединении сохранятся все товары, включая одноимённые. Тип существующего облачного списка не изменится.</p>
        <button type="button" onClick={() => answerTransfer('skip')}>Отменить перенос</button>
      </>}
    </WorkspaceDialog>
  if (workspaceAccount && ((!transferPrompt?.linked && transferPrompt) || (!localWorkspaceReady && (readyAccount !== workspaceAccount || profileError)))) return <main>
    {transferDialog}
    {profileError || localBindingError ? <p role="alert">{profileError || localBindingError}</p> : <p role="status">Подготавливаем локальный профиль аккаунта…</p>}
    {(profileError || localBindingError) && <>
      <button type="button" onClick={() => setProfileAttempt(value => value + 1)}>Повторить открытие</button>
      <button type="button" onClick={copyAuthDiagnostics}>Скопировать диагностику входа</button>
      {authDiagnosticsCopied && <p role="status">Диагностика скопирована без личных данных.</p>}
      <button type="button" disabled={busy || !controller} onClick={() => void returnToLocalProfiles()}>Вернуться к локальным профилям</button>
      {signOutError && <p role="alert">{signOutError}</p>}
    </>}
  </main>
  const authStatus = recoveryState?.account === workspaceAccount ? recoveryState.status : undefined
  const authMessage = !syncOnline ? 'Нет интернет-соединения.'
    : authStatus === 'checking' || view.status === 'checking' ? 'Проверяем облачный аккаунт…'
    : 'Временно не удалось подтвердить облачный аккаунт.'
  if (view.status === 'checking' && (!localBrowsing || !!signOutError)) return <main>
    <p role="status">{signOutError ? 'Аккаунт заблокирован до завершения выхода.'
      : deletedSignOutAccount.current ? 'Завершаем выход после удаления аккаунта…'
      : busy ? 'Выходим из аккаунта…' : authMessage}</p>
    {!signOutError && !busy && !deletedSignOutAccount.current && !localBrowsing &&
      <button type="button" disabled={!controller} onClick={() => void returnToLocalProfiles()}>Вернуться к локальным профилям</button>}
    {signOutError && <><p role="alert">{signOutError}</p><button disabled={busy || !controller} onClick={() => void signOut()}>Повторить выход</button>
      <button type="button" onClick={copyAuthDiagnostics}>Скопировать диагностику входа</button>
      {authDiagnosticsCopied && <p role="status">Диагностика скопирована без личных данных.</p>}</>}
  </main>
  const pendingWork = pendingSync && pendingSync.account === workspaceAccount ? pendingSync.pending : undefined
  const ownPush = pushState?.account === currentAccount ? pushState?.status : undefined
  const ownPull = pullState?.account === currentAccount ? pullState?.status : undefined
  const ownRecovery = recoveryState?.account === currentAccount ? recoveryState?.status : undefined
  const syncFailed = ownPush === 'error' || ownPull === 'error' || ownRecovery === 'error' || !!(currentAccount && cloudArchiveError)
  const activeOperations = listOperations.filter(row => row.accountId === workspaceAccount)
  const listSyncFailed = !!completionError || activeOperations.some(row => row.phase === 'error' && row.retry)
  const syncState: ProfileSyncState | undefined = !workspaceAccount ? undefined
    : !syncOnline ? 'offline'
    : authStatus === 'checking' ? 'checking'
    : offlineAccount || authStatus === 'unavailable' || (displayPaused && !!profileError) ? 'unavailable'
    : displayPaused ? 'checking'
    : ownRecovery === 'syncing' || ownPush === 'syncing' || ownPull === 'syncing' || activeOperations.some(row => row.phase === 'running') ? 'syncing'
    : syncFailed || listSyncFailed ? 'error'
    : pendingWork || activeOperations.some(row => row.phase !== 'error' || row.retry) ? 'waiting'
    : ownPush === 'done' && ownPull === 'done' && pendingWork === false ? 'synced' : 'waiting'
  function retrySync() {
    markSync('manual', requestRecovery.current ? 'start' : 'skipped')
    setDismissedSyncError(false)
    requestRecovery.current?.(true)
  }
  async function retryListSync(listId: string, kinds: readonly SyncWorkKind[], itemId?: string) {
    if (!client || !currentAccount || readyAccount !== currentAccount || !navigator.onLine || cloudMutationBusy) return
    const account = currentAccount
    const key = account + ':' + listId + (itemId ? ':' + itemId : '')
    if (cardRetries.current.has(key)) return
    cardRetries.current.add(key)
    const generation = scopeGeneration.current
    const stillActive = () => activeAccount.current === account && scopeGeneration.current === generation
    try {
      if(storage.scOrdinary){
        if(kinds.includes('lists')||kinds.includes('items')){
          if(await flushScWorkspace(account,client,stillActive,listId,itemId))setCloudMappingRevision(v=>v+1)
        } else if (!stillActive() || await verifiedAccountId(client) !== account || !stillActive()) return
        if(stillActive()&&kinds.includes('feed'))await requestCloudRefresh.current?.()
        return
      }
      if (!stillActive() || await verifiedAccountId(client) !== account || !stillActive()) return
      if (kinds.includes('lists')) await storage.listSyncLedger.retryDirect(account, listId, stillActive)
      if (!stillActive()) return
      if (kinds.includes('items')) {
        if (await storage.readAccountFeedPosition(account) !== undefined) {
          await flushAccountBatch(storage, client, account, stillActive, () => setWorkspaceRevision(value => value + 1), listId, itemId,listIntentCandidateEnabled)
        } else {
          const remoteListId = cloudBindings[listId]
          if (remoteListId) await createAccountSync(storage, client, { accountId: account, localListId: listId, remoteListId, isActive: stillActive, onlyItemId: itemId, onReconciled: () => setWorkspaceRevision(value => value + 1) }).flush()
        }
      }
      if (stillActive() && kinds.includes('items') && !(await storage.readAccountPending(account)).length) {
        setSyncError('')
        setPushState({ account, status: 'done' })
      }
      if (stillActive() && kinds.includes('lists')) await processListOperations(account, listId)
      // v2 has a single account cursor. The safe retry of a feed read is
      // the existing shared feed, never a new per-card background request.
      if (stillActive() && kinds.includes('feed')) {
        const started = Date.now()
        await requestCloudRefresh.current?.()
        if (stillActive() && lastCloudCheck.current?.accountId === account && lastCloudCheck.current.at >= started)
          storage.listSyncLedger.clearFeedErrors(account, listId)
      }
    } catch (cause) {
      // Operation-level error remains in the ledger and durable queue.
      if (stillActive()) setSyncError(cause instanceof ScUpdateRequired?cause.message:'Не удалось отправить изменения. Повторите синхронизацию.')
    } finally {
      cardRetries.current.delete(key)
      if (stillActive()) { storage.listSyncLedger.changed(); setWorkspaceRevision(value => value + 1) }
    }
  }
  return <>
    {localCopyRemovalError && <p role="alert">{localCopyRemovalError}
      <button type="button" onClick={() => setLocalCopyRemovalError('')}>Закрыть сообщение</button>
    </p>}
    {deletionApi && deleteDialogAccount === currentAccount && currentAccount && <AccountDeletionDialog
      api={deletionApi} email={verifiedEmail} account={currentAccount}
      checkDeleted={account => checkDeletedAccount(account)}
      onClose={() => setDeleteDialogAccount(null)}
      onDeleted={account => {
        scopeGeneration.current++
        archiveActionGeneration.current++
        activeAccount.current = null
        // Finish only this explicitly confirmed deletion, even if the UI
        // switches to local before local cleanup completes.
        const release = beginCloudAction()
        setDeleteDialogAccount(null)
        setDeletionNotice(true)
        void deletion.remove(account).finally(release)
      }} />}
    {(deletionNotice || accountWasDeleted || deletion.activeRemoved) && <p role="status">Облачный аккаунт удалён.
      <button type="button" onClick={() => { setAccountDialogOpen(true); setDeletionNotice(false); deletion.clearActiveRemoved() }}>Выбрать другой профиль</button>
    </p>}
    {deletion.cleanupError && <p role="alert">Очистка устройства прервана.
      <button type="button" onClick={() => void deletion.sweep().catch(() => {})}>Повторить</button>
    </p>}
    {client && !workspaceAccount && accountEmailMode && <AccountEmailDialog
      mode={accountEmailMode} initialEmail={email} createClient={createAccountEmailClient}
      onDismiss={() => { setAccountEmailMode(null); setAccountDialogOpen(true) }}
      onCompleted={(address, message) => {
        setEmail(address)
        setAccountEmailMode(null)
        setAccountEmailNotice(message)
        setAccountDialogOpen(true)
      }} />}
    {client && !localBrowsing && !workspaceAccount && view.status === 'unavailable' && <p role="status">{authMessage}</p>}
    {client && sessionInvalid && view.status === 'guest' && <p role="status">Войдите в облачный аккаунт повторно.</p>}
    <App key={workspaceAccount ?? 'local:' + deletion.revision} storage={storage} accountId={workspaceAccount} cloudOffline={displayPaused} activationLocked={activationLocked} onQueued={workspaceAccount ? onQueued : undefined} refreshRevision={workspaceRevision}
      onReviewDraftCreation={!storage.scOrdinary&&client&&currentAccount&&readyAccount===currentAccount?async id=>{
        const stillActive=()=>activeAccount.current===currentAccount&&navigator.onLine
        if(!stillActive()||await verifiedAccountId(client)!==currentAccount||!stillActive())throw new Error('Аккаунт недоступен.')
        await reviewAccountDraftCreation(storage,client,currentAccount,id,stillActive)
        if(stillActive())setWorkspaceRevision(value=>value+1)
      }:undefined}
      onPrimeListOrigin={!storage.scOrdinary&&listIntentCandidateEnabled&&client&&currentAccount&&readyAccount===currentAccount?id=>{
        const stillActive=()=>activeAccount.current===currentAccount&&navigator.onLine
        void primeListIntentOrigin(storage,currentAccount,id,{client,isActive:stillActive}).catch(()=>{})
      }:undefined}
      lateOperationActions={!storage.scOrdinary&&listIntentCandidateEnabled&&client&&currentAccount&&readyAccount===currentAccount
        ?{run:async(kind,id,action,view)=>{
          const stillActive=()=>activeAccount.current===currentAccount&&navigator.onLine
          if(!stillActive()||await verifiedAccountId(client)!==currentAccount||!stillActive())throw new Error('Аккаунт недоступен.')
          return createLateOperationActions(storage,client,currentAccount,stillActive,()=>{
            setWorkspaceRevision(value=>value+1)
            void onQueued()
            recoverAfterLocalResolution(currentAccount)
          }).run(kind,id,action,view)
        }}:undefined}
      listIntentActions={!storage.scOrdinary&&listIntentCandidateEnabled&&client&&currentAccount&&readyAccount===currentAccount
        ?{run:async(work,listIds,action,view)=>{
          const stillActive=()=>activeAccount.current===currentAccount&&navigator.onLine
          if(!stillActive()||await verifiedAccountId(client)!==currentAccount||!stillActive())throw new Error('Аккаунт недоступен.')
          return listIntentIntegration(currentAccount,client,stillActive).actions.run(work,listIds,action,view)
        },reviewLegacy:async key=>{
          const stillActive=()=>activeAccount.current===currentAccount&&navigator.onLine
          if(!stillActive()||await verifiedAccountId(client)!==currentAccount||!stillActive())throw new Error('Аккаунт недоступен.')
          return listIntentIntegration(currentAccount,client,stillActive).actions.reviewLegacy?.(key)
        }}:undefined}
      onRetryAccountSync={workspaceAccount && (localWorkspaceReady || readyAccount === workspaceAccount) ? retrySync : undefined}
      onRetryListSync={currentAccount && readyAccount === currentAccount ? (id, kinds, itemId) => void retryListSync(id, kinds, itemId) : undefined}
      onResolveItemName={!storage.scOrdinary && client && currentAccount && readyAccount === currentAccount && syncOnline ? async decision => {
        const listId = decision.change.listId
        const remoteListId = cloudBindings[listId]
        if (!remoteListId || activeAccount.current !== currentAccount || await verifiedAccountId(client) !== currentAccount)
          throw new Error('Account changed')
        try {
          await createAccountSync(storage, client, {
            accountId: currentAccount, localListId: listId, remoteListId,
            isActive: () => activeAccount.current === currentAccount,
          }).resolveItemName(decision)
        } finally {
          setCloudMappingRevision(value => value + 1)
          setWorkspaceRevision(value => value + 1)
        }
      } : undefined}
      onResolveItemDeletion={!storage.scOrdinary && client && currentAccount && readyAccount === currentAccount ? async (conflict, keepItem) => {
        if (activeAccount.current !== currentAccount || await verifiedAccountId(client) !== currentAccount) throw new Error('Account changed')
        try {
          await createAccountSync(storage, client, {
            accountId: currentAccount, localListId: conflict.localListId, remoteListId: conflict.remoteListId,
            isActive: () => activeAccount.current === currentAccount,v2Removal:listIntentCandidateEnabled,
          }).resolveItemDeletion(conflict, keepItem)
          onQueued()
          recoverAfterLocalResolution(currentAccount)
        } finally {
          setWorkspaceRevision(value => value + 1)
        }
      } : undefined}
      cloudBoundLists={!displayPaused && currentAccount ? cloudBindings : offlineLists?.accountId === workspaceAccount ? offlineLists?.bindings : {}}
      onCreateCloudList={currentAccount && readyAccount === currentAccount ? addCloudList : undefined}
      onChangeCloudList={currentAccount && readyAccount === currentAccount && cloudMetadata ? async (id, action, value) => {
        if (action === 'kind' || action === 'reorder') return false
        const row = cloudMetadata.find(list => list.id === (cloudBindings[id] ?? id))
        if (!row) return false
        if(storage.scOrdinary){
          if(activeAccount.current!==currentAccount)return false
          await storage.queueLocalListChange(currentAccount,id,action,value)
          const projected=await storage.readAccountFeedLists(currentAccount)
          if(activeAccount.current!==currentAccount)return false
          setCloudMetadata(projected)
          setWorkspaceRevision(v=>v+1)
          void onQueued()
          return true
        }
        if(listIntentCandidateEnabled || action === 'symbol' && cloudListSymbolsEnabled()){
          if(!client||activeAccount.current!==currentAccount||await verifiedAccountId(client)!==currentAccount||
            activeAccount.current!==currentAccount)return false
          await storage.queueLocalListChange(currentAccount,id,action,value)
          setWorkspaceRevision(version=>version+1)
          void processListOperations(currentAccount)
          return true
        }
        if (action === 'symbol') return false
        return !!await changeCloudMetadata(row, { action: 'rename', name: value.trim() })
      } : undefined}
      cloudListBusy={cloudMutationBusy || cloudLoading}
      cloudListError={cloudMetadataError}
      cloudArchiveCount={cloudArchives?.length}
      onOpenCloudArchive={currentAccount && !displayPaused ? () => void loadCloudArchive() : undefined}
      cloudArchive={currentAccount && !displayPaused ? <PurchaseHistory snapshots={cloudArchives} emptyMessage="В облачном архиве пока нет покупок.">
        <button type="button" aria-label="Показать завершённые покупки" aria-busy={cloudArchiveBusy}
          disabled={cloudArchiveBusy} onClick={() => void loadCloudArchive()}>
          {cloudArchiveBusy ? 'Загружаем…' : 'Показать завершённые покупки'}
        </button>
        {cloudArchiveError && <p role="alert">{cloudArchiveError}</p>}
      </PurchaseHistory> : displayPaused ? <PurchaseHistory snapshots={cloudArchives}>
        {cloudArchiveError ? <p role="alert">{cloudArchiveError}</p>
          : cloudArchives === null && <p>Сохранённый архив недоступен. Подключитесь к интернету, чтобы загрузить его.</p>}
      </PurchaseHistory> : undefined}
      accountCloudLists={currentAccount && !displayPaused ? (cloudMetadata ?? []).map(row => ({ ...row, id: Object.keys(cloudBindings).find(localId => cloudBindings[localId] === row.id) ?? row.id })) : offlineLists?.accountId === workspaceAccount ? (offlineLists?.lists ?? []) : []} listOperations={activeOperations} completionNotice={completionNotice?.accountId === workspaceAccount ? completionNotice : undefined} completionError={completionError} onCompleteCloudList={currentAccount && !displayPaused ? (listId,mode,confirmedMarked,confirmedItemIds,candidateItems)=>{void completeCloudList(listId,mode,confirmedMarked,confirmedItemIds,candidateItems)} : undefined}
      accountMenu={client ? {
        open: accountDialogOpen,
        setOpen: open => { setAccountDialogOpen(open); setError(''); if (!open) setPassword('') },
        busy, name: verifiedEmail || undefined, syncState,
        onSelectLocal: enterLocalWorkspace, onOpenLinked: openLinkedWorkspace, sessionAccount, removeAuthorizedLocalCopy, syncTransferredArchive,
        hiddenAccountIds: deletion.deleted,
        checkLocalProfile: deletionApi ? async account => {
          const removed = await storage.isDeletedAccount(account)
          if (removed) { setDeletionNotice(true); void deletion.remove(account) }
          return removed
        } : undefined,
        content: profile => <>
        {workspaceAccount ? (view.status === 'account' ? <>
          {!displayPaused && syncState !== 'synced' && authStatus !== 'checking' && authStatus !== 'unavailable' && <button type="button" disabled={!syncOnline || busy} onClick={retrySync}>
            Повторить синхронизацию
          </button>}
          <div className="account-exit-actions">
            <button type="button" disabled={busy} onClick={() => void signOut()}>Выйти</button>
            {deletionApi && currentAccount && !displayPaused && <button type="button" className="danger" disabled={busy || !syncOnline}
              onClick={() => setDeleteDialogAccount(currentAccount)}>Удалить аккаунт</button>}
          </div>
        </> : <div className="account-exit-actions">
          <button type="button" disabled={busy} onClick={() => void signOut()}>Выйти</button>
        </div>) : <>
          {profile?.cloudAccountId && profile.cloudAccountId !== sessionAccount && !sessionInvalid &&
            <button type="button" disabled={busy || !controller} onClick={() => void openLinkedWorkspace(profile, undefined, undefined, true)}>Открыть сохранённый аккаунт</button>}
          {(!profile?.cloudAccountId || profile.cloudAccountId !== sessionAccount || linkedLoginRequired === profile.cloudAccountId) &&
          <form className="profile-login" onSubmit={event => void signIn(event, profile)}>
            {profile?.cloudAccountId ?
              <input type="hidden" name="username" autoComplete="username" value={profile.login ?? ''} /> : <>
              <label htmlFor="auth-email">Email</label>
              <input id="auth-email" name="username" type="email" autoComplete="username" required value={email}
                onChange={event => setEmail(event.target.value)} />
            </>}
            <label htmlFor="auth-password">Пароль</label>
            <input id="auth-password" type="password" autoComplete="current-password" required value={password}
              aria-describedby={error ? 'auth-login-error' : undefined} onChange={event => setPassword(event.target.value)} />
            {error && <><p className="profile-login-error" id="auth-login-error" role="alert">{error}</p>
              <button type="button" onClick={copyAuthDiagnostics}>Скопировать диагностику входа</button>
              {authDiagnosticsCopied && <p role="status">Диагностика скопирована без личных данных.</p>}</>}
            <div className="profile-login-actions">
              <button className="profile-login-submit" disabled={busy || !controller}>Войти</button>
              {accountEmailEnabled && <button type="button" disabled={busy}
                onClick={() => openAccountEmail('recover', profile?.cloudAccountId ? profile.login ?? '' : email)}>
                Забыли пароль?
              </button>}
            </div>
            {accountEmailEnabled && !profile?.cloudAccountId && <button className="profile-register" type="button"
              disabled={busy} onClick={() => openAccountEmail('register')}>Зарегистрироваться</button>}
            {accountEmailNotice && <p role="status">{accountEmailNotice}</p>}
          </form>}
        </>}
        </>,
      } : undefined} />
    {transferDialog}
    {currentAccount && transferError && <p role="status">{transferError}</p>}
    {currentAccount && !displayPaused && syncOnline && syncFailed && !dismissedSyncError && <section className="sync-error" aria-label="Ошибка синхронизации">
      <p role="alert">{ownRecovery === 'error' ? 'Не удалось проверить подключение к аккаунту. Повторите синхронизацию.'
        : syncError || cloudRefreshStatus || cloudArchiveError || 'Не удалось синхронизировать данные.'}</p>
      <button type="button" onClick={retrySync}>Повторить</button>
      <button type="button" onClick={() => setDismissedSyncError(true)}>Продолжить без синхронизации</button>
    </section>}
    {showLabControls && !storage.scOrdinary && client && currentAccount && <section aria-label="Облачные списки">
      <details><summary>Служебные операции облака</summary>
      <button type="button" disabled={cloudLoading || !currentAccount} onClick={() => void loadCloudMetadata()}>
        Проверить метаданные облачных списков
      </button>
      {cloudMetadataError && <p role="alert">{cloudMetadataError}</p>}
      {cloudMetadata && <section aria-label="Проверенные метаданные облачных списков">
        <h3>Списки аккаунта</h3>
        <p>Изменения доступны только при установленном серверном контракте E4. При ошибке данные не перезаписываются; сначала проверьте состояние облака.</p>
        {cloudMetadata.length === 0 ? <p>Облачных списков пока нет.</p> :
          <ul>{cloudMetadata.map(row => <li key={row.id}>
            {row.name} · версия {row.revision}
            <button type="button" disabled={cloudMutationBusy || cloudLoading} onClick={() => {
              const name = window.prompt('Новое название списка', row.name)
              if (name !== null && name.trim() && name.trim() !== row.name)
                void changeCloudMetadata(row, { action: 'rename', name: name.trim() })
            }}>Переименовать облачный список</button>
          </li>)}</ul>}
      </section>}
      </details>
      <section aria-label="Облачный архив">
        <h3>Облачный архив покупок</h3>
        <button type="button" disabled={cloudLoading || !currentAccount} onClick={() => void previewCloudCompletion()}>
          Проверить готовность облачного списка к завершению
        </button>
        {completionPreflight && <p role="status">{completionPreflight}</p>}
        <button type="button" disabled={completionBusy} onClick={() => void recoverCloudCompletions()}>
          {completionBusy ? 'Проверяем завершение…' : 'Восстановить незавершённое завершение'}
        </button>
        <button type="button" aria-label="Показать завершённые покупки" aria-busy={cloudArchiveBusy}
          disabled={cloudArchiveBusy} onClick={() => void loadCloudArchive()}>
          {cloudArchiveBusy ? 'Загружаем…' : 'Показать завершённые покупки'}
        </button>
        {cloudArchiveError && <p role="alert">{cloudArchiveError}</p>}
        {cloudArchives && <div role="status">
          {cloudArchives.length === 0 ? <p>В облачном архиве пока нет покупок.</p> :
            <ul>{cloudArchives.map(snapshot => <li key={snapshot.id}>
              <strong>{snapshot.sourceListName}</strong> — {new Date(snapshot.completedAt).toLocaleDateString('ru-RU')}
              <ul>{snapshot.items.map(item => <li key={item.ordinal}>
                {item.name}{item.quantity != null || item.unit ? ` — ${[item.quantity, item.unit].filter(value => value != null).join(' ')}` : ''}
              </li>)}</ul>
            </li>)}</ul>}
        </div>}
      </section>
      <details><summary>Привязка и синхронизация</summary>
      <p>Привязка не переносит существующие покупки. Новые изменения в привязанном списке отправляются автоматически при доступной сети.</p>
      <button type="button" disabled={cloudLoading} onClick={() => void loadCloudLists()}>
        {cloudLoading ? 'Проверяем…' : 'Загрузить мои облачные списки'}
      </button>
      {cloudLists.length > 0 && <form onSubmit={event => void bindCloudList(event)}>
        <label htmlFor="local-cloud-list">Локальный список</label>
        <select id="local-cloud-list" value={selectedLocal} disabled={cloudLoading}
          onChange={event => { setSelectedLocal(event.target.value as ListId); setSelectedRemote(''); setCloudPreview(null); setDeletionReview(null) }}>
          {lists.map(list => <option key={list.id} value={list.id}>{list.name}</option>)}
        </select>
        <label htmlFor="remote-cloud-list">Облачный список</label>
        <select id="remote-cloud-list" value={selectedRemote} disabled={cloudLoading || !!cloudBindings[selectedLocal]}
          onChange={event => setSelectedRemote(event.target.value)}>
          <option value="">Выберите список</option>
          {cloudLists.map(list => <option key={list.id} value={list.id}>{list.name}</option>)}
        </select>
        <button disabled={cloudLoading || !selectedRemote || !!cloudBindings[selectedLocal]}>Привязать</button>
      </form>}
      {cloudBindings[selectedLocal] && <button type="button" disabled={cloudLoading}
        onClick={() => void compareCloudList()}>Сравнить с облаком</button>}
      {cloudBindings[selectedLocal] && <button type="button" disabled={cloudLoading}
        onClick={() => void compareCloudDeletions()}>Проверить удаления в облаке</button>}
      {cloudPreview && <p role="status">{cloudPreview}</p>}
      {deletionReview && deletionReview.accountId === currentAccount && deletionReview.localListId === selectedLocal && deletionReview.remoteListId === cloudBindings[selectedLocal] && deletionReview.items.length > 0 && <div>
        <p>Найдены удалённые в облаке товары. Проверьте названия перед применением:</p>
        <ul>{deletionReview.items.map(item => <li key={item.id}>{item.name}</li>)}</ul>
        <button type="button" disabled={cloudLoading} onClick={() => void confirmCloudDeletions()}>Подтвердить удаление с устройства</button>
        <button type="button" disabled={cloudLoading} onClick={() => setDeletionReview(null)}>Отмена</button>
      </div>}
      {cloudPreview?.startsWith('Только просмотр:') && <button type="button" disabled={cloudLoading}
        onClick={() => void importCloudItems()}>Импортировать только новые покупки</button>}
      {cloudBindings[selectedLocal] && <button type="button" disabled={cloudLoading}
        onClick={() => void flushCloudQueue()}>Отправить подготовленные изменения</button>}
      {cloudBindings[selectedLocal] && <SiriSetup key={currentAccount + ':' + cloudBindings[selectedLocal]} cloudUrl={import.meta.env.VITE_SUPABASE_URL} client={client} accountId={currentAccount!} listId={cloudBindings[selectedLocal]} listName={cloudMetadata?.find(list => list.id === selectedLocal)?.name ?? lists.find(list => list.id === selectedLocal)?.name ?? 'Список покупок'} />}
      {lists.map(list => cloudBindings[list.id] &&
        <p key={list.id}>{list.name}: облачный список привязан (новые изменения отправляются автоматически).</p>)}
      </details>
    </section>}
  </>
}
