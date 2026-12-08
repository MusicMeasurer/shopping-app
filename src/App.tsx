import { readLocalListPreferences, saveLocalListPreferences, rememberListOrder, applyListOrder, moveLocalList } from './domain/local-list-preferences'
import type { LateOperationActions, LateReviewView } from './data/late-operation-review'
import type { Item } from './domain/shopping'
import { cloudListSymbolsEnabled, initialListSymbol } from './domain/list-symbols'
import { listIntentCandidateEnabled, type ListIntentActions, type ListIntentReviewView, type LegacyListIntentReviewView } from './data/list-intent-integration'
import { enqueueCandidateCompletion } from './data/list-intent-enqueue'
import { projectIntentReview, projectLateOperation, projectLegacyIntentReview, projectDraftCreationConflict } from './list-intent-workspace'
import { firstFreeListConflictName, listEquivalenceNameKey, type ListCreationChoice } from './data/e4-list-equivalence'
import { createSemanticActionGate } from './domain/semantic-action-gate'
import { SyncDiagnosticsControl } from './SyncDiagnosticsControl'
import { markSync, syncDiagnosticsEnabled } from './data/sync-diagnostics'
import { workspaceSemanticFeedEnabled } from './data/sync-event-runtime'
import { noticeKey, type AccountEditorDraft, type AccountSemanticState, type Acknowledgement } from './data/sync-event-state'
import { cachedFallbackList, deferListFallback, localSyncListId, lostSyncListId, applyListFallback, newerLiveSelection } from './domain/sync-notice-ui'
import { SyncContextNotice } from './SyncContextNotice'
import { PurchaseHistory } from './PurchaseHistory'
import { ArchivePriorityNotice, ListActionNotice, type ListActionMessage } from './ListActionNotice'
import { duplicatedItems, itemNameKey, type ItemNameDecision } from './domain/item-names'
import { ItemNameConflictDialog } from './ItemNameConflictDialog'
import type { ItemDeletionConflict } from './data/item-conflict'
import { automaticListDefaults, defaultListSymbol, ListSymbolPicker } from './ListSymbolPicker'
import { ListIndicators, type CloudStatus } from './ListIndicators'
import { version } from '../package.json'
import { ListHeading } from './ListHeading'
import { WorkspaceDialog } from './WorkspaceDialog'
import { scrollWorkspaceTo, workspaceScrollPosition } from './workspace-scroll'
import { WorkspaceViewport } from './WorkspaceViewport'
import { cardRevealOffset } from './domain/viewport-anchor'
import { SyncIndicatorPreview } from './SyncIndicatorPreview'
import { SyncIndicator, SyncIndicatorIcon, type DisplaySyncIndicatorState } from './SyncIndicator'
import { SyncWorkspace } from './SyncWorkspace'
import { projectSyncWork, syncOperationCount, completionItemIntents, confirmedListIntentItems, listIntentItemIndicators, itemIndicatorState, pendingListHidden, type SyncEntry, type SyncRow, type SyncReadiness } from './sync-workspace-model'
import { useListSyncIndicators } from './hooks/useListSyncIndicators'
import type { SyncWorkKind } from './data/list-sync-ledger'
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useRef, type FormEvent, type ReactNode, type TouchEvent as ReactTouchEvent } from 'react'
import { createPortal } from 'react-dom'
import { placeList, orderLists, orderArchives } from './domain/ordering'
import { createItem, lists, itemsForList, sortShoppingItems, type ItemSort, type ListId } from './domain/shopping'
import { useShopping } from './hooks/useShopping'
import type { AccountDraftList, ArchivedListRecord, ShoppingListRecord, Storage } from './data/storage'
import { itemStoreForAccount } from './data/account-item-store'
import { cloudAwareItemStore, validateCloudItem } from './data/cloud-aware-item-store'
import type { CloudArchiveCompletion } from './data/cloud-archive'
import type { CompletionMode } from './data/cloud-completion-rpc'
import { profileItemStore } from './data/profile-item-store'
import { MAX_LOCAL_PROFILES, defaultArchiveRecipient, profileName, sortProfiles } from './data/local-profiles'
import { DeleteProfileButton, ProfileBadge, ProfileMenu, ProfileTransferPreference, type ProfileSyncState } from './ProfileMenu'
import type { LocalProfile, LocalProfileRegistry } from './data/local-profiles'
export interface ListOperationStatus {
  accountId: string
  operationId?: string
  localListId: string
  name: string
  fromLocalCopy?: boolean
  mode: CompletionMode
  phase: 'queued' | 'running' | 'error'
  message?: string
  retry?: () => void
  dismiss?: () => void | Promise<void>
}

type ResolveItemDeletion = (conflict: ItemDeletionConflict, keepItem: boolean) => Promise<void>
export function App({ storage, accountId = null, cloudOffline = false, activationLocked = false, onQueued, refreshRevision = 0, headerActions, accountMenu, onCompleteCloudList, cloudBoundLists = {}, listOperations = [], completionNotice, completionError, accountCloudLists = [], onCreateCloudList, onChangeCloudList, cloudListBusy = false, cloudListError, cloudArchive, cloudArchiveCount, onOpenCloudArchive, onResolveItemDeletion, onResolveItemName, onRetryListSync, onRetryAccountSync, listIntentActions, lateOperationActions, onPrimeListOrigin, onReviewDraftCreation }: { onReviewDraftCreation?: (operationId:string)=>Promise<void>; lateOperationActions?: LateOperationActions; listIntentActions?: ListIntentActions; onPrimeListOrigin?: (id:string)=>void; onRetryAccountSync?: () => void; storage: Storage; accountId?: string | null; cloudOffline?: boolean; activationLocked?: boolean; onQueued?: () => void; refreshRevision?: number; headerActions?: ReactNode; accountMenu?: { open: boolean; setOpen: (open: boolean) => void; content: (profile: LocalProfile | undefined) => ReactNode; busy: boolean; name?: string; syncState?: ProfileSyncState; onSelectLocal: () => void; onOpenLinked: (profile: LocalProfile, previousProfileId?: string, independentSourceId?: string) => void; sessionAccount?: string | null; removeAuthorizedLocalCopy?: (profileId: string, accountId: string, discardPending: boolean) => Promise<void>; syncTransferredArchive?: (accountId: string, operationId: string) => Promise<void>; checkLocalProfile?: (account: string) => Promise<boolean>; hiddenAccountIds?: ReadonlySet<string> }; onCompleteCloudList?: (listId: ListId, mode: CompletionMode, confirmedMarked?: boolean, confirmedItemIds?: readonly string[], candidateItems?:readonly Item[]) => void; cloudBoundLists?: Record<string, string>; listOperations?: ListOperationStatus[]; completionNotice?: ListActionMessage; completionError?: string; onCreateCloudList?: (name: string, kind: 'permanent' | 'oneoff', symbol: string) => Promise<ListId | undefined>; onChangeCloudList?: (id: string, action: 'rename' | 'kind' | 'reorder' | 'symbol', value: string) => Promise<boolean>; cloudListBusy?: boolean; cloudListError?: string; cloudArchive?: ReactNode; cloudArchiveCount?: number; onOpenCloudArchive?: () => void; onResolveItemDeletion?: ResolveItemDeletion; onRetryListSync?: (id: string, kinds: readonly SyncWorkKind[], itemId?: string) => void; onResolveItemName?: (decision: ItemNameDecision) => Promise<void>; accountCloudLists?: { id: string; name: string; kind: 'permanent' | 'oneoff'; symbol?: string }[] }) {
  // Never mount a legacy guest workspace before resolving the durable cutover
  // marker. Otherwise a stale guest view could attempt writes after cutover.
  const [guestProfile, setGuestProfile] = useState<string | null | undefined>(undefined)
  const [startupError, setStartupError] = useState('')
  const [upgradeBlocked, setUpgradeBlocked] = useState(false)
  const [registry, setRegistry] = useState<LocalProfileRegistry | null>(null)
  const [localSyncRevision, setLocalSyncRevision] = useState(0)
  const [savedAccount, setSavedAccount] = useState<{
    profileId: string; id: string; revision: number; bindings: Record<string, string>; archive: CloudArchiveCompletion[] | null;
    completions: Awaited<ReturnType<Storage['readLocalCompletionView']>>
    lists: { id: string; name: string; kind: 'permanent' | 'oneoff'; symbol?: string }[]
  } | null>(null)
  const localProfile = accountId === null ? registry?.profiles.find(row => row.id === guestProfile)
    : cloudOffline ? registry?.profiles.find(row => row.cloudAccountId === accountId) : undefined
  const localProfileId = localProfile?.id
  const localProfileAccount = localProfile?.cloudAccountId
  useEffect(() => {
    const profileId = localProfileId
    const id = localProfileAccount
    if (!id || !profileId) { setSavedAccount(null); return }
    let cancelled = false
    void Promise.all([storage.readLocalListMappings(id), storage.readLocalCompletionView(id)]).then(([mappings, completion]) => {
      if (cancelled) return
      const bindings = Object.fromEntries(mappings.map(row => [row.localListId, row.remoteListId]))
      const lists = mappings.filter(row => row.metadata).sort((a, b) => a.metadata!.position - b.metadata!.position)
        .map(row => ({ id: row.localListId, name: row.metadata!.name, kind: row.metadata!.kind, symbol: row.metadata!.symbol }))
      setSavedAccount({ profileId, id, revision:refreshRevision, bindings, lists, archive: completion.snapshots, completions: completion })
    }).catch(() => { if (!cancelled) setStartupError('Не удалось открыть локальный профиль аккаунта.') })
    return () => { cancelled = true }
  }, [storage, localProfileId, localProfileAccount, localSyncRevision, refreshRevision])
  const localAccount = localProfileId && savedAccount?.profileId === localProfileId ? savedAccount : null
  const localProjection = accountId !== null && localAccount?.revision !== refreshRevision ? null : localAccount
  const [queuedMerges, setQueuedMerges] = useState<{ account: string; rows: Awaited<ReturnType<Storage['readQueuedListMerges']>> }>()
  const mergeAccount = localAccount?.id ?? accountId
  const [syncRequest, setSyncRequest] = useState<{account: string; sequence: number}>()
  const [syncCount, setSyncCount] = useState<{account: string; count: number}>()
  const reportSyncCount = useCallback((account: string, count: number) => {
    setSyncCount(current => current?.account === account && current.count === count ? current : {account,count})
  },[])
  useEffect(() => {
    if (storage.scOrdinary || !mergeAccount) return
    let current = true
    void storage.readQueuedListMerges(mergeAccount).then(rows => {
      if (current) setQueuedMerges({ account: mergeAccount, rows })
    }).catch(() => { if (current) setStartupError('Не удалось прочитать очередь объединений.') })
    return () => { current = false }
  }, [storage, mergeAccount, localSyncRevision, refreshRevision])
  const [profileActionError, setProfileActionError] = useState('')
  const [profileBusy, setProfileBusy] = useState(false)
  const [profileDeletion, setProfileDeletion] = useState<{
    id: string; name: string; archiveCount: number; hasMarked: boolean; cloudAccountId: string | null; authorized: boolean; pending: boolean
  } | null>(null)
  const [archiveTarget, setArchiveTarget] = useState('')
  const [keepArchive, setKeepArchive] = useState(false)
  const [profileRename, setProfileRename] = useState<string | null>(null)
  const [localMenuOpen, setLocalMenuOpen] = useState(false)
  const menuOpen = accountMenu?.open ?? localMenuOpen
  const setMenuOpen = accountMenu?.setOpen ?? setLocalMenuOpen
  const [showAllProfiles, setShowAllProfiles] = useState(false)
  const [menuError, setMenuError] = useState('')
  const [reservedSources, setReservedSources] = useState<string[]>([])
  useEffect(() => {
    if (!menuOpen) setShowAllProfiles(false)
    if (!menuOpen && accountId === null) return
    let current = true
    void Promise.all([storage.readLocalProfiles(), storage.readReservedProfileSources()]).then(([next, reserved]) => {
      if (current) { setRegistry(next); setReservedSources(reserved) }
    }).catch(() => { if (current) setMenuError('Не удалось обновить список профилей.') })
    return () => { current = false }
  }, [storage, menuOpen, accountId])

  useEffect(() => {
    if (accountId !== null) return
    let cancelled = false
    setGuestProfile(undefined)
    setUpgradeBlocked(false)
    const unsubscribe = storage.subscribeUpgradeBlocked(() => {
      if (!cancelled) setUpgradeBlocked(true)
    })
    void (async () => {
      // IndexedDB v10 upgrades only after older open connections have closed.
      // Never activate cutover while an older build can still write legacy data.
      const existing = await storage.readGuestCutoverOwner()
      if (!existing) {
        await storage.migrateLegacyGuestToProfile()
        await storage.markGuestCutoverReady()
      }
      return Promise.all([storage.readGuestCutoverOwner(), storage.readLocalProfiles()])
    })().then(([id, profiles]) => {
      if (cancelled) return
      if (id && (!profiles || !profiles.profiles.some(p => p.id === id))) throw new Error('Cutover profile missing')
      setRegistry(profiles)
      const active = profiles?.profiles.find(p => p.id === profiles.activeProfileId)
      setGuestProfile(id ? (active?.id ?? id) : null)
    }).catch(() => {
      if (!cancelled) setStartupError('Не удалось определить хранилище покупок. Изменения заблокированы.')
    })
    return () => { cancelled = true; unsubscribe() }
  }, [storage, accountId])
  async function createGuestProfile() {
    if (profileBusy || accountMenu?.busy || !registry || cloudOffline ||
        (accountId === null && !guestProfile)) return
    setProfileBusy(true)
    try {
      const next = await storage.createLocalProfile(crypto.randomUUID(), Date.now())
      setRegistry(next)
      setGuestProfile(next.activeProfileId)
      closeMenu()
      const created = next.profiles.find(row => row.id === next.activeProfileId)
      if (created) setProfileRename(profileName(created, next.profiles.indexOf(created)))
      setStartupError('')
    } catch (error) { setProfileActionError(error instanceof Error ? error.message : 'Не удалось создать локальный профиль.') }
    finally { setProfileBusy(false) }
  }
  function closeProfileName() {
    setProfileRename(null)
    if (accountId !== null) accountMenu?.onSelectLocal()
  }
  async function selectGuestProfile(row: LocalProfile) {
    if (profileBusy || accountMenu?.busy || !registry) return
    if (row.cloudAccountId && accountMenu?.checkLocalProfile) {
      setProfileBusy(true)
      try {
        if (await accountMenu.checkLocalProfile(row.cloudAccountId)) return
      } catch {
        setProfileActionError('Не удалось проверить профиль. Повторите открытие.')
        return
      } finally { setProfileBusy(false) }
    }
    setProfileBusy(true)
    try {
      // Capture the source before the linked row changes the durable selection.
      // A stale local registry must not offer a different profile for transfer.
      const source = accountId === null && row.cloudAccountId && guestProfile === registry.activeProfileId
        ? registry.profiles.find(p => p.id === guestProfile && !p.cloudAccountId) : undefined
      const next = await storage.switchLocalProfile(row.id, source?.id)
      setRegistry(next)
      setGuestProfile(next.activeProfileId)
      closeMenu()
      if (row.cloudAccountId && accountMenu) accountMenu.onOpenLinked(row, guestProfile ?? undefined, source?.id)
      else accountMenu?.onSelectLocal()
    } catch { setProfileActionError('Не удалось переключить локальный профиль.') }
    finally { setProfileBusy(false) }
  }
  const localChangesQueued = useCallback(() => { storage.listSyncLedger.changed(); setLocalSyncRevision(revision => revision + 1); onQueued?.() }, [storage,onQueued])
  function closeProfileDeletion() {
    setProfileDeletion(null)
    setArchiveTarget('')
    setKeepArchive(false)
    setProfileActionError('')
  }
  async function confirmProfileDeletion(id: string, choice?: Parameters<Storage['deleteLocalProfile']>[2], linked?: { accountId: string; discardPending: boolean; authorized: boolean }) {
    setProfileActionError('')
    setProfileBusy(true)
    try {
      if (linked) {
        const authorized = linked.accountId === accountId || linked.accountId === accountMenu?.sessionAccount
        if (authorized !== linked.authorized) throw new Error('Profile deletion target changed')
        if (authorized) {
          if (!accountMenu?.removeAuthorizedLocalCopy) throw new Error('Profile deletion target changed')
          closeProfileDeletion()
          await accountMenu.removeAuthorizedLocalCopy(id, linked.accountId, linked.discardPending)
          return
        }
      }
      const next = await storage.deleteLocalProfile(id, id, choice, linked)
      setRegistry(next)
      if (accountId === null) setGuestProfile(next.activeProfileId)
      localChangesQueued()
      // The exact archive batch is already durable. Never request a general
      // Push for this explicit transfer (including from local mode).
      if (choice?.target && choice.target !== 'new' && choice.target.accountId && choice.archiveOperationId)
        void accountMenu?.syncTransferredArchive?.(choice.target.accountId, choice.archiveOperationId)
      closeProfileDeletion()
      if (accountId === null && id === guestProfile) closeMenu()
    } catch (error) {
      setProfileActionError(error instanceof Error && error.message.includes('unsynced operations')
        ? 'Появились несинхронизированные изменения. Отмените удаление и откройте диалог снова.'
        : error instanceof Error && error.message.includes('changed')
          ? 'Данные изменились. Отмените удаление и откройте диалог снова.'
          : 'Не удалось удалить профиль. Данные сохранены.')
    } finally { setProfileBusy(false) }
  }
  async function removeGuestProfile(id: string, linked: boolean) {
    if (profileBusy || accountMenu?.busy || !registry || (accountId === null && !guestProfile)) return
    const source = registry.profiles.find(row => row.id === id)
    if (!source || !!source.cloudAccountId !== linked) return
    setProfileActionError('')
    setProfileBusy(true)
    try {
      const { registry: latest, archiveCount, hasMarked } = await storage.readLocalProfileDeletion(id)
      const current = latest.profiles.find(row => row.id === id)
      if (!current || current.cloudAccountId !== source.cloudAccountId) throw new Error('Profile changed')
      const cloudAccountId = current.cloudAccountId
      const authorized = !!cloudAccountId && (cloudAccountId === accountId || cloudAccountId === accountMenu?.sessionAccount)
      if (authorized && !accountMenu?.removeAuthorizedLocalCopy) throw new Error('Profile changed')
      const pending = !!cloudAccountId && (await storage.hasAccountSyncWork(cloudAccountId) ||
        (await storage.readProfilePending(id)).length > 0)
      setRegistry(latest)
      const targets = latest.profiles.filter(row => row.id !== id && !reservedSources.includes(row.id) &&
        !(row.cloudAccountId && accountMenu?.hiddenAccountIds?.has(row.cloudAccountId)))
      setArchiveTarget(defaultArchiveRecipient(targets, latest.activeProfileId, accountId)?.id ?? '')
      setKeepArchive(false)
      setProfileDeletion({ id, name: profileName(current, latest.profiles.indexOf(current)), archiveCount, hasMarked, cloudAccountId, authorized, pending })
    } catch {
      setProfileActionError('Не удалось проверить данные профиля.')
    } finally { setProfileBusy(false) }
  }
  async function changeSavedAccountList(id: string, action: 'rename' | 'kind' | 'reorder' | 'symbol', value: string) {
    if (!localAccount) return false
    await storage.queueLocalListChange(localAccount.id, id, action, value)
    localChangesQueued()
    return true
  }
  const [pendingProfiles, setPendingProfiles] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    if (!registry) return
    let cancelled = false
    const linked = registry.profiles.filter(row => row.cloudAccountId)
    void Promise.all(linked.map(async row => {
      const pending = await storage.hasAccountSyncWork(row.cloudAccountId!)
      return pending ? row.id : null
    })).then(rows => {
      if (!cancelled) setPendingProfiles(new Set(rows.filter(id => id !== null)))
    }).catch(() => { if (!cancelled) setMenuError('Не удалось проверить состояние синхронизации профилей.') })
    return () => { cancelled = true }
  }, [registry, accountId, accountMenu?.sessionAccount, storage, refreshRevision, menuOpen, localSyncRevision])
  if (accountId === null && startupError) return <main><p role="alert">{startupError}</p><button type="button" onClick={() => window.location.reload()}>Повторить открытие</button></main>
  if (accountId === null && guestProfile === undefined && upgradeBlocked) return <main><p role="alert">Другая открытая вкладка использует старую версию покупок и не даёт безопасно обновить хранилище. Закройте другие вкладки приложения, затем повторите открытие. Ваши покупки не удалены.</p><button type="button" onClick={() => window.location.reload()}>Повторить открытие</button></main>
  if (accountId === null && guestProfile === undefined) return <main><p role="status">Открываем сохранённые покупки…</p></main>
  const profile = registry?.profiles.find(row => row.id === guestProfile)
  const name = accountId ? (accountMenu?.name || registry?.profiles.find(p => p.cloudAccountId === accountId)?.login || 'Аккаунт') :
    profile ? profileName(profile, registry!.profiles.indexOf(profile)) : 'Мои покупки'
  const hiddenProfile = (row: LocalProfile) => !!row.cloudAccountId && !!accountMenu?.hiddenAccountIds?.has(row.cloudAccountId)
  if (profile && hiddenProfile(profile)) return <main><p role="status">Убираем данные удалённого аккаунта с устройства…</p></main>
  const mode = accountId ? (cloudOffline ? 'offline' : 'cloud') : profile?.cloudAccountId ? 'linked' : 'local'
  const otherProfiles = sortProfiles(registry?.profiles ?? []).filter(row => (accountId !== null ? row.cloudAccountId !== accountId
    : row.id !== guestProfile || (!!row.cloudAccountId && !!accountMenu?.sessionAccount)) && !reservedSources.includes(row.id) && !hiddenProfile(row))
  const actionsBusy = profileBusy || accountMenu?.busy
  function closeMenu() {
    setMenuOpen(false)
    setMenuError('')
    setProfileActionError('')
  }
  const displayedProfile = accountId ? registry?.profiles.find(row => row.cloudAccountId === accountId) : profile
  const canDeleteProfile = (row: LocalProfile) => !row.cloudAccountId ||
    (row.cloudAccountId !== accountId && row.cloudAccountId !== accountMenu?.sessionAccount) ||
    !!accountMenu?.removeAuthorizedLocalCopy
  const deleteProfileButton = (id: string, label: string, linked: boolean) =>
    <DeleteProfileButton name={label} disabled={actionsBusy}
      onDelete={() => void removeGuestProfile(id, linked)} />
  const profileMenu = <ProfileMenu name={name} mode={mode} open={menuOpen}
    syncState={accountMenu?.syncState ?? (profile && pendingProfiles.has(profile.id) ? 'waiting' : mode === 'offline' ? 'offline' : 'local')}
    onToggle={() => menuOpen ? closeMenu() : setMenuOpen(true)} onClose={closeMenu}
    deleteCurrent={displayedProfile && canDeleteProfile(displayedProfile) ? deleteProfileButton(displayedProfile.id, name, !!displayedProfile.cloudAccountId) : undefined}
    onRename={mode === 'local' && profile && !actionsBusy ? () => {
      setProfileActionError('')
      setProfileRename(name)
    } : undefined}>
    {mergeAccount && <button type="button" onClick={() => {
      closeMenu(); setSyncRequest(current => ({account:mergeAccount,sequence:(current?.sequence ?? 0)+1}))
    }}>Синхронизация{syncCount?.account === mergeAccount && syncCount.count > 0 ? ` (${syncCount.count})` : ''}</button>}
    {accountMenu?.content(profile)}
    {accountMenu && accountId === null && profile && !profile.cloudAccountId &&
      <ProfileTransferPreference checked={!!profile.skipTransferPrompt} disabled={actionsBusy}
        onChange={skipped => {
          const displayPreference = (value: boolean) => setRegistry(current => current && ({
            ...current,
            profiles: current.profiles.map(row => row.id === profile.id ? { ...row, skipTransferPrompt: value } : row),
          }))
          displayPreference(skipped)
          setProfileBusy(true)
          setProfileActionError('')
          void storage.setProfileTransferPromptSkipped(profile.id, skipped).then(setRegistry).catch(() => {
            displayPreference(!!profile.skipTransferPrompt)
            setProfileActionError('Не удалось сохранить настройку синхронизации.')
          }).finally(() => setProfileBusy(false))
        }}>Не спрашивать о синхронизации этого профиля</ProfileTransferPreference>}
    {registry && (guestProfile || accountId !== null) && <div className="profile-switcher" role="group" aria-label="Локальные профили">
      {otherProfiles.length > 0 && <div className="profile-options" tabIndex={showAllProfiles ? 0 : undefined}>
        {(showAllProfiles ? otherProfiles : otherProfiles.slice(0, 2)).map(row => {
          const label = profileName(row, registry.profiles.indexOf(row))
          return <div className="profile-option" key={row.id}>
            <button type="button" disabled={actionsBusy} onClick={() => { setProfileActionError(''); void selectGuestProfile(row) }}>
              <ProfileBadge mode={row.cloudAccountId ? 'linked' : 'local'} compact={!!row.cloudAccountId} />
              <span>{label}</span>
            </button>
            {canDeleteProfile(row) && deleteProfileButton(row.id, label, !!row.cloudAccountId)}
          </div>
        })}
      </div>}
      {otherProfiles.length > 2 && <button type="button" aria-expanded={showAllProfiles}
        onClick={() => setShowAllProfiles(value => !value)}>{showAllProfiles ? 'Свернуть' : 'Ещё'}</button>}
      {!cloudOffline && <>
        <button type="button" disabled={actionsBusy || registry.profiles.length >= MAX_LOCAL_PROFILES}
          onClick={() => { setProfileActionError(''); void createGuestProfile() }}>Добавить профиль</button>
        {registry.profiles.length >= MAX_LOCAL_PROFILES && <p>Достигнут лимит в {MAX_LOCAL_PROFILES} профилей на устройстве.</p>}
      </>}
    </div>}
    {menuError && <p role="alert">{menuError}</p>}
    {profileRename === null && !profileDeletion && profileActionError && <p role="alert">{profileActionError}</p>}
  </ProfileMenu>
  const renameDialog = <>
    {profileRename !== null && guestProfile && <WorkspaceDialog label="Имя локального профиля" className="e4-editor profile-name-dialog"
      onDismiss={() => { if (!profileBusy) closeProfileName() }}>
      <form onSubmit={event => { event.preventDefault(); setProfileBusy(true); void storage.renameLocalProfile(guestProfile, profileRename).then(next => { setRegistry(next); closeProfileName(); setProfileActionError('') }).catch(error => setProfileActionError(error instanceof Error ? error.message : 'Не удалось изменить имя.')).finally(() => setProfileBusy(false)) }}>
        <h2>Имя локального профиля</h2>
        <label htmlFor="profile-name">Имя профиля</label>
        <div className="rename-input">
          <input id="profile-name" autoFocus maxLength={120} value={profileRename} disabled={profileBusy}
            onChange={event => setProfileRename(event.target.value)} />
          <button type="button" aria-label="Очистить имя профиля" disabled={profileBusy || !profileRename}
            onClick={event => {
              setProfileRename('')
              event.currentTarget.form?.querySelector('input')?.focus()
            }}>🧹</button>
        </div>
        {profileActionError && <p role="alert">{profileActionError}</p>}
        <div className="dialog-buttons">
          <button type="button" disabled={profileBusy} onClick={closeProfileName}>Отмена</button>
          <button type="submit" disabled={profileBusy || !profileRename.trim()}>Сохранить имя</button>
        </div>
      </form>
    </WorkspaceDialog>}
  </>
  const archiveTargets = profileDeletion
    ? (registry?.profiles ?? []).filter(row => row.id !== profileDeletion.id && !reservedSources.includes(row.id) && !hiddenProfile(row))
    : []
  const selectedTarget = archiveTargets.find(row => row.id === archiveTarget)
  return <>
    {renameDialog}
    {profileDeletion && <WorkspaceDialog label="Удаление профиля" className="e4-editor profile-delete-dialog"
      onDismiss={() => { if (!profileBusy) closeProfileDeletion() }}>
      <h2>Удалить профиль «{profileDeletion.name}»?</h2>
      <p>{profileDeletion.cloudAccountId
        ? profileDeletion.authorized
          ? 'Все списки и история покупок будут удалены с этого устройства. Для безвозвратного удаления аккаунта необходимо воспользоваться кнопкой «Удалить аккаунт»'
          : 'Все списки и история покупок будут удалены с этого устройства. Для безвозвратного удаления аккаунта необходимо авторизоваться'
        : keepArchive && selectedTarget
          ? 'Все списки будут безвозвратно удалены. История покупок будет сохранена в профиле ' + profileName(selectedTarget, registry!.profiles.indexOf(selectedTarget))
          : 'Все списки и история покупок будут безвозвратно удалены.'}</p>
      {profileDeletion.cloudAccountId && profileDeletion.pending && <p>Несинхронизированные изменения будут безвозвратно потеряны</p>}
      {!profileDeletion.cloudAccountId && profileDeletion.hasMarked && <p>В списках есть отмеченные покупки. Чтобы сохранить их в истории, отмените удаление и сначала завершите отмеченные покупки.</p>}
      {!profileDeletion.cloudAccountId && profileDeletion.archiveCount > 0 && <>
        <ProfileTransferPreference checked={!keepArchive} disabled={profileBusy}
          onChange={() => setKeepArchive(false)}>Удалить архив</ProfileTransferPreference>
        <ProfileTransferPreference checked={keepArchive} disabled={profileBusy || !archiveTargets.length}
          onChange={() => {
            setKeepArchive(true)
            if (!selectedTarget && registry)
              setArchiveTarget(defaultArchiveRecipient(archiveTargets, registry.activeProfileId, accountId)?.id ?? '')
          }}>Сохранить архив</ProfileTransferPreference>
        {keepArchive && <>
          <label htmlFor="purchase-archive-target">Куда перенести архив покупок</label>
          <select id="purchase-archive-target" value={archiveTarget} disabled={profileBusy}
            onChange={event => setArchiveTarget(event.target.value)}>
            <option value="" disabled>Выберите профиль</option>
            {archiveTargets.map(row => <option key={row.id} value={row.id}>
              {profileName(row, registry!.profiles.indexOf(row))}{row.cloudAccountId ? ' (локальная копия облака)' : ''}
            </option>)}
          </select>
          {selectedTarget?.cloudAccountId && <p>История сохранится в локальной очереди. При действующей сессии и доступной сети отправим её сразу, иначе — при следующей синхронизации профиля.</p>}
        </>}
      </>}
      {profileActionError && <p role="alert">{profileActionError}</p>}
      <div className="dialog-buttons profile-delete-actions">
        <button type="button" autoFocus disabled={profileBusy} onClick={closeProfileDeletion}>Отмена</button>
        <button type="button" className="danger" disabled={profileBusy || (keepArchive && !selectedTarget)}
          onClick={() => {
            if (keepArchive && !selectedTarget) return
            if (profileDeletion.cloudAccountId) {
              void confirmProfileDeletion(profileDeletion.id, undefined, {
                accountId: profileDeletion.cloudAccountId, discardPending: profileDeletion.pending, authorized: profileDeletion.authorized,
              })
            } else void confirmProfileDeletion(profileDeletion.id, {
              archiveCount: profileDeletion.archiveCount, hasMarked: profileDeletion.hasMarked,
              ...(keepArchive && selectedTarget ? { target: { id: selectedTarget.id, accountId: selectedTarget.cloudAccountId },
                ...(selectedTarget.cloudAccountId ? { archiveOperationId: crypto.randomUUID() } : {}) } : {}),
            })
          }}>Удалить</button>
      </div>
    </WorkspaceDialog>}
    {(!registry?.profiles.find(row => row.id === guestProfile)?.cloudAccountId || accountId !== null || localAccount) && <ShoppingWorkspace key={accountId ?? guestProfile ?? 'legacy-guest'} storage={storage} accountId={accountId ?? localAccount?.id ?? null} cloudStatus={
      accountId !== null ? (cloudOffline ? 'paused' : 'connected') : localAccount ? 'signed-out' : undefined
    } activationLocked={activationLocked} onReviewDraftCreation={localAccount?undefined:onReviewDraftCreation} lateOperationActions={localAccount?undefined:lateOperationActions} onPrimeListOrigin={localAccount?undefined:onPrimeListOrigin} listIntentActions={localAccount?undefined:listIntentActions} queuedMerges={queuedMerges?.account === mergeAccount ? queuedMerges?.rows : undefined} localCompletions={localAccount?.completions.operations} onCompleteCloudList={onCompleteCloudList} cloudBoundLists={localProjection?.bindings ?? cloudBoundLists} listOperations={listOperations} completionNotice={completionNotice} completionError={completionError} accountCloudLists={localProjection?.lists ?? accountCloudLists} onCreateCloudList={onCreateCloudList} onResolveItemDeletion={onResolveItemDeletion} onResolveItemName={onResolveItemName} onRetryListSync={localAccount ? undefined : onRetryListSync} onChangeCloudList={localAccount ? changeSavedAccountList : onChangeCloudList} cloudListBusy={cloudListBusy} cloudListError={cloudListError} guestProfileId={accountId === null ? (guestProfile ?? null) : null} onQueued={localAccount ? localChangesQueued : onQueued} refreshRevision={refreshRevision + localSyncRevision} headerActions={<>{headerActions}{profileMenu}</>} onOpenProfileMenu={() => setMenuOpen(true)} syncRequest={syncRequest?.account === mergeAccount ? syncRequest.sequence : undefined} onSyncCount={reportSyncCount} profileSyncState={accountMenu?.syncState} onRetryAccountSync={accountId === null ? undefined : onRetryAccountSync} cloudArchive={localAccount ? <PurchaseHistory snapshots={localAccount.archive} actions={snapshot => {
      const request = snapshot.pending && localAccount.completions.unsent.find(row => row.operationId === snapshot.id)
      return request ? <button type="button" disabled={activationLocked} onClick={() => {
        if (activationLocked) return
        void storage.cancelUnsentAccountCompletion(request).then(localChangesQueued)
          .catch(() => setProfileActionError('Не удалось отменить операцию со списком.'))
      }}>Отменить операцию</button> : null
    }}>
      {localAccount.archive === null && <p>Архив ещё не сохранён на этом устройстве. Войдите в аккаунт, чтобы загрузить его.</p>}
    </PurchaseHistory> : cloudArchive} cloudArchiveCount={localAccount ? localAccount.archive?.length : cloudArchiveCount} onOpenCloudArchive={localAccount ? undefined : onOpenCloudArchive} />}
  </>
}

function ShoppingWorkspace({ storage, accountId, cloudStatus, activationLocked = false, guestProfileId, onQueued, refreshRevision, headerActions, onCompleteCloudList, cloudBoundLists, listOperations, completionNotice, completionError, accountCloudLists, onCreateCloudList, onChangeCloudList, cloudListBusy, cloudListError, onOpenProfileMenu, cloudArchive, cloudArchiveCount, onOpenCloudArchive, onResolveItemDeletion, onResolveItemName, onRetryListSync, localCompletions, queuedMerges = [], syncRequest, onSyncCount, profileSyncState, onRetryAccountSync, listIntentActions, lateOperationActions, onPrimeListOrigin, onReviewDraftCreation }: { onReviewDraftCreation?: (operationId:string)=>Promise<void>; lateOperationActions?: LateOperationActions; listIntentActions?: ListIntentActions; onPrimeListOrigin?: (id:string)=>void; syncRequest?: number; onSyncCount: (account: string, count: number) => void; profileSyncState?: ProfileSyncState; onRetryAccountSync?: () => void; queuedMerges?: Awaited<ReturnType<Storage['readQueuedListMerges']>>; localCompletions?: Awaited<ReturnType<Storage['readLocalCompletionView']>>['operations']; storage: Storage; accountId: string | null; cloudStatus?: CloudStatus; activationLocked?: boolean; guestProfileId: string | null; onQueued?: () => void; refreshRevision: number; headerActions?: ReactNode; onCompleteCloudList?: (listId: ListId, mode: CompletionMode, confirmedMarked?: boolean, confirmedItemIds?: readonly string[], candidateItems?:readonly Item[]) => void; cloudBoundLists: Record<string, string>; listOperations: ListOperationStatus[]; completionNotice?: ListActionMessage; completionError?: string; onCreateCloudList?: (name: string, kind: 'permanent' | 'oneoff', symbol: string) => Promise<ListId | undefined>; onChangeCloudList?: (id: string, action: 'rename' | 'kind' | 'reorder' | 'symbol', value: string) => Promise<boolean>; cloudListBusy?: boolean; cloudListError?: string; onOpenProfileMenu: () => void; cloudArchive?: ReactNode; cloudArchiveCount?: number; onOpenCloudArchive?: () => void; onResolveItemDeletion?: ResolveItemDeletion; onRetryListSync?: (id: string, kinds: readonly SyncWorkKind[], itemId?: string) => void; onResolveItemName?: (decision: ItemNameDecision) => Promise<void>; accountCloudLists: { id: string; name: string; kind: 'permanent' | 'oneoff'; symbol?: string }[] }) {
  const workspaceKey = 'shopping-workspace:' + (accountId ?? guestProfileId ?? 'guest')
  const cardSizeKey = workspaceKey + ':card-size'
  const [cardSize, setCardSize] = useState<'large' | 'standard'>(() => {
    try { return (localStorage.getItem(cardSizeKey) ?? localStorage.getItem('shopping-card-size')) === 'standard' ? 'standard' : 'large' } catch { return 'large' }
  })
  const [contentSize, setContentSize] = useState<'large' | 'standard'>(() => {
    try { return localStorage.getItem('shopping-content-size') === 'standard' ? 'standard' : 'large' } catch { return 'large' }
  })
  const [showPendingElements, setShowPendingElements] = useState(() => { try { return localStorage.getItem('shopping-show-pending-elements') === 'true' } catch { return false } })
  const [draftShowPending, setDraftShowPending] = useState(showPendingElements)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsKeyboardFocus, setSettingsKeyboardFocus] = useState(false)
  const [draftCardSize, setDraftCardSize] = useState(cardSize)
  const [draftContentSize, setDraftContentSize] = useState(contentSize)
  function openSettings(fromKeyboard: boolean) {
    setSettingsKeyboardFocus(fromKeyboard)
    setDraftCardSize(cardSize)
    setDraftContentSize(contentSize)
    setDraftShowPending(showPendingElements)
    setSettingsOpen(true)
  }
  function chooseCardSize(value: 'large' | 'standard') {
    setCardSize(value)
    try { localStorage.setItem(cardSizeKey, value) } catch { /* storage disabled */ }
  }
  function chooseContentSize(value: 'large' | 'standard') {
    setContentSize(value)
    try { localStorage.setItem('shopping-content-size', value) } catch { /* storage disabled */ }
  }
  const [active, setActive] = useState<ListId>(() => { try { return localStorage.getItem(workspaceKey + ':list') ?? 'groceries' } catch { return 'groceries' } })
  const explicitSelection = useRef({id:'',revision:0})
  const latestActive = useRef(active)
  latestActive.current = active
  function selectExplicitList(id: ListId) {
    explicitSelection.current = {id,revision:explicitSelection.current.revision+1}
    // Record the choice at event time, even before React commits it.
    latestActive.current = id
    markSync('selection-manual','ok',{count:explicitSelection.current.revision})
    setActive(id)
  }
  const [localLists, setLocalLists] = useState<ShoppingListRecord[] | null>(null)
  const [localNotice, setLocalNotice] = useState<ListActionMessage>()
  const notice = accountId === null ? localNotice : completionNotice
  const [listError, setListError] = useState<string | null>(null)
  const [editListSymbol, setEditListSymbol] = useState(defaultListSymbol)
  const [symbolOnly, setSymbolOnly] = useState(false)
  const [savingList, setSavingList] = useState(false)
  const listSaveInFlight = useRef(false)
  const renameInput = useRef<HTMLInputElement>(null)
  const [accountSymbols, setAccountSymbols] = useState<Record<string, string>>({})
  const [listPreferences, setListPreferences] = useState(() => readLocalListPreferences(workspaceKey))
  useEffect(() => { saveLocalListPreferences(workspaceKey, listPreferences) }, [workspaceKey, listPreferences])
  useEffect(() => {
    if (!accountId) return
    let cancelled = false
    void storage.readLocalListMappings(accountId).then(rows => {
      if (!cancelled) {
        setListPreferences(previous => {
          const sorts = { ...previous.sorts }
          let changed = false
          for (const row of rows) if (sorts[row.localListId] === undefined) {
            sorts[row.localListId] = row.metadata?.sortMode ?? 'recent'
            changed = true
          }
          return changed ? { ...previous, sorts } : previous
        })
        setAccountSymbols(Object.fromEntries(rows
        .filter(row => row.metadata || row.symbol)
        .map(row => [row.localListId, row.metadata?.symbol ?? row.symbol ?? (cloudListSymbolsEnabled() ? initialListSymbol(row.metadata?.name ?? '') : defaultListSymbol)])))
      }
    }).catch(() => { if (!cancelled) setListError('Не удалось загрузить настройки списков.') })
    return () => { cancelled = true }
  }, [storage, accountId, cloudBoundLists, refreshRevision])
  const [creatingList, setCreatingList] = useState(false)
  const creatingNewList = useRef(false)
  const editingDraftOperation = useRef<string | undefined>(undefined)
  const [changingList, setChangingList] = useState(false)
  const [archives, setArchives] = useState<ArchivedListRecord[]>([])
  const [showArchive, setShowArchive] = useState(() => { try { return accountId !== null && localStorage.getItem(workspaceKey + ':archive') === 'true' } catch { return false } })
  useEffect(() => {
    try { localStorage.setItem(workspaceKey + ':list', active); localStorage.setItem(workspaceKey + ':archive', String(showArchive)) }
    catch { /* persistence unavailable */ }
  }, [workspaceKey, active, showArchive])
  useEffect(() => {
    if (showArchive && cloudArchiveCount === undefined) onOpenCloudArchive?.()
  // Restore once when this account workspace mounts.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const [menuTarget, setMenuTarget] = useState<{ id: ListId; source: 'card' | 'heading' | 'completion' } | null>(null)
  const [menuPosition, setMenuPosition] = useState({top:0,left:0})
  const [renaming, setRenaming] = useState<ListId | null>(null)
  const [renameName, setRenameName] = useState('')
  const listRail = useRef<HTMLElement>(null)
  // One intent per actual selected ID, not per render, feed or card layout.
  const selectionReveal = useRef({ id: active, pending: true })
  const archivedRail = useRef<{ id: ListId; left: number } | null>(null)
  const railTouch = useRef<{ x:number; y:number } | null>(null)
  function cancelSelectionReveal() {
    if (selectionReveal.current.id === latestActive.current)
      selectionReveal.current.pending = false
  }
  function revealClippedCard(rail: HTMLElement, id: ListId) {
    const card = Array.from(rail.querySelectorAll<HTMLElement>('[data-list-id]'))
      .find(node => node.dataset.listId === id)
    if (!card || !rail.clientWidth || !card.getClientRects().length) return false
    const rect = card.getBoundingClientRect()
    const left = rail.getBoundingClientRect().left + rail.clientLeft
    const target = cardRevealOffset(rect, {left,right:left + rail.clientWidth},
      rail.scrollLeft, rail.scrollWidth - rail.clientWidth)
    if (target !== undefined) rail.scrollTo({left:target,behavior:'instant'})
    return true
  }
  const [revealCard, setRevealCard] = useState<{ id: ListId; previousLeft?: number } | null>(null)
  const movingCard = useRef(false)
  const [renameReveal, setRenameReveal] = useState<{ id: ListId; selectionRevision: number }>()
  useLayoutEffect(() => {
    if (!renameReveal || renaming) return
    const target = renameReveal
    const rail = listRail.current
    if (!rail) { setRenameReveal(undefined); return }
    // Native dialog close may restore focus and scroll after React commits.
    // Wait for that layout, then repair only an actually clipped active card.
    const frame = requestAnimationFrame(() => {
      if (latestActive.current === target.id && explicitSelection.current.revision === target.selectionRevision) {
        revealClippedCard(rail, target.id)
      }
      setRenameReveal(undefined)
    })
    return () => cancelAnimationFrame(frame)
  }, [renameReveal, renaming])
  useLayoutEffect(() => {
    const rail = listRail.current
    if (!revealCard || !rail) return
    if (revealCard.id !== latestActive.current) { setRevealCard(null); return }
    const tile = Array.from(rail.querySelectorAll<HTMLElement>('[data-list-id]'))
      .find(element => element.dataset.listId === revealCard.id)
    if (!tile) return
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const left = tile.getBoundingClientRect().left
    const delta = revealCard.previousLeft === undefined ? 0 : revealCard.previousLeft - left
    if (delta && !reducedMotion) tile.animate([{ transform: `translateX(${delta}px)` }, { transform: 'none' }], {
      duration: 200, easing: 'ease-out',
    })
    rail.scrollTo({
      left: rail.scrollLeft + left - rail.getBoundingClientRect().left - rail.clientLeft,
      behavior: reducedMotion || revealCard.previousLeft === undefined ? 'instant' : 'smooth',
    })
    setRevealCard(null)
  }, [revealCard, cardSize, localLists, accountCloudLists])
  const swipe = useRef<{x:number,y:number}|null>(null)
  useEffect(() => {
    if (accountId !== null) return
    let cancelled = false
    void Promise.all([guestProfileId ? storage.readProfileLists(guestProfileId) : storage.readLists(), guestProfileId ? storage.readProfileArchives(guestProfileId) : storage.readArchives()]).then(([rows, snapshots]) => {
      if (!cancelled) {
        setLocalLists(orderLists(rows))
        setArchives(orderArchives(snapshots))
      }
    }).catch(error => {
      if (!cancelled) setListError(error instanceof Error ? error.message : 'Не удалось загрузить списки')
    })
    return () => { cancelled = true }
  }, [storage, accountId, guestProfileId, refreshRevision])
  async function updateLocalList(listId: string, value: string | null, symbol?: string) {
    if (accountId !== null || changingList) return false
    setChangingList(true)
    try {
      if (guestProfileId) await storage.renameProfileList(guestProfileId, listId, value, symbol)
      else await storage.renameList(listId, value, symbol)
      // IndexedDB returns key order, not the user-defined list positions.
      // Metadata edits must preserve the same ordering as initial load.
      setLocalLists(orderLists(guestProfileId ? await storage.readProfileLists(guestProfileId) : await storage.readLists()))
      setListError(null)
      return true
    } catch (error) {
      setListError(error instanceof Error ? error.message : 'Не удалось изменить список')
      return false
    }
    finally { setChangingList(false) }
  }
  async function changeList(action: 'rename' | 'symbol', id: ListId, value: string) {
    if (accountId === null) return action === 'symbol' ? updateLocalList(id, null, value) : updateLocalList(id, value)
    return await onChangeCloudList?.(id, action, value) ?? false
  }

  const [drafts, setDrafts] = useState<AccountDraftList[]>([])
  const [draftsRead, setDraftsRead] = useState<{revision:number; draft:number}>()
  const [draftRevision, setDraftRevision] = useState(0)
  const [draftRename, setDraftRename] = useState<AccountDraftList>()
  const [draftName, setDraftName] = useState('')
  const localCopy = !!localCompletions
  function refreshDrafts() {
    setDraftRevision(value => value + 1)
    onQueued?.()
  }
  useEffect(() => {
    if (!accountId) return
    let cancelled = false
    void storage.readAccountDraftLists(accountId).then(rows => {
      if (!cancelled) { setDrafts(rows); setDraftsRead({revision:refreshRevision,draft:draftRevision}) }
    }).catch(() => { if (!cancelled) setListError('Не удалось прочитать локальные списки аккаунта.') })
    return () => { cancelled = true }
  }, [storage, accountId, localCopy, draftRevision, refreshRevision, onQueued])

  async function queueLocalCompletion(id: ListId, mode: CompletionMode, confirmedItemIds?: readonly string[], confirmedMarked?: boolean) {
    const row = visibleLists.find(list => list.id === id)
    if (activationLocked || !accountId || !row || creatingList) return
    setCreatingList(true)
    try {
      const request={accountId,localListId:id,remoteListId:cloudBoundLists[id]??id,name:row.name,
        operationId:crypto.randomUUID(),createdAt:Date.now(),mode,confirmedItemIds,confirmedMarked}
      if(storage.scOrdinary)await storage.queueScComposition({...request,localKind:row.kind},true,itemsForList(visibleItems,id))
      else if(listIntentCandidateEnabled)await enqueueCandidateCompletion(storage,{...request,localKind:row.kind},true,itemsForList(visibleItems,id))
      else await storage.queueAccountCompletion(request,true)
      setListError(null)
      refreshDrafts()
    } catch (error) {
      setListError(error instanceof Error ? error.message : 'Не удалось поставить завершение в очередь.')
    } finally { setCreatingList(false) }
  }

  async function createNewList() {
    if (activationLocked || creatingNewList.current || creatingList || cloudListBusy ||
        (accountId === null ? localLists === null : !draftsRead || (!localCopy && !onCreateCloudList))) return
    creatingNewList.current = true
    setCreatingList(true)
    setListError(null)
    try {
      // Include known lists hidden by pending operations. Keep existing
      // persistence and conflict handling; do not retry with another name.
      const existing = accountId === null ? localLists! : [
        ...accountCloudLists.map(row => ({ ...row, symbol: accountSymbols[row.id] ?? row.symbol ?? (cloudListSymbolsEnabled() ? initialListSymbol(row.name) : defaultListSymbol) })),
        ...drafts,
      ]
      const defaults = automaticListDefaults(existing)
      if (accountId === null) {
        const list: ShoppingListRecord = { id: crypto.randomUUID(), ...defaults, createdAt: Date.now(),
          position: localLists!.reduce((last, row) => Math.max(last, row.position ?? row.createdAt), -1) + 1 }
        if (guestProfileId) await storage.saveProfileList(guestProfileId, list)
        else await storage.saveList(list)
        setLocalLists(previous => previous ? [...previous, list] : [list])
        selectExplicitList(list.id)
      } else if (localCopy || cloudListSymbolsEnabled() || storage.scOrdinary) {
        const id = crypto.randomUUID()
        await storage.saveAccountDraftList(accountId, { id, ...defaults, createdAt: Date.now() })
        setDrafts(await storage.readAccountDraftLists(accountId))
        selectExplicitList(id)
        refreshDrafts()
      } else {
        const id = await onCreateCloudList?.(defaults.name, defaults.kind, defaults.symbol)
        if (!id) return
        selectExplicitList(id)
      }
      setName(''); setItemNotice(''); setItemInputError('')
      setMenuTarget(null)
    } catch (error) {
      setListError(error instanceof Error ? error.message : 'Не удалось создать список.')
    } finally {
      creatingNewList.current = false
      setCreatingList(false)
    }
  }

  async function completeLocalList(id: ListId, mode: Exclude<CompletionMode, 'delete_list'>, confirmedItemIds?: readonly string[]) {
    const list = localLists?.find(row => row.id === id)
    if (accountId !== null || !list || changingList || shopping.busy || shopping.loading) return
    if (!itemsForList(shopping.items, id).length) { window.alert('Список пуст. Его нельзя поместить в архив.'); return }
    setChangingList(true)
    try {
      if (guestProfileId) await storage.completeProfileList(guestProfileId, list.id, crypto.randomUUID(), Date.now(), mode, confirmedItemIds)
      else await storage.completeList(list as ShoppingListRecord, crypto.randomUUID(), Date.now(), mode, confirmedItemIds)
      const [updatedLists, snapshots] = await Promise.all([guestProfileId ? storage.readProfileLists(guestProfileId) : storage.readLists(), guestProfileId ? storage.readProfileArchives(guestProfileId) : storage.readArchives()])
      setLocalLists(updatedLists)
      setArchives(snapshots.sort((a, b) => b.completedAt - a.completedAt))
      setListError(null)
      await shopping.reload()
      setLocalNotice({ text: mode === 'archive_purchased' ? 'Отмеченные покупки перемещены в архив.' : 'Список завершён.', at: Date.now() })
    } catch (error) { setListError(error instanceof Error ? error.message : 'Не удалось завершить список') }
    finally { setChangingList(false) }
  }
  async function deleteLocalList(confirmed = false, id = active) {
    if (accountId !== null || !id || changingList || shopping.loading || shopping.busy || (!confirmed && !window.confirm(itemsForList(shopping.items, id).length ? 'Удалить список и товары в нём?' : 'Удалить пустой список?'))) return
    setChangingList(true)
    try {
      if (guestProfileId) await storage.deleteProfileList(guestProfileId, id)
      else await storage.deleteList(id)
      const next = guestProfileId ? await storage.readProfileLists(guestProfileId) : await storage.readLists()
      setLocalLists(orderLists(next)); if (id === active) setActive(next[0]?.id ?? ''); setMenuTarget(null)
      await shopping.reload(); setListError(null)
      setLocalNotice({ text: 'Список удалён.', at: Date.now() })
    } catch (error) { setListError(error instanceof Error ? error.message : 'Не удалось удалить список') }
    finally { setChangingList(false) }
  }
  async function placeLocalList(id: string, target: string) {
    if (accountId !== null || !localLists || changingList) return false
    const next = placeList(localLists,id,target)
    if (next.every((row,i)=>row.id===localLists[i]?.id)) return false
    setChangingList(true)
    try {
      if (guestProfileId) {
        await storage.reorderProfileLists(guestProfileId,next)
      } else await storage.reorderLists(next)
      setLocalLists(next)
      setListError(null)
      return true
    } catch (error) {
      setListError(error instanceof Error ? error.message : 'Не удалось изменить порядок списков')
      return false
    }
    finally { setChangingList(false) }
  }
  function openArchive() {
    setMenuTarget(null)
    if (listRail.current) archivedRail.current = {id:active,left:listRail.current.scrollLeft}
    setShowArchive(true)
    onOpenCloudArchive?.()
  }
  function startSwipe(event:ReactTouchEvent<HTMLElement>){
    const target=event.target as HTMLElement
    if((accountId!==null&&!cloudArchive)||event.touches.length!==1||target.closest('.list-rail,input,textarea,select,[role="dialog"],.list-menu,.menu-anchor,.settings-panel,.dialog-backdrop')||menuTarget||settingsOpen||renaming||editingId){swipe.current=null;return}
    swipe.current={x:event.touches[0].clientX,y:event.touches[0].clientY}
  }
  function endSwipe(event:ReactTouchEvent<HTMLElement>){
    const origin=swipe.current;swipe.current=null
    if(!origin||event.changedTouches.length!==1)return
    const dx=event.changedTouches[0].clientX-origin.x,dy=event.changedTouches[0].clientY-origin.y
    if(Math.abs(dx)<45||Math.abs(dx)<Math.abs(dy)*1.2)return
    if(dx<0&&!showArchive){openArchive();setMenuTarget(null)}
    if(dx>0&&showArchive)setShowArchive(false)
  }
  const [itemConflicts, setItemConflicts] = useState<ItemDeletionConflict[]>([])
  const [conflictsRead, setConflictsRead] = useState<number>()
  const [syncEntry, setSyncEntry] = useState<SyncEntry>()
  const [syncNavigationTarget, setSyncNavigationTarget] = useState<{listId:ListId; itemId:string}>()
  const lastSyncRequest = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (syncRequest !== undefined && lastSyncRequest.current !== syncRequest) {
      lastSyncRequest.current = syncRequest
      setSyncEntry({})
    }
  },[syncRequest])
  useEffect(() => {
    let active = true
    if (!storage.scOrdinary && accountId !== null) void storage.readItemDeletionConflicts(accountId).then(rows => {
      if (active) { setItemConflicts(rows); setConflictsRead(refreshRevision) }
    }).catch(() => {})
    return () => { active = false }
  }, [storage, accountId, refreshRevision])
  const listConflicts = itemConflicts.filter(conflict => conflict.localListId === active)
  const syncView = useListSyncIndicators(storage, accountId, refreshRevision, draftRevision, itemConflicts.map(row => row.localListId))
  const pendingItemKind = new Map(syncView.inventory.flatMap(work => {
    const change = work.itemChange
    return change && !change.deletion && !change.cancelling && (work.phase === 'waiting' || work.phase === 'running')
      ? [[change.after.id, change.addition ? 'add' : 'edit'] as const] : []
  }))
  const cardSync = syncView.lists
  const mergedSources = new Set(queuedMerges.map(row => row.source.localListId))
  const mergedLists = new Set(queuedMerges.flatMap(row => [row.source.localListId, row.target.localListId]))
  const pendingCompletions = new Map((localCompletions ?? []).map(row => [row.localListId, row]))
  function listIntent(id: ListId) {
    const queued = pendingCompletions.get(id) ?? listOperations.find(row=>row.localListId===id && (row.phase!=='error'||!!row.retry))
    if (queued) return queued.mode==='delete_list'?'delete':queued.mode==='archive_purchased'?'archive_purchased':'complete'
    return syncView.inventory.find(row=>row.listIds.includes(id) && (row.listAction==='delete'||row.listAction==='complete'||row.listAction==='archive_purchased'||row.listAction==='merge'))?.listAction
  }
  const semanticEnabled = (storage.scOrdinary || workspaceSemanticFeedEnabled) && accountId !== null
  const semanticListSignature = JSON.stringify(accountCloudLists.map(row => [row.id, cloudBoundLists[row.id]]))
  const lastLiveViewport = useRef({ x: 0, y: 0, rail: 0 })
  const pendingViewport = useRef<{ x: number; y: number; rail: number } | null>(null)
  const [semanticRefresh, setSemanticRefresh] = useState(0)
  const [semanticRead, setSemanticRead] = useState<{
    accountId: string; revision: number; lists: string; draftRevision: number; refresh: number
    state: AccountSemanticState | undefined
  }>()
  const [semanticBusy, setSemanticBusy] = useState(false)
  const [semanticError, setSemanticError] = useState('')
  const [semanticNavigation, setSemanticNavigation] = useState<Extract<Acknowledgement, { kind: 'navigate' }> & { selectionRevision: number }>()
  const [deferredAck, setDeferredAck] = useState<string>()
  const semanticGate = useRef(createSemanticActionGate())
  const semanticAttempt = useRef('')
  const semanticLifetime = useRef(0)
  useLayoutEffect(() => {
    semanticLifetime.current++
    semanticGate.current.reset()
    semanticAttempt.current = ''
    setSemanticBusy(false); setSemanticError(''); setDeferredAck(undefined); setSemanticNavigation(undefined)
    pendingViewport.current = null; lastLiveViewport.current = { x: 0, y: 0, rail: 0 }
    return () => { semanticLifetime.current++ }
  }, [accountId])
  const semanticLoaded = !semanticEnabled || (!!semanticRead && semanticRead.accountId === accountId &&
    semanticRead.revision === refreshRevision && semanticRead.lists === semanticListSignature &&
    semanticRead.draftRevision === draftRevision && semanticRead.refresh === semanticRefresh)
  const semanticState = semanticEnabled && semanticRead?.accountId === accountId ? semanticRead?.state : undefined
  const archivePriority=semanticState?.archivePriorityNotice
  const archivePriorityKey=archivePriority?.key
  const acknowledgePriority=useCallback(()=>{
    if(!accountId||!archivePriorityKey)return
    const lifetime=semanticLifetime.current
    void storage.acknowledgeArchivePriorityNotice(accountId,archivePriorityKey).then(()=>{
      if(semanticLifetime.current===lifetime)setSemanticRefresh(value=>value+1)
    }).catch(()=>{/* Keep the durable notice for a later presentation. */})
  },[accountId,archivePriorityKey,storage])
  const semanticPending = semanticState?.pending
  const semanticPresented = semanticState?.presented
  const presentedNotice = semanticPresented?.fate.notice
  const semanticNotice = storage.scOrdinary && presentedNotice?.reason === 'merged'
    ? { ...presentedNotice, reason: 'unavailable' as const } : presentedNotice
  const semanticNoticeKey = semanticPresented ? noticeKey(semanticPresented) : undefined
  const lostListIds = new Set([lostSyncListId(semanticPresented), lostSyncListId(semanticPending)])
  // A local pending intention changes presentation, not the semantic source
  // context. Keep it until actual reconciliation or an explicit selection.
  const unorderedContextLists = (accountId === null && localLists !== null ? localLists : (accountId !== null ? [...accountCloudLists.map(row => ({ ...row, symbol: accountSymbols[row.id] ?? row.symbol ?? (cloudListSymbolsEnabled() ? initialListSymbol(row.name) : defaultListSymbol) })), ...drafts] : lists.map(row => ({ ...row, kind: 'permanent' as const })))).filter(row => {
    if (lostListIds.has(cloudBoundLists[row.id] ?? row.id)) return false
    return !(localCopy && mergedSources.has(row.id))
  })
  const contextLists = accountId === null ? unorderedContextLists : applyListOrder(unorderedContextLists, listPreferences.order)
  const orderIds = JSON.stringify(unorderedContextLists.map(row => row.id))
  useEffect(() => {
    if (!accountId) return
    const ids = JSON.parse(orderIds) as string[]
    setListPreferences(previous => {
      const order = rememberListOrder(previous.order, ids)
      return order === previous.order ? previous : { ...previous, order }
    })
  }, [accountId, orderIds])
  const visibleLists = contextLists.filter(row => !pendingListHidden(row.kind, listIntent(row.id), showPendingElements))
  const activeContextAvailable = contextLists.some(row => row.id === active)
  const activeHiddenByIntent = activeContextAvailable && !visibleLists.some(row => row.id === active)
  useEffect(() => {
    if (!semanticEnabled || !accountId || semanticGate.current.running) return
    let cancelled = false
    const epoch = semanticGate.current.readEpoch()
    void storage.readAccountSemanticState(accountId).then(state => {
      if (!cancelled && semanticGate.current.acceptsRead(epoch)) {
        setSemanticRead({ accountId, revision: refreshRevision, lists: semanticListSignature,
          draftRevision, refresh: semanticRefresh, state })
        setSemanticError(current => current === 'Не удалось прочитать сохранённое состояние синхронизации.' ? '' : current)
      }
    }).catch(() => {
      if (!cancelled && semanticGate.current.acceptsRead(epoch)) setSemanticError('Не удалось прочитать сохранённое состояние синхронизации.')
    })
    return () => { cancelled = true }
  }, [storage, accountId, semanticEnabled, refreshRevision, semanticListSignature, draftRevision, semanticRefresh, semanticBusy])
  const activeVisible = visibleLists.some(row => row.id === active)
  // Capture the viewport before the missing source collapses the page.
  // Ordinary updates are anchored separately by WorkspaceViewport.
  useLayoutEffect(() => {
    if (!semanticEnabled || !activeVisible || showArchive || semanticPending || semanticPresented || semanticNavigation) return
    const rail = listRail.current
    const capture = () => {
      lastLiveViewport.current = { ...workspaceScrollPosition(), rail: rail?.scrollLeft ?? 0 }
    }
    capture()
    window.addEventListener('scroll', capture, { passive: true })
    rail?.addEventListener('scroll', capture, { passive: true })
    return () => {
      window.removeEventListener('scroll', capture)
      rail?.removeEventListener('scroll', capture)
    }
  }, [semanticEnabled, activeVisible, active, showArchive, !!semanticPending, !!semanticPresented, !!semanticNavigation])
  // Do not let the ordinary first-card fallback overwrite a durable recovery.
  useEffect(() => {
    if (accountId === null && localLists === null) return
    if (visibleLists.some(list => list.id === active) || (semanticEnabled && activeHiddenByIntent)) return
    if (deferListFallback(semanticEnabled, semanticLoaded, semanticState, !!semanticNavigation,
      cloudStatus === 'signed-out' || cloudStatus === 'paused')) return
    const next = cachedFallbackList(semanticState, cloudBoundLists, visibleLists)
    if (next !== null) {
      markSync('selection-fallback','queued',{count:explicitSelection.current.revision})
      setActive(current => applyListFallback(current, active, next))
    }
  }, [visibleLists, active, accountId, localLists, semanticEnabled, activeHiddenByIntent, semanticLoaded, semanticNavigation, semanticState, cloudBoundLists, cloudStatus])
  const [name, setName] = useState('')
  const [itemNotice, setItemNotice] = useState('')
  const [itemInputError, setItemInputError] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const itemEditorHeading = useRef<HTMLHeadingElement>(null)
  const [editorExitMotion, setEditorExitMotion] = useState(false)
  // Capture real selections, never the temporary recovery state.
  useEffect(() => {
    if (semanticEnabled && accountId && activeContextAvailable && !showArchive &&
      !semanticPending && !semanticPresented && !semanticNavigation)
      void storage.recordAccountSyncContext(accountId, active, editingId ?? undefined).catch(() => {})
  }, [storage, accountId, active, activeContextAvailable, editingId, showArchive, cloudBoundLists[active], semanticEnabled,
    !!semanticPending, !!semanticPresented, !!semanticNavigation, semanticLoaded, semanticState?.ready, semanticState?.evidence?.caughtUp])
  const [editingName, setEditingName] = useState('')
  const [editingQuantity, setEditingQuantity] = useState('')
  const [editingUnit, setEditingUnit] = useState('')
  const editorBase=useRef<{id:string;item:Item;listId:string;original?:AccountEditorDraft['original']} | undefined>(undefined)
  const editorWrite=useRef<Promise<AccountEditorDraft|undefined>>(Promise.resolve(undefined))
  const restoredEditor=useRef<string|undefined>(undefined)
  const [editorError,setEditorError]=useState('')
  const [recoveringEditor,setRecoveringEditor]=useState(false)
  const storedEditor=semanticState?.editorDraft
  const recoveredEditor=storedEditor?.lost?storedEditor:undefined
  function updateEditor(fields:{name:string;quantity:string;unit:string}) {
    if (activationLocked) return
    setEditingName(fields.name);setEditingQuantity(fields.quantity);setEditingUnit(fields.unit)
    const base=editorBase.current
    if(!base||!accountId||!semanticEnabled)return
    const original = base.original ?? { name: base.item.name, quantity: base.item.quantity?.toString() ?? '', unit: base.item.unit ?? '' }
    const dirty = fields.name !== original.name || fields.quantity !== original.quantity || fields.unit !== original.unit
    const draft: AccountEditorDraft = { ...fields, id: base.id, listId: base.listId, itemId: base.item.id,
      localListId: base.item.listId, ...(storage.scOrdinary ? { original } : {}) }
    editorWrite.current=editorWrite.current.catch(()=>undefined).then(async previous=>{
      if(!dirty){
        if(previous&&!await storage.discardAccountEditorDraft(accountId,previous,false))
          throw new Error('Введённые данные сохранены для решения после синхронизации.')
        return undefined
      }
      if(!await storage.recordAccountEditorDraft(accountId,draft))
        throw new Error('Другой черновик редактирования уже сохранён.')
      return draft
    })
    void editorWrite.current.then(()=>setEditorError(''),error=>setEditorError(error.message))
  }
  async function closeEditor() {
    try{
      const draft=await editorWrite.current
      if(accountId&&draft){
        await storage.discardAccountEditorDraft(accountId,draft,false)
        setSemanticRefresh(value=>value+1)
      }
      editorWrite.current=Promise.resolve(undefined)
      editorBase.current=undefined
      shopping.clearError();setEditorError('');setEditorExitMotion(true);setEditingId(null)
    }catch(error){setEditorError((error as Error).message)}
  }
  async function resolveRecoveredEditor(draft:AccountEditorDraft,save:boolean){
    if(activationLocked||!accountId||recoveringEditor)return
    setRecoveringEditor(true);setEditorError('')
    try{
      if(save){
        const item={...createItem(draft.localListId,draft.name),
          quantity:draft.quantity.trim()?Number(draft.quantity):undefined,unit:draft.unit.trim()||undefined}
        validateCloudItem(item)
        await storage.saveAccountItemsToSync(accountId,[item],false,draft)
        onQueued?.()
        void shopping.refresh()
      }else if(!await storage.discardAccountEditorDraft(accountId,draft,true)){
        throw new Error('Черновик уже изменился.')
      }
      editorBase.current=undefined
      editorWrite.current=Promise.resolve(undefined)
      setSemanticRefresh(value=>value+1)
    }catch(error){setEditorError((error as Error).message)}
    finally{setRecoveringEditor(false)}
  }
  // Guest remains the default until a verified auth session is available.
  const itemStore = useMemo(() => accountId === null ? (guestProfileId ? profileItemStore(storage, guestProfileId) : itemStoreForAccount(storage, null)) : cloudAwareItemStore(storage, accountId, onQueued), [storage, accountId, guestProfileId, onQueued])
  const shopping = useShopping(itemStore, refreshRevision)
  useEffect(()=>{
    if(!storedEditor||storedEditor.lost||storedEditor.localListId!==active||editingId||
      restoredEditor.current===storedEditor.id||editorBase.current||showArchive)return
    const item=shopping.items.find(row=>row.id===storedEditor.itemId&&row.listId===active)
    if(!item)return
    restoredEditor.current=storedEditor.id
    editorBase.current={id:storedEditor.id,item,listId:storedEditor.listId,original:storedEditor.original}
    editorWrite.current=Promise.resolve(storedEditor)
    setEditorExitMotion(false);setEditingId(item.id);setEditingName(storedEditor.name)
    setEditingQuantity(storedEditor.quantity);setEditingUnit(storedEditor.unit)
  },[storedEditor,active,editingId,shopping.items,showArchive])
  const [writeNotice, setWriteNotice] = useState('')
  useEffect(() => {
    if (!shopping.writeError) { setWriteNotice(''); return }
    setWriteNotice(shopping.writeError)
    const timer = window.setTimeout(() => setWriteNotice(''), 5000)
    return () => window.clearTimeout(timer)
  }, [shopping.writeError])
  const completionIntents = completionItemIntents(syncView.inventory)
  const confirmedIntentItems = confirmedListIntentItems(syncView.inventory)
  const intentItemIndicators = listIntentItemIndicators(syncView.inventory)
  for (const row of localCompletions ?? []) for (const id of row.hiddenItemIds) if (!confirmedIntentItems.has(id)&&!completionIntents.has(id)) completionIntents.set(id,row.mode==='archive_purchased'?'archive':row.mode==='delete_list'?'delete':'complete')
  const hiddenCompletionItems = new Set(completionIntents.keys())
  const visibleItems = shopping.items.filter(item => !hiddenCompletionItems.has(item.id) && (!localCopy || !mergedLists.has(item.listId)))
  if (localCopy) for (const merge of queuedMerges) visibleItems.push(...merge.result)
  const [itemSyncOnline, setItemSyncOnline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine)
  useEffect(() => {
    const update = () => setItemSyncOnline(navigator.onLine)
    window.addEventListener('online',update); window.addEventListener('offline',update)
    return () => { window.removeEventListener('online',update); window.removeEventListener('offline',update) }
  },[])
  function itemSyncLocked(item: typeof shopping.items[number], allowPendingEdit = false) {
    const state = syncView.items.get(item.id)?.state
    const editable = (storage.scOrdinary || allowPendingEdit) && (state === 'waiting' || state === 'running' || storage.scOrdinary&&state==='error') &&
      syncView.work.some(row => row.itemIds?.includes(item.id) && row.itemChange?.editable)
    return activationLocked || (state !== undefined && state !== 'success' && !editable) ||
      (accountId !== null && !!cloudBoundLists[item.listId] && !syncView.ready && !(storage.scOrdinary&&editable))
  }
  function openItemSync(itemId: string) { setSyncEntry({listId:active,itemId}) }
  const formatSyncItem = (item: typeof shopping.items[number]) =>
    item.name + (item.quantity !== undefined || item.unit ? ' · ' + [item.quantity,item.unit].filter(value => value !== undefined).join(' ') : '') + (item.purchased ? ' · Куплено' : ' · Не куплено')

  const sort = listPreferences.sorts[active] ?? 'recent'
  function changeItemSort(id: ListId, mode: ItemSort) {
    setListPreferences(previous => ({ ...previous, sorts: { ...previous.sorts, [id]: mode } }))
  }
  const [nameConflict, setNameConflict] = useState<{ listId: ListId; key: string }>()
  const nameConflicts = storage.scOrdinary && accountId !== null ? [] : duplicatedItems(visibleItems.filter(item =>
    !itemConflicts.some(conflict => conflict.item.id === item.id)))
  const activeNameConflicts = nameConflicts.filter(group => group[0].listId === active)
  const selectedNameConflict = nameConflict
    ? nameConflicts.find(group => group[0].listId === nameConflict.listId && itemNameKey(group[0].name) === nameConflict.key)
    : undefined
  const hiddenIds = new Set([...listConflicts.map(conflict => conflict.item.id),
    ...activeNameConflicts.flatMap(group => group.map(item => item.id))])
  const pendingDeletionItems = syncView.work.flatMap(work => {
    const change = work.itemChange
    if (!change?.deletion || change.after.listId !== active || visibleItems.some(item => item.id === change.after.id)) return []
    const state = syncView.items.get(change.after.id)?.state
    return state && state !== 'success' ? [change.after] : []
  })
  const pendingDeletionIds = new Set(pendingDeletionItems.map(item => item.id))
  const pendingCompletionItems = shopping.items.filter(item=>completionIntents.has(item.id)&&!pendingDeletionIds.has(item.id)&&!visibleItems.some(value=>value.id===item.id))
  const rows = sortShoppingItems([...visibleItems, ...(showPendingElements ? [...pendingDeletionItems,...pendingCompletionItems] : [])].filter(item => item.listId === active && !hiddenIds.has(item.id) &&
    (!semanticEnabled || visibleLists.some(row => row.id === active)) &&
    (!semanticEnabled || item.id !== (semanticPresented?.origin.itemId ?? semanticPending?.origin.itemId))), sort)
  useLayoutEffect(()=>{
    if (!syncNavigationTarget || syncEntry || showArchive || active!==syncNavigationTarget.listId || shopping.loading) return
    const node=Array.from(document.querySelectorAll<HTMLElement>('li[data-item-id]')).find(value=>value.dataset.itemId===syncNavigationTarget.itemId)
    node?.scrollIntoView({block:'center'})
    node?.querySelector<HTMLElement>('input:not(:disabled),button:not(:disabled)')?.focus({preventScroll:true})
    setSyncNavigationTarget(undefined)
  },[syncNavigationTarget,syncEntry,showArchive,active,shopping.loading,rows])
  const [deleteListId, setDeleteListId] = useState<ListId | null>(null)
  const [completionListId, setCompletionListId] = useState<ListId | null>(null)
  const [purchaseArchive, setPurchaseArchive] = useState<{ listId: ListId; itemIds: string[] } | null>(null)
  const canEditList = accountId === null || !!onChangeCloudList
  const operations = localCopy ? [] : listOperations
  const isDraft = (id: ListId) => drafts.some(draft => draft.id === id)
  const canEditMetadata = (id: ListId) => !activationLocked && (isDraft(id) ? (localCopy || cloudListSymbolsEnabled() || storage.scOrdinary) && drafts.some(row => row.id === id && row.neverDispatched === true && !row.nameConflict && !row.sc?.importId) : canEditList)
  const canWriteItems = (id: ListId) => !activationLocked && (accountId === null || !!cloudBoundLists[id] || isDraft(id))
  const listActionsBusy = activationLocked || changingList || cloudListBusy
  const listMutationBusy = shopping.loading || shopping.busy || listActionsBusy || creatingList
  function listLocked(id: ListId) {
    return drafts.some(row=>row.id===id&&!!row.sc?.importId)||mergedLists.has(id) || pendingCompletions.has(id) || operations.some(operation => operation.localListId === id && (operation.phase !== 'error' || !!operation.retry)) ||
      syncView.inventory.some(row => row.listIds.includes(id) && (row.listAction === 'delete' || row.listAction === 'complete' || row.listAction === 'archive_purchased' || row.listAction === 'merge'))
  }
  const displayedOperations = operations.filter(operation => !operation.fromLocalCopy || operation.phase === 'error')
  const activeListLocked = listLocked(active)
  const workspaceRows = new Map<string,SyncRow>(projectSyncWork(syncView.inventory,
    id=>accountCloudLists.find(row=>row.id===id)?.name ?? drafts.find(row=>row.id===id)?.name,
    id=>shopping.items.find(item=>item.id===id)?.name,formatSyncItem,
    itemSyncOnline && cloudStatus==='connected',!!onRetryListSync,listLocked).map(row=>[row.id,row]))
  for (const conflict of itemConflicts) {
    const id = conflict.operationId
    workspaceRows.set(id,{id,listIds:[conflict.localListId],itemIds:[conflict.item.id],state:'conflict',counted:true,title:conflict.item.name,
      context:accountCloudLists.find(row=>row.id===conflict.localListId)?.name,
      description:conflict.deleted==='cloud'?'Товар удалён в облаке и изменён здесь.':'Товар удалён здесь и изменён в облаке.',
      details:[{label:'Товар',value:formatSyncItem(conflict.item)}],actions:[{id:'keep-item',label:'Сохранить товар с правкой',disabled:!onResolveItemDeletion || !itemSyncOnline || cloudStatus!=='connected'},
        {id:'delete-item',label:'Подтвердить удаление',disabled:!onResolveItemDeletion || !itemSyncOnline || cloudStatus!=='connected'}]})
  }
  for (const group of nameConflicts) {
    const first = group[0], ids = group.map(item=>item.id)
    const id = 'name:'+first.listId+':'+itemNameKey(first.name)
    workspaceRows.set(id,{id,listIds:[first.listId],itemIds:ids,state:'conflict',counted:!syncView.inventory.some(row=>row.itemIds?.some(item=>ids.includes(item))),
      title:first.name,context:accountCloudLists.find(row=>row.id===first.listId)?.name,description:'Совпадение названий товаров',
      children:group.map(item=>({id:item.id,title:formatSyncItem(item),status:'Требуется решение'})),
      actions:[{id:'review-name',label:'Разрешить совпадение',disabled:!onResolveItemName || !itemSyncOnline || cloudStatus!=='connected'}]})
  }
  for (const draft of drafts.filter(row=>!storage.scOrdinary&&(row.nameConflict||row.creationReceipt))) {
    const id=draft.operationId
    workspaceRows.set(id,projectDraftCreationConflict(draft,workspaceRows.get(id),!localCopy&&itemSyncOnline&&cloudStatus==='connected',!!onReviewDraftCreation))
  }
  for (const operation of displayedOperations) {
    const id=operation.operationId ?? [...workspaceRows.values()].find(row=>row.listIds.includes(operation.localListId) && syncView.inventory.some(work=>work.id===row.id && (work.listAction==='delete'||work.listAction==='complete'||work.listAction==='archive_purchased')))?.id ?? 'list-status:'+operation.localListId
    const previous=workspaceRows.get(id)
    if (previous?.state==='conflict') continue
    workspaceRows.set(id,{...previous,id,listIds:[operation.localListId],state:operation.phase==='queued'?'waiting':operation.phase,counted:previous?.counted ?? !!operation.operationId,
      title:previous?.title ?? (operation.mode==='delete_list'?'Удаление списка':operation.mode==='archive_purchased'?'Завершение покупок':'Завершение списка'),context:operation.name,
      description:operation.message ?? previous?.description ?? 'Ожидает подтверждения.',actions:[...(operation.retry?[{id:'retry-list',label:'Повторить синхронизацию',disabled:!itemSyncOnline||cloudStatus!=='connected'}]:[]),
      ...(operation.dismiss?[{id:'dismiss-list',label:operation.retry||operation.phase==='queued'?'Отменить операцию':'Закрыть'}]:[])]})
  }
  const [lateReview,setLateReview]=useState<{operationId:string;view:LateReviewView}>()
  const [intentReview,setIntentReview]=useState<{operationId:string;view:ListIntentReviewView}>()
  const [legacyReview,setLegacyReview]=useState<LegacyListIntentReviewView>()
  for (const work of syncView.inventory) {
    const row = workspaceRows.get(work.id)
    if(!storage.scOrdinary&&work.legacyReview&&row&&listIntentActions?.reviewLegacy){
      const shown=legacyReview?.local.key
      const same=shown?.accountId===work.legacyReview.accountId&&shown?.operationId===work.id&&
        shown?.remoteListId===work.legacyReview.remoteListId&&shown?.localListId===work.legacyReview.localListId&&
        shown?.kind===work.legacyReview.kind
      workspaceRows.set(work.id,projectLegacyIntentReview(row,same?legacyReview:undefined,
        itemSyncOnline&&cloudStatus==='connected'&&row.state!=='running'))
      continue
    }
    if(!storage.scOrdinary&&work.metadataConflict&&row){
      const {current,reason}=work.metadataConflict
      workspaceRows.set(work.id,{...row,state:'conflict',
        description:reason==='occupied'?'Название уже занято.':`Параметры списка «${current.name}» изменились на другом устройстве.`,
        actions:[{id:'metadata-keep',label:'Оставить как в облаке'},
          ...(reason==='changed'&&work.listAction!=='reorder'?[{id:'metadata-apply',label:'Применить моё изменение',
            disabled:!itemSyncOnline||cloudStatus!=='connected'}]:[])]})
      continue
    }
    if(!storage.scOrdinary&&work.lateOperation&&row){
      workspaceRows.set(work.id,projectLateOperation(row,lateReview?.operationId===work.id?lateReview.view:undefined,
        !!lateOperationActions&&itemSyncOnline&&cloudStatus==='connected'))
      continue
    }
    if(!storage.scOrdinary&&work.listIntent&&row){
      const view=intentReview?.operationId===work.id?intentReview.view:undefined
      workspaceRows.set(work.id,projectIntentReview(row,work.listIntent,view,
        !!listIntentActions&&itemSyncOnline&&cloudStatus==='connected'))
      continue
    }
    if ((localCopy || storage.scOrdinary) && work.canCancelList && row && row.state!=='running')
      workspaceRows.set(work.id,{...row,actions:[...(row.actions??[]),{id:'cancel-list',label:'Отменить операцию'}]})
  }
  if (completionError||cloudListError||shopping.readError||semanticError||(profileSyncState==='error' && ![...workspaceRows.values()].some(row=>row.state==='error')))
    workspaceRows.set('account-error',{id:'account-error',listIds:[],state:'error',counted:false,title:'Ошибка обмена',description:completionError||cloudListError||shopping.readError||semanticError||'Не удалось подтвердить синхронизацию профиля.',actions:[]})
  function visibleSyncItem(id:string) {
    const item=visibleItems.find(value=>value.id===id) ?? (showPendingElements ?
      syncView.inventory.find(work=>work.itemChange?.deletion&&work.itemChange.after.id===id)?.itemChange?.after ??
      shopping.items.find(value=>value.id===id&&completionIntents.has(id)) : undefined)
    return item && visibleLists.some(list=>list.id===item.listId) &&
      !itemConflicts.some(conflict=>conflict.item.id===id) && !nameConflicts.some(group=>group.some(value=>value.id===id)) &&
      id!==(semanticPresented?.origin.itemId??semanticPending?.origin.itemId) ? item : undefined
  }
  for (const [id,row] of workspaceRows) {
    const item=row.itemIds?.length===1 ? visibleSyncItem(row.itemIds[0]) : undefined
    const navigation: NonNullable<SyncRow['actions']>[number][] = item ? [{id:'open-item:'+item.id,label:'Перейти к товару'}] : []
    for (const listId of row.listIds) {
      const target=visibleLists.find(value=>value.id===listId)
      if(target) navigation.push({id:'open-list:'+target.id,label:'Перейти к списку «'+target.name+'»'})
    }
    if(navigation.length) workspaceRows.set(id,{...row,actions:[...(row.actions??[]),...navigation]})
  }
  const syncRows=[...workspaceRows.values()]
  const syncCountValue=syncOperationCount(syncRows)
  useEffect(()=>{ if(accountId) onSyncCount(accountId,syncCountValue) },[accountId,syncCountValue,onSyncCount])
  const syncReadiness: SyncReadiness = !itemSyncOnline || cloudStatus!=='connected'?'offline':!syncView.inventoryReady || shopping.loading || (!storage.scOrdinary && conflictsRead!==refreshRevision) || draftsRead?.revision!==refreshRevision || draftsRead?.draft!==draftRevision?'loading':profileSyncState==='synced' && semanticLoaded && !semanticPending && !semanticPresented && !semanticError && !completionError && !cloudListError && !shopping.readError?'confirmed':'unconfirmed'
  async function workspaceAction(rowId:string, actionId:string,input?:string) {
    const row=workspaceRows.get(rowId)
    if(!row||!row.actions?.some(action=>action.id===actionId&&!action.disabled)) throw new Error('Action unavailable')
    const work=syncView.inventory.find(value=>value.id===rowId)
    if(actionId.startsWith('open-item:')||actionId.startsWith('open-list:')) {
      const item=actionId.startsWith('open-item:')?visibleSyncItem(actionId.slice('open-item:'.length)):undefined
      if(actionId.startsWith('open-item:')&&!item) throw new Error('Item no longer visible')
      const listId=item?.listId??actionId.slice('open-list:'.length)
      if(!visibleLists.some(value=>value.id===listId)) throw new Error('List no longer visible')
      if(active!==listId) {setName('');setItemNotice('');setItemInputError('')}
      setShowArchive(false);selectExplicitList(listId);setMenuTarget(null);setSyncEntry(undefined)
      if(item) setSyncNavigationTarget({listId,itemId:item.id})
      return
    }
    if (activationLocked) throw new Error('Проверяем актуальность списков.')
    if((actionId==='metadata-keep'||actionId==='metadata-apply')&&accountId&&work?.metadataConflict){
      const lifetime=semanticLifetime.current
      const current=(await storage.readLocalListChanges(accountId)).find(change=>change.operationId===rowId)
      if(!current||JSON.stringify(current.metadataConflict)!==JSON.stringify(work.metadataConflict)||
        !await storage.updateLocalMetadataConflict(accountId,current,work.metadataConflict.current,
          actionId==='metadata-keep'?'discard':'apply',()=>semanticLifetime.current===lifetime))
        throw new Error('Изменение списка уже обновилось.')
      setDraftRevision(value=>value+1)
      if(work.listIds[0])onRetryListSync?.(work.listIds[0],['lists'])
      return
    }
    if(actionId.startsWith('late-')&&work?.lateOperation&&lateOperationActions){
      const view=await lateOperationActions.run(work.lateOperation,rowId,actionId,
        lateReview?.operationId===rowId?lateReview.view:undefined)
      setLateReview(view?{operationId:rowId,view}:undefined)
      return
    }
    if(actionId==='legacy-intent-review'&&work?.legacyReview&&listIntentActions?.reviewLegacy){
      setLegacyReview(undefined)
      const review=await listIntentActions.reviewLegacy(work.legacyReview)
      if(!review)throw new Error('Операция изменилась. Повторите сверку.')
      setLegacyReview(review)
      return
    }
    if(actionId==='intent-discard-local'&&work?.listIntent&&work.listIntent.key.accountId===accountId){
      const {key}=work.listIntent
      const saved=await storage.readUnsentListIntentReview(key)
      if(!saved||!await storage.discardUnsentListIntentReview(key,saved.generation))
        throw new Error('Операция уже изменилась.')
      storage.listSyncLedger.discard(key.accountId,key.operationId,[])
      setIntentReview(undefined)
      await shopping.refresh()
      onQueued?.()
      return
    }
    if(actionId.startsWith('intent-')&&work?.listIntent&&listIntentActions){
      const view=await listIntentActions.run(work.listIntent,work.listIds,actionId,
        intentReview?.operationId===rowId?intentReview.view:undefined,input)
      setIntentReview(view?{operationId:rowId,view}:undefined)
      return
    }
    if(actionId==='retry' && work && onRetryListSync && work.listIds[0]) { onRetryListSync(work.listIds[0],[work.kind],work.itemIds?.length===1?work.itemIds[0]:undefined); return }
    if(actionId==='keep-item'||actionId==='delete-item') {
      if(!accountId||!onResolveItemDeletion||!itemSyncOnline||cloudStatus!=='connected') throw new Error('Cloud unavailable')
      const shown=itemConflicts.find(value=>value.operationId===rowId)
      const latest=await storage.readItemDeletionConflicts(accountId)
      const current=latest.find(value=>value.operationId===rowId)
      if(!shown||!current||shown.remoteVersion!==current.remoteVersion||shown.deleted!==current.deleted||JSON.stringify(shown.item)!==JSON.stringify(current.item)) {
        setItemConflicts(latest); throw new Error('Conflict changed')
      }
      await onResolveItemDeletion(current,actionId==='keep-item'); return
    }
    if(actionId==='cancel-list' && (localCopy || storage.scOrdinary) && work?.canCancelList && accountId) {
      const request=(await storage.readAccountCompletionRequests(accountId)).find(value=>value.operationId===rowId)
      if(!request||!await storage.cancelUnsentAccountCompletion(request)) throw new Error('Operation already started')
      storage.listSyncLedger.discard(accountId,rowId,[])
      await shopping.refresh(); onQueued?.(); return
    }
    if(actionId==='cancel-item' && work?.itemChange && accountId) {
      const change=work.itemChange, id=change.after.id
      if(!change.canCancel||change.cancelling||listLocked(change.after.listId)) throw new Error('Item locked')
      const result=await storage.cancelUnsentAccountItemEdit(accountId,change.operationId,id)
      if(result==='requires-reconciliation') {
        if(storage.scOrdinary)throw new Error('Операция уже отправлена.')
        if(await storage.requestAccountItemCancellation(accountId,change.operationId,id)!=='queued') throw new Error('Item changed')
        if(itemSyncOnline&&cloudStatus==='connected'&&onRetryListSync) onRetryListSync(change.after.listId,['items'],id)
        else onQueued?.()
      } else if(result==='cancelled') { await shopping.refresh(); onQueued?.() }
      else throw new Error('Item changed')
      return
    }
    if(actionId==='review-name') {
      const group=nameConflicts.find(values=>'name:'+values[0].listId+':'+itemNameKey(values[0].name)===rowId)
      if(!group) throw new Error('Conflict changed')
      setNameConflict({listId:group[0].listId,key:itemNameKey(group[0].name)}); return
    }
    if(actionId==='rename-draft') {
      const draft=drafts.find(value=>value.operationId===rowId&&value.nameConflict&&!value.equivalenceProtocol)
      if(!draft) throw new Error('Draft changed')
      setDraftRename(draft);setDraftName(draft.name);setListError(null);return
    }
    if(actionId.startsWith('draft-')) {
      const draft=drafts.find(value=>value.operationId===rowId&&value.equivalenceProtocol&&value.creationConflict&&!value.creationDecision&&!value.creationReceipt)
      if(!accountId||!draft||!draft.creationConflict||localCopy||!itemSyncOnline||cloudStatus!=='connected')throw new Error('Список изменился или облако недоступно.')
      if(actionId==='draft-review'){
        if(!onReviewDraftCreation)throw new Error('Сверка недоступна.')
        await onReviewDraftCreation(rowId)
      }else if(actionId==='draft-separate'){
        setDraftRename(draft);setDraftName(firstFreeListConflictName(draft.name,[...accountCloudLists,...drafts].map(row=>row.name)));setListError(null);return
      }else{
        await storage.queueAccountDraftCreationDecision(accountId,draft.id,draft.operationId,draft.creationConflict.candidate,actionId.slice(6) as ListCreationChoice)
      }
      setDrafts(await storage.readAccountDraftLists(accountId));refreshDrafts();return
    }
    const operation=displayedOperations.find(value=>value.operationId===rowId||(!value.operationId&&row.listIds.includes(value.localListId)))
    if(actionId==='retry-list'&&operation?.retry) { operation.retry();return }
    if(actionId==='dismiss-list'&&operation?.dismiss) { await operation.dismiss();return }
    throw new Error('Action unavailable')
  }
  function canMarkAll(id: ListId, purchased: boolean) {
    const changing = itemsForList(visibleItems, id).filter(item => item.purchased !== purchased)
    return !listMutationBusy && canWriteItems(id) && !listLocked(id) &&
      changing.length > 0 && changing.every(item => !itemSyncLocked(item, true)) &&
      !itemConflicts.some(conflict => conflict.localListId === id)
  }
  async function markAll(id: ListId, purchased: boolean) {
    if (!canMarkAll(id, purchased)) return
    const target = itemsForList(visibleItems, id)
    setMenuTarget(null)
    await shopping.setPurchasedMany(target, purchased)
  }
  function canComplete(id: ListId) {
    return !activationLocked && !listLocked(id) && (accountId === null || isDraft(id) ||
      (!!cloudBoundLists[id] && (localCopy || !!onCompleteCloudList)))
  }
  function canDelete(id: ListId) {
    return canComplete(id) && (accountId === null || localCopy || storage.scOrdinary&&isDraft(id) || (!!cloudBoundLists[id] && !!onCompleteCloudList))
  }
  async function moveCard(id: ListId, direction: -1 | 1, previousLeft: number) {
    const index = visibleLists.findIndex(row => row.id === id)
    const target = visibleLists[index + direction]
    if (index < 0 || !target || listActionsBusy || listLocked(id) || listLocked(target.id) || movingCard.current) return
    movingCard.current = true
    try {
      const moved = accountId === null
        ? await placeLocalList(id, target.id)
        : true
      if (accountId !== null) setListPreferences(previous => ({
        ...previous, order: moveLocalList(previous.order, contextLists.map(row => row.id), id, target.id),
      }))
      if (moved) {
        setListError(null)
        setRevealCard({ id, previousLeft })
      }
    } catch (error) {
      setListError(error instanceof Error ? error.message : 'Не удалось изменить порядок списков.')
    } finally {
      movingCard.current = false
    }
  }
  const completionDisabled = listMutationBusy || (!canComplete(active) && !canMarkAll(active, true) && !canMarkAll(active, false))
  function requestCompletion(id: ListId) {
    if (listMutationBusy || !canComplete(id)) return
    setMenuTarget(null)
    if (!itemsForList(visibleItems, id).length) {
      window.alert('Список пуст. Его нельзя поместить в архив.')
      return
    }
    setCompletionListId(id)
  }
  function confirmCompletion(id: ListId, mode: Exclude<CompletionMode, 'delete_list'>) {
    setCompletionListId(null)
    if (accountId === null) void completeLocalList(id, mode)
    else if (canComplete(id)) {
      if (localCopy || isDraft(id)) void queueLocalCompletion(id, mode)
      else onCompleteCloudList?.(id,mode,undefined,undefined,itemsForList(visibleItems,id))
    }
  }
  function requestDeletion(id: ListId) {
    if (listMutationBusy || !canDelete(id)) return
    setMenuTarget(null)
    if (accountId === null && !itemsForList(visibleItems, id).some(item => item.purchased)) {
      void deleteLocalList(false, id)
      return
    }
    setDeleteListId(id)
  }
  const primeOrigin=useRef(onPrimeListOrigin)
  primeOrigin.current=onPrimeListOrigin
  const activeRemoteId=cloudBoundLists[active]
  useEffect(()=>{
    if(accountId&&activeRemoteId&&cloudStatus==='connected')primeOrigin.current?.(active)
  },[accountId,active,activeRemoteId,cloudStatus,refreshRevision])
  // Only recovery changes this selection. Ordinary view preservation must not
  // override semantic navigation or change synchronization indicators.
  const latestBindings = useRef(cloudBoundLists)
  latestBindings.current = cloudBoundLists
  const latestContextLists = useRef(contextLists)
  latestContextLists.current = contextLists
  const semanticOrigin = semanticPresented?.origin ?? semanticPending?.origin
  const hasLostContext = !!semanticOrigin && (!activeContextAvailable ||
    (semanticOrigin.itemId ? semanticOrigin.itemId === editingId :
      semanticOrigin.listId === (cloudBoundLists[active] ?? active)))
  const clearLostEditor = useCallback(() => {
    setEditorExitMotion(false);setEditingId(null); setEditingName(''); setEditingQuantity(''); setEditingUnit('')
    setMenuTarget(null); setRenaming(null); setDraftRename(undefined)
    setDeleteListId(null); setCompletionListId(null); setPurchaseArchive(null)
    setNameConflict(undefined)
  }, [])
  useEffect(() => {
    if (semanticEnabled && semanticLoaded && hasLostContext && (semanticPresented || semanticPending))
      clearLostEditor()
  }, [semanticEnabled, semanticLoaded, hasLostContext, semanticPresented, semanticPending, clearLostEditor])
  const runSemanticAction = useCallback(async (action: 'present' | 'ack' | 'silent', key: string | null,
    originListId?: string | null) => {
    if (!accountId || !semanticGate.current.start()) return
    const lifetime = semanticLifetime.current
    const selectionRevision = explicitSelection.current.revision
    const alive = () => lifetime === semanticLifetime.current
    setSemanticBusy(true)
    setSemanticError('')
    if (action === 'ack') markSync('semantic-ack', 'start')
    try {
      if (action === 'present' && key) await storage.presentAccountSyncNotice(accountId, key)
      else {
        const result = await storage.acknowledgeAccountSyncNotice(accountId, action === 'silent' ? null : key)
        if (!alive()) return
        if (action === 'ack') markSync('semantic-ack', result.kind === 'wait' ? 'waiting' :
          result.kind === 'ignored' ? 'skipped' : 'ok')
        if (result.kind === 'wait' && action === 'ack' && key) {
          setDeferredAck(key)
          setSemanticError('Сообщение сохранено. Данные ещё уточняются.')
        } else if (result.kind === 'navigate') {
          setDeferredAck(undefined)
          // A new list may have been explicitly selected/created during a silent
          // recovery. Preserve that valid choice rather than overriding it.
          const current = latestActive.current
          if (newerLiveSelection(selectionRevision,explicitSelection.current,latestContextLists.current) ||
            (action === 'silent' && latestContextLists.current.some(row => row.id === current) &&
              originListId !== (latestBindings.current[current] ?? current))) {
            markSync('selection-recovery','skipped',{count:explicitSelection.current.revision})
            return
          }
          markSync('selection-recovery','queued',{count:selectionRevision})
          clearLostEditor()
          // Reset the lost context's entry before exposing its replacement.
          // The later durable-state read must not erase text entered there.
          setName(''); setItemNotice(''); setItemInputError('')
          pendingViewport.current = result.resetViewport ? { x: 0, y: 0, rail: 0 } : lastLiveViewport.current
          const id = localSyncListId(result.nextListId, latestBindings.current, latestContextLists.current)
          if (id !== null) {
            setActive(id)
            try { localStorage.setItem(workspaceKey + ':list', id) } catch { /* durable context is already stored */ }
          }
          setSemanticNavigation({...result,selectionRevision})
        } else if (result.kind === 'next-notice') {
          setDeferredAck(undefined)
          const current = await storage.readAccountSemanticState(accountId)
          const nextKey = current?.pending && noticeKey(current.pending)
          if (alive() && nextKey) await storage.presentAccountSyncNotice(accountId, nextKey)
        } else if (action === 'ack') setDeferredAck(undefined)
      }
    } catch {
      if (alive()) {
        if (action === 'ack') {
          markSync('semantic-ack', 'error')
          setDeferredAck(undefined)
        }
        setSemanticError('Не удалось сохранить состояние сообщения. Попробуйте ещё раз.')
      }
    } finally {
      if (alive()) {
        semanticGate.current.finish()
        setSemanticRefresh(value => value + 1)
        setSemanticBusy(false)
      }
    }
  }, [storage, accountId, workspaceKey, clearLostEditor])
  useEffect(() => {
    if (!semanticEnabled || !semanticLoaded || semanticBusy || semanticGate.current.running || showArchive || !semanticState?.ready ||
      !semanticState.evidence?.caughtUp) return
    const key = semanticPresented ? semanticNoticeKey : semanticPending ? noticeKey(semanticPending) : undefined
    const action = semanticPresented && key && key === deferredAck ? 'ack' : !semanticPresented && semanticPending
      ? key ? 'present' : 'silent' : undefined
    if (!action) return
    const attempt = JSON.stringify([accountId, refreshRevision, draftRevision, semanticState.evidence.position,
      action, key, semanticPending?.origin, semanticPending?.fate.nextListId])
    if (semanticAttempt.current === attempt) return
    semanticAttempt.current = attempt
    void runSemanticAction(action, key ?? null, semanticPending?.origin.listId)
  }, [semanticEnabled, semanticLoaded, semanticBusy, showArchive, semanticState, semanticPresented, semanticPending,
    semanticNoticeKey, deferredAck, accountId, refreshRevision, draftRevision, runSemanticAction])
  useEffect(() => {
    if (!semanticNavigation || !semanticLoaded || semanticPending || semanticPresented) return
    if (newerLiveSelection(semanticNavigation.selectionRevision,explicitSelection.current,contextLists)) {
      pendingViewport.current = null
      markSync('selection-recovery','skipped',{count:explicitSelection.current.revision})
      setSemanticNavigation(undefined)
      return
    }
    if (semanticState?.ready && semanticState.context?.listId !== semanticNavigation.nextListId) {
      pendingViewport.current = null
      setSemanticNavigation(undefined)
      return
    }
    const target = localSyncListId(semanticNavigation.nextListId, cloudBoundLists, contextLists)
    if (semanticNavigation.nextListId !== null && target === null) return
    if (semanticNavigation.nextListId === null && contextLists.length) {
      // A later update may already have created a live list. Never recreate deleted data.
      pendingViewport.current = null
      setSemanticNavigation(undefined)
      return
    }
    const next = target ?? ''
    if (latestActive.current !== next) {
      // If the target was not available at acknowledgement, this is the
      // actual list change. Do not clear the already-selected target again.
      setName(''); setItemNotice(''); setItemInputError('')
      setActive(next)
    }
    // Never auto-create a list after remote deletion of the last one.
    setSemanticNavigation(undefined)
  }, [semanticNavigation, semanticLoaded, semanticPending, semanticPresented, semanticState, cloudBoundLists, contextLists])
  useLayoutEffect(() => {
    const target = pendingViewport.current
    if (!target || semanticNavigation || semanticPending || semanticPresented || shopping.loading) return
    pendingViewport.current = null
    scrollWorkspaceTo(target.x, target.y)
    if (listRail.current) listRail.current.scrollLeft = target.rail
  }, [semanticNavigation, semanticPending, semanticPresented, active, shopping.loading])
  // Run after semantic viewport restoration. An actual change supersedes
  // an older pending intent; ordinary Pull and manual scrolling do not.
  useLayoutEffect(() => {
    const intent = selectionReveal.current
    if (intent.id !== active) selectionReveal.current = {id:active,pending:true}
    const current = selectionReveal.current
    const rail = listRail.current
    if (showArchive || !rail) return
    if (activationLocked || (accountId === null ? localLists === null : !syncView.inventoryReady) ||
        (semanticEnabled && (!semanticLoaded || semanticPending || semanticPresented || semanticNavigation)) ||
        pendingViewport.current) return
    const previousRail = archivedRail.current
    archivedRail.current = null
    if (!current.pending) {
      if (previousRail?.id === active) rail.scrollTo({left:previousRail.left,behavior:'instant'})
      return
    }
    // A hidden pending card is not a request to change the selected list.
    if (activeHiddenByIntent) { current.pending = false; return }
    if (!activeVisible || revealCard || renameReveal || movingCard.current) return
    if (revealClippedCard(rail, active)) current.pending = false
  })
  const editingItem = recoveredEditor ? undefined : rows.find(item => item.id === editingId)
  const deletionItems = deleteListId ? itemsForList(visibleItems, deleteListId) : []
  const hasMarkedItems = deletionItems.some(item => item.purchased)
  const remaining = visibleItems.filter(item => item.listId === active && !item.purchased &&
    !listConflicts.some(conflict => conflict.item.id === item.id)).length
  const list = visibleLists.find(list => list.id === active)
  const menuList = menuTarget && visibleLists.find(row => row.id === menuTarget.id)
  const renameList = renaming && visibleLists.find(row => row.id === renaming)
  async function submitListEdit(event: FormEvent) {
    event.preventDefault()
    if (activationLocked || !renameList || !renameName.trim() || listSaveInFlight.current || listLocked(renameList.id)) return
    listSaveInFlight.current = true
    setSavingList(true)
    setListError(null)
    try {
      const name = symbolOnly ? renameList.name : renameName.trim()
      if (accountId === null) {
        if (!await updateLocalList(renameList.id, symbolOnly ? null : name, editListSymbol)) return
      } else if (editingDraftOperation.current !== undefined) {
        await storage.editUnsentAccountDraft(accountId, renameList.id, editingDraftOperation.current,
          { ...(symbolOnly ? {} : { name }), symbol: editListSymbol })
        setDrafts(await storage.readAccountDraftLists(accountId))
        refreshDrafts()
      } else {
        const savingSymbol = editListSymbol !== renameList.symbol
        const remoteId = cloudBoundLists[renameList.id]
        if (savingSymbol && !remoteId) throw new Error('Локальная копия списка ещё не готова.')
        if (name !== renameList.name && !await changeList('rename', renameList.id, name)) return
        if (savingSymbol) {
          if (cloudListSymbolsEnabled() || storage.scOrdinary) {
            if (!await changeList('symbol', renameList.id, editListSymbol))
              throw new Error('Пиктограмма не сохранена. Проверьте подключение и повторите.')
          } else await storage.setAccountListSymbol(accountId, renameList.id, remoteId, editListSymbol)
          setAccountSymbols(previous => ({ ...previous, [renameList.id]: editListSymbol }))
        }
      }
      if (!symbolOnly && name !== renameList.name && latestActive.current === renameList.id)
        setRenameReveal({ id: renameList.id, selectionRevision: explicitSelection.current.revision })
      setRenaming(null)
    } catch (error) {
      setListError(error instanceof Error ? error.message : 'Не удалось сохранить список.')
    } finally {
      listSaveInFlight.current = false
      setSavingList(false)
    }
  }
  function openRename(row: (typeof visibleLists)[number], onlySymbol = false) {
    setListError(null)
    editingDraftOperation.current = drafts.find(draft => draft.id === row.id)?.operationId
    setSymbolOnly(onlySymbol)
    setEditListSymbol(row.symbol)
    setRenameName(row.name)
    setRenaming(row.id)
    setMenuTarget(null)
  }
  function toggleListMenu(id: ListId, source: 'card' | 'heading' | 'completion', anchor: HTMLElement) {
    const rect = anchor.getBoundingClientRect()
    const completionMenuHeight = 208
    const top = source === 'completion'
      ? (rect.bottom + 8 + completionMenuHeight <= window.innerHeight - 8
          ? rect.bottom + 8 : Math.max(8, rect.top - completionMenuHeight - 8))
      : Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - 340))
    setMenuPosition({
      top,
      left: Math.max(12, Math.min(rect.right - 280, window.innerWidth - 292)),
    })
    setMenuTarget(menuTarget?.id === id && menuTarget.source === source ? null : { id, source })
  }
  const createListTile = <button type="button" className="create-list-tile" aria-label="Новый список"
    disabled={activationLocked || creatingList || cloudListBusy || (accountId === null ? localLists === null : !draftsRead || (!localCopy && !onCreateCloudList))}
    onClick={() => void createNewList()}>
    <span className="create-plus" aria-hidden="true">+</span><span className="list-name">Новый список</span>
  </button>
  function listIndicator(row: (typeof visibleLists)[number]) {
    const indicator = cardSync.get(row.id)
    const listOperation = operations.find(value => value.localListId === row.id)
    const conflict = accountId !== null && syncRows.some(value=>value.state==='conflict' && value.listIds.includes(row.id))
    const state: DisplaySyncIndicatorState | undefined = conflict ? 'conflict' : listOperation?.phase === 'error' || indicator?.state === 'error' ? 'error'
      : listOperation?.phase === 'running' || indicator?.state === 'running' ? 'running'
      : listOperation?.phase === 'queued' || indicator?.state === 'waiting' ? 'waiting' : indicator?.state
    const action = accountId && (state==='conflict'||state==='error'||state==='waiting') ? () => setSyncEntry({listId:row.id}) : undefined
    return { indicator, state, action }
  }
  const openIndicator = list ? listIndicator(list) : undefined
  function menuTrigger(row: (typeof visibleLists)[number], source: 'card' | 'heading') {
    const intent = listIntent(row.id)
    if (intent==='delete'||intent==='complete'||intent==='archive_purchased'||intent==='merge')
      return <span className="menu-trigger list-intent-mark" role="img" aria-label={intent==='delete'?'Удаление списка ожидает подтверждения':intent==='merge'?'Объединение списков ожидает подтверждения':'Завершение списка ожидает подтверждения'}>{intent==='delete'?'X':intent==='merge'?'⇄':'▣'}</span>
    return <button type="button" className="menu-trigger"
      aria-label={source === 'heading' ? 'Действия со списком' : `Действия со списком «${row.name}»`}
      aria-expanded={menuTarget?.id === row.id && menuTarget.source === source} aria-haspopup="menu"
      onClick={event => toggleListMenu(row.id, source, event.currentTarget)}>⋯</button>
  }
  async function submitPurchase() {
    if (!list || activeListLocked) return
    if (!canWriteItems(active)) return
    shopping.clearError()
    setItemNotice('')
    setItemInputError('')
    const result = await shopping.add(active, name)
    if (!result) return
    if (result.validationError) { setItemInputError(result.validationError); return }
    if (result.saved) setName('')
    if (result.skipped?.length) setItemNotice(result.saved
      ? `Пропущены товары, которые уже есть в списке: ${result.skipped.join(', ')}.`
      : `В списке уже есть: ${result.skipped.join(', ')}.`)
  }
  async function saveEdit(event: FormEvent, item: typeof shopping.items[number]) {
    event.preventDefault()
    if (activationLocked || activeListLocked || itemSyncLocked(item, true)) return
    try{
      const draft=await editorWrite.current
      const base = editorBase.current
      const original = storage.scOrdinary && base ? draft?.original ??
        { name: base.item.name, quantity: base.item.quantity?.toString() ?? '', unit: base.item.unit ?? '' } : undefined
      const name = original && original.name === editingName ? item.name : editingName
      const amountEdited = !original || original.quantity !== editingQuantity || original.unit !== editingUnit
      const quantity = amountEdited ? (editingQuantity.trim() ? Number(editingQuantity) : undefined) : item.quantity
      const unit = amountEdited ? editingUnit : item.unit
      if (await shopping.edit(item, name, quantity, unit, draft)) {
        if(accountId&&draft)await storage.discardAccountEditorDraft(accountId,draft,false)
        editorBase.current=undefined
        editorWrite.current=Promise.resolve(undefined)
        setEditorExitMotion(true);setEditingId(null);setEditingName('');setEditingQuantity('');setEditingUnit('')
        setSemanticRefresh(value=>value+1)
      }
    }catch(error){setEditorError((error as Error).message)}
  }
  return <WorkspaceViewport scope={JSON.stringify([workspaceKey, active, showArchive, sort, cardSize, contentSize])}
    overlay={JSON.stringify([editingId, renaming, settingsOpen, deleteListId,
      completionListId, !!purchaseArchive, nameConflict, !!syncEntry])}
    layoutKey={JSON.stringify([refreshRevision, draftRevision, cloudStatus, visibleLists.map(row => [row.id, row.name, row.kind, row.symbol]),
      rows.map(row => [row.id, row.name, row.quantity, row.unit, row.purchased]), listConflicts.map(row => [row.operationId, row.item.name]),
      activeNameConflicts.map(group => group.map(row => [row.id, row.name])), notice?.at, completionError, cloudListError,
      listError, shopping.error, semanticError, itemNotice, itemInputError,
      displayedOperations.map(row => [row.localListId, row.phase, row.message])])}
    preserve={accountId !== null && activeVisible && !showArchive && !shopping.loading &&
      !semanticPending && !semanticPresented && !semanticNavigation && !pendingViewport.current &&
      !revealCard && !renameReveal && !movingCard.current}
    className={`shopping-e4 content-${contentSize}`} onTouchStart={startSwipe} onTouchEnd={endSwipe}>
    <header>
      <div className="workspace-topbar">
        <button className="settings-trigger" type="button" aria-label="Настройки"
          aria-expanded={settingsOpen} onClick={event => openSettings(event.detail === 0)}>☰</button>
        {headerActions}
      </div>
      <div className="header-copy"><h1>Надо купить</h1><p>Версия {version}</p></div>
    </header>
    {activationLocked && <p role="status">Проверяем актуальность списков…</p>}
    {accountId && syncEntry && <SyncWorkspace rows={activationLocked ? syncRows.map(row=>({...row,actions:row.actions?.map(action=>({...action,disabled:action.disabled||!action.id.startsWith('open-')}))})) : syncRows} readiness={syncReadiness} entry={syncEntry}
      accountRecovery={onRetryAccountSync && itemSyncOnline && (
        profileSyncState === 'checking' || profileSyncState === 'unavailable' ||
        !syncRows.some(row => row.actions?.some(action => action.label === 'Повторить синхронизацию'))
      ) ? {
        label: profileSyncState === 'checking' || profileSyncState === 'unavailable' ? 'Повторить проверку аккаунта' : 'Повторить синхронизацию',
        status: profileSyncState === 'checking' ? 'Проверяем облачный аккаунт…' :
          profileSyncState === 'unavailable' ? 'Временно не удалось подтвердить облачный аккаунт.' :
          profileSyncState === 'syncing' ? 'Синхронизация…' : undefined,
        run: onRetryAccountSync,
      } : undefined} onClose={()=>{setSyncEntry(undefined);setIntentReview(undefined);setLateReview(undefined)}} onAction={workspaceAction}/>}
    {settingsOpen && <WorkspaceDialog
      className={settingsKeyboardFocus ? 'settings-panel keyboard-focus' : 'settings-panel'}
      label="Настройки приложения" onDismiss={() => setSettingsOpen(false)}
      onPointerDownCapture={() => setSettingsKeyboardFocus(false)}
      onKeyDownCapture={event => {
        if (event.key === 'Tab' || event.key.startsWith('Arrow') || event.key === ' ') setSettingsKeyboardFocus(true)
      }}>
      <h2>Настройки</h2>
      <fieldset><legend>Размер карточек списков</legend>
        <label><input type="radio" name="card-size" checked={draftCardSize === 'standard'} onChange={() => setDraftCardSize('standard')}/> Стандартный (горизонтальная лента)</label>
        <label><input type="radio" name="card-size" checked={draftCardSize === 'large'} onChange={() => setDraftCardSize('large')}/> Крупный (горизонтальная лента)</label>
      </fieldset>
      <fieldset><legend>Размер содержимого списка покупок</legend>
        <label><input type="radio" name="content-size" checked={draftContentSize === 'standard'} onChange={() => setDraftContentSize('standard')}/> Стандартный</label>
        <label><input type="radio" name="content-size" checked={draftContentSize === 'large'} onChange={() => setDraftContentSize('large')}/> Крупный</label>
      </fieldset>
      <label><input type="checkbox" checked={draftShowPending} onChange={event=>setDraftShowPending(event.target.checked)}/> Отображать удаляемые/завершенные элементы до синхронизации</label>
      <button type="button" onClick={() => { setSettingsOpen(false); onOpenProfileMenu() }}>Настройка профиля</button>
      {syncDiagnosticsEnabled && <SyncDiagnosticsControl />}
      <div className="dialog-buttons">
        <button type="button" onClick={() => setSettingsOpen(false)}>
          {draftCardSize === cardSize && draftContentSize === contentSize && draftShowPending === showPendingElements ? 'Закрыть' : 'Отмена'}
        </button>
        <button type="button" disabled={draftCardSize === cardSize && draftContentSize === contentSize && draftShowPending === showPendingElements} onClick={() => {
          chooseCardSize(draftCardSize)
          chooseContentSize(draftContentSize)
          setShowPendingElements(draftShowPending)
          try { localStorage.setItem('shopping-show-pending-elements',String(draftShowPending)) } catch { /* storage disabled */ }
          setSettingsOpen(false)
        }}>Сохранить</button>
      </div>
    </WorkspaceDialog>}
    {(accountId === null || cloudArchive) && <div className="section-switch" aria-label="Разделы приложения"><button type="button" aria-label="Основные списки" aria-current={!showArchive ? 'page' : undefined} className={!showArchive ? 'current' : ''} onClick={() => setShowArchive(false)}>●</button><button type="button" aria-label={`Архив, ${accountId === null ? archives.length : (cloudArchiveCount ?? 0)} завершённых списков`} aria-current={showArchive ? 'page' : undefined} className={showArchive ? 'current' : ''} onClick={openArchive}>●</button></div>}
    {!showArchive && <nav ref={listRail} className={`lists-grid ${cardSize} list-rail`} aria-label="Списки покупок"
      onTouchStart={event => {
        railTouch.current = event.touches.length === 1 ? {x:event.touches[0].clientX,y:event.touches[0].clientY} : null
      }}
      onTouchMove={event => {
        const start = railTouch.current
        if (!start || event.touches.length !== 1) return
        const dx = Math.abs(event.touches[0].clientX-start.x), dy = Math.abs(event.touches[0].clientY-start.y)
        if (dx > 4 && dx > dy) cancelSelectionReveal()
      }}
      onWheel={event => { if (Math.abs(event.deltaX)>0 || (event.shiftKey && Math.abs(event.deltaY)>0)) cancelSelectionReveal() }}
      onPointerDown={event => { if (event.target === event.currentTarget) cancelSelectionReveal() }}
      onKeyDown={event => { if (['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) cancelSelectionReveal() }}>
      {visibleLists.map((row, index) => {
        const { indicator, state, action } = listIndicator(row)
        const conflict = itemConflicts.find(value => value.localListId === row.id)
        return <div className="list-tile" data-list-id={row.id} key={row.id}>
        <button className="list-select" title={row.name} aria-pressed={active===row.id} onClick={() => { selectExplicitList(row.id);setName('');setItemNotice('');setMenuTarget(null) }}><span className="list-symbol" aria-hidden="true">{row.symbol}</span><span className="list-name-wrap"><span className="list-name">{row.name}</span></span></button>
        {state && <SyncIndicator key={state + ':' + (state === 'success' ? indicator?.since : '')}
          state={state} since={indicator?.since} name={row.name} onError={action} onWaiting={action} onConflict={action}/>}
        <div className="menu-anchor">{menuTrigger(row, 'card')}</div>
        {active === row.id && <div className="list-rail-controls" role="group" aria-label="Порядок выбранного списка">
          {([-1, 1] as const).map(direction => {
            const target = visibleLists[index + direction]
            return <button key={direction} type="button" className={direction === -1 ? 'move-left' : 'move-right'}
              aria-label={direction === -1 ? 'Переместить список влево' : 'Переместить список вправо'}
              disabled={!target || listActionsBusy || isDraft(row.id) || isDraft(target.id) || listLocked(row.id) || listLocked(target.id)}
              onClick={event => {
                const tile = event.currentTarget.closest('.list-tile')
                if (tile) void moveCard(row.id, direction, tile.getBoundingClientRect().left)
              }}>
              <span aria-hidden="true" />
            </button>
          })}
        </div>}
        {conflict && !state && <span className="list-conflict-marker" role="img" title="Конфликт удаления товара" aria-label="Конфликт удаления товара">!</span>}
        {accountId === null && nameConflicts.some(group => group[0].listId === row.id) && <span className="list-conflict-marker" role="img"
          title="Совпадение названий товаров" aria-label="Совпадение названий товаров">!</span>}
      </div>})}
      <div className="list-create-control rail-create">{createListTile}</div>
    </nav>}
    {!showArchive && displayedOperations.length > 0 && <ul className="list-operation-statuses" aria-label="Операции со списками">
      {displayedOperations.map(operation => <li key={operation.localListId}>
        <p role={operation.phase === 'error' ? 'alert' : 'status'}>
          {operation.phase === 'running' && <span className="list-operation-spinner" aria-hidden="true" />}
          {operation.phase === 'error' ? `«${operation.name}». ${operation.message}` :
            operation.phase === 'queued' ? `«${operation.name}» ожидает синхронизации` :
            `${operation.mode === 'delete_list' ? 'Удаляем' : operation.mode === 'archive_purchased' ? 'Архивируем покупки из' : 'Завершаем'} «${operation.name}»…`}
        </p>
        {operation.retry && <button type="button" disabled={activationLocked} onClick={operation.retry}>Повторить</button>}
        {operation.dismiss && <button type="button" disabled={activationLocked} onClick={() => void operation.dismiss?.()}>{operation.phase === 'queued' || operation.retry ? 'Отменить операцию' : 'Закрыть'}</button>}
      </li>)}
    </ul>}
    {!showArchive && menuTarget && menuList && createPortal(<>
      <button type="button" className="menu-dismiss" aria-label="Закрыть меню" onClick={() => setMenuTarget(null)}/>
      {menuTarget.source === 'completion' ? <div className="list-menu" role="menu" aria-label="Завершение" style={{ ...menuPosition, maxHeight: `calc(100dvh - ${menuPosition.top + 8}px)` }}>
        <button type="button" role="menuitem" disabled={!canMarkAll(menuList.id, true)}
          onClick={() => void markAll(menuList.id, true)}>Отметить всё купленным</button>
        <button type="button" role="menuitem" disabled={!canMarkAll(menuList.id, false)}
          onClick={() => void markAll(menuList.id, false)}>Снять все отметки</button>
        <div className="menu-separator"/>
        <button type="button" role="menuitem" disabled={listMutationBusy || !canComplete(menuList.id) ||
          !itemsForList(visibleItems, menuList.id).some(item => item.purchased)} onClick={() => {
          const itemIds = itemsForList(visibleItems, menuList.id).filter(item => item.purchased).map(item => item.id)
          setMenuTarget(null)
          setPurchaseArchive({ listId: menuList.id, itemIds })
        }}>
          <svg aria-hidden="true" className="completion-icon" viewBox="0 0 24 24">
            <path d="M3 2h8v8H3zM3 14h8v8H3zM5 6l2 2 6-6M5 18l2 2 6-6M15 6h6m-6 12h6" />
          </svg>
          Завершить покупки
        </button>
        <button type="button" role="menuitem" disabled={listMutationBusy || !canComplete(menuList.id)}
          onClick={() => requestCompletion(menuList.id)}>
          <svg aria-hidden="true" className="completion-icon" viewBox="0 0 24 24">
            <path d="M8 4H5v18h14V4h-3M8 2h8v5H8zM8 14l3 3 5-6" />
          </svg>
          Завершить список
        </button>
      </div> :       <div className="list-menu" role="menu" aria-label="Действия со списком" style={{ ...menuPosition, maxHeight: `calc(100dvh - ${menuPosition.top + 8}px)` }}>
        <button disabled={!canEditMetadata(menuList.id) || listActionsBusy || listLocked(menuList.id)} role="menuitem" onClick={() => openRename(menuList)}>✎ Переименовать</button>
        <button disabled={!canEditMetadata(menuList.id) || listActionsBusy || listLocked(menuList.id)} role="menuitem"
          onClick={() => openRename(menuList, true)}>Изменить пиктограмму</button>
        <div className="menu-separator"/>
        <button disabled={listMutationBusy || !canDelete(menuList.id)} role="menuitem" className="danger"
          onClick={() => requestDeletion(menuList.id)}>▤ Удалить список</button>
      </div>}
    </>, document.body)}
    {!showArchive && !storage.scOrdinary && drafts.map(draft => draft.equivalenceProtocol&&(draft.creationConflict||draft.creationReceipt) ? <div className="list-operation-statuses" key={draft.id}>
      <p role="status">«{draft.name}»: {draft.creationDecision||draft.creationReceipt?'решение ожидает синхронизации':'требуется решение о совпадении списков'}.</p>
      <button type="button" onClick={()=>setSyncEntry({listId:draft.id})}>Открыть синхронизацию</button>
    </div> : draft.nameConflict ? <div className="list-operation-statuses" key={draft.id}>
      <p role="alert">В облаке уже есть список «{draft.name}». Выберите новое имя для локального списка.</p>
      <button type="button" disabled={activationLocked} onClick={() => { setDraftRename(draft); setDraftName(draft.name); setListError(null) }}>Переименовать локальный список</button>
    </div> : <p role="status" key={draft.id}>«{draft.name}» ожидает создания в облаке.</p>)}
    {draftRename && accountId && <WorkspaceDialog label={draftRename.equivalenceProtocol?'Сохранить оба списка':'Переименовать локальный список'} className="create-dialog"
      onDismiss={() => { if (!creatingList) setDraftRename(undefined) }}>
      <h2>{draftRename.equivalenceProtocol?'Сохранить оба списка':'Переименовать локальный список'}</h2>
      <form onSubmit={async event => {
        event.preventDefault()
        if (activationLocked || creatingList) return
        setCreatingList(true)
        try {
          if(draftRename.equivalenceProtocol){
            if(!draftRename.creationConflict||localCopy||!itemSyncOnline||cloudStatus!=='connected')throw new Error('Облако недоступно.')
            if([...accountCloudLists,...drafts].some(row=>row.id!==draftRename.id&&listEquivalenceNameKey(row.name)===listEquivalenceNameKey(draftName)))throw new Error('Имя уже занято. Выберите другое.')
            await storage.queueAccountDraftCreationDecision(accountId,draftRename.id,draftRename.operationId,draftRename.creationConflict.candidate,'separate',draftName)
            setDrafts(await storage.readAccountDraftLists(accountId))
          }else await storage.saveAccountDraftList(accountId, { ...draftRename, name: draftName })
          setListError(null)
          setDraftRename(undefined)
          refreshDrafts()
        } catch (error) {
          setListError(error instanceof Error ? error.message : 'Не удалось переименовать список.')
        } finally { setCreatingList(false) }
      }}>
        <label>Новое имя<input value={draftName} onChange={event => setDraftName(event.target.value)} maxLength={120} required /></label>
        {listError && <p role="alert">{listError}</p>}
        <button type="submit" disabled={activationLocked || creatingList || !draftName.trim()}>Сохранить</button>
        <button type="button" disabled={creatingList} onClick={() => setDraftRename(undefined)}>Отмена</button>
      </form>
    </WorkspaceDialog>}
    {renameList && canEditList && <WorkspaceDialog
      label={symbolOnly ? 'Изменить пиктограмму' : 'Переименовать список'} className="create-dialog"
      onDismiss={() => { if (!savingList) setRenaming(null) }}>
      <h2>{symbolOnly ? 'Изменить пиктограмму' : 'Переименовать список'}</h2>
      <form onSubmit={event => void submitListEdit(event)}>
        {!symbolOnly && <>
          <label htmlFor="rename-name">Название списка</label>
          <div className="rename-input">
            <input ref={renameInput} id="rename-name" maxLength={120} value={renameName} disabled={savingList}
              onChange={event => setRenameName(event.target.value)}/>
            <button type="button" aria-label="Очистить название" disabled={savingList} onMouseDown={event => event.preventDefault()} onClick={() => {
              setRenameName('')
              renameInput.current?.focus({ preventScroll: true })
            }}>🧹</button>
          </div>
        </>}
        <ListSymbolPicker value={editListSymbol} onChange={setEditListSymbol} disabled={savingList}/>
        <div className="dialog-buttons">
          <button type="button" disabled={savingList} onClick={() => setRenaming(null)}>Отмена</button>
          <button disabled={savingList || listActionsBusy || !renameName.trim()}>Сохранить</button>
        </div>
        {(listError || (!symbolOnly && cloudListError)) && <p role="alert">{listError || cloudListError}</p>}
      </form>
    </WorkspaceDialog>}
    {cloudListError && !renaming && <p role="alert">{cloudListError}</p>}
    {archivePriority && accountId ? <ArchivePriorityNotice key={accountId+':'+archivePriority.key} count={archivePriority.count} onPresented={acknowledgePriority}/> :
      notice && <ListActionNotice key={notice.at} message={notice} />}
    {completionError && <p role="alert" className="error">{completionError}</p>}
    {listError && !renaming && !draftRename && <p role="alert" className="error">{listError}</p>}
    {!showArchive && localCopy && queuedMerges.some(row => row.target.localListId === active) &&
      <p role="status">Объединение будет отправлено при синхронизации аккаунта.</p>}
    {showArchive && accountId !== null && cloudArchive ? cloudArchive : showArchive && accountId === null ? <PurchaseHistory snapshots={archives} /> : visibleLists.length === 0 || (semanticEnabled && !list) ? <section aria-labelledby="list-title">
      <h2 id="list-title">Списки покупок</h2>
      {activeHiddenByIntent ? <><p role="status">Список скрыт до подтверждения операции. Можно выбрать другой список или открыть синхронизацию.</p><button type="button" onClick={()=>setSyncEntry({listId:active})}>Открыть синхронизацию</button></> : <p>{visibleLists.length ? 'Выберите список.' : 'Чтобы добавить товары, создайте список.'}</p>}
    </section> : <section aria-labelledby="list-title">
      <ListHeading name={list?.name ?? 'Списки покупок'} remaining={remaining}
        indicators={list && cloudStatus && <ListIndicators cloudStatus={cloudStatus}/>}
        syncHint={!!list && cloudStatus === 'signed-out'}
        rename={list ? { disabled: !canEditMetadata(list.id) || !!listActionsBusy || activeListLocked, open: () => openRename(list) } : undefined}
        actions={list && <div className="list-toolbar" aria-label="Управление текущим списком">
          <span className="open-list-sync-slot">{openIndicator?.state && <SyncIndicator openList state={openIndicator.state}
            since={openIndicator.indicator?.since} name={list.name} onError={openIndicator.action} onWaiting={openIndicator.action} onConflict={openIndicator.action}/>}</span>
          <button type="button" aria-label="Завершить список" title="Завершить список"
            aria-haspopup="menu" aria-expanded={menuTarget?.source === 'completion' && menuTarget.id === list.id}
            disabled={completionDisabled} onClick={event => toggleListMenu(list.id, 'completion', event.currentTarget)}>✓</button>
          {menuTrigger(list, 'heading')}
        </div>}/>
      {purchaseArchive && <WorkspaceDialog label="Завершить покупки" className="create-dialog" onDismiss={() => setPurchaseArchive(null)}>
        <h2>Завершить покупки</h2>
        <p>Отмеченные покупки будут перемещены из текущего списка в архив. Список и остальные товары останутся.</p>
        <p>Отмечено: {purchaseArchive.itemIds.length}</p>
        <div className="dialog-buttons">
          <button type="button" disabled={listMutationBusy || !canComplete(purchaseArchive.listId)} onClick={() => {
            const { listId, itemIds } = purchaseArchive
            setPurchaseArchive(null)
            if (accountId === null) void completeLocalList(listId, 'archive_purchased', itemIds)
            else if (localCopy || isDraft(listId)) void queueLocalCompletion(listId, 'archive_purchased', itemIds)
            else onCompleteCloudList?.(listId,'archive_purchased',undefined,itemIds,itemsForList(visibleItems,listId))
          }}>Завершить отмеченные</button>
          <button type="button" onClick={() => setPurchaseArchive(null)}>Отмена</button>
        </div>
      </WorkspaceDialog>}
      {completionListId && canComplete(completionListId) && <div className="dialog-backdrop"><section className="rename-dialog create-dialog" role="dialog" aria-modal="true" aria-labelledby="cloud-completion-title"><h2 id="cloud-completion-title">Завершить список</h2><div className="dialog-buttons">
        <button type="button" disabled={shopping.loading || shopping.busy} onClick={()=>confirmCompletion(completionListId, 'marked_only')}>Завершить: отмеченные</button>
        <button type="button" disabled={shopping.loading || shopping.busy} onClick={()=>confirmCompletion(completionListId, 'all_purchased')}>Завершить: всё куплено</button>
        <button type="button" disabled={shopping.loading || shopping.busy} onClick={()=>confirmCompletion(completionListId, 'none_purchased')}>Завершить: ничего не куплено</button>
        <button type="button" onClick={()=>setCompletionListId(null)}>Отмена</button></div></section></div>}
        {deleteListId && canDelete(deleteListId) && <div className="dialog-backdrop">

          <section role="dialog" aria-modal="true" aria-labelledby="cloud-delete-title" className="rename-dialog">
            <h2 id="cloud-delete-title">Удалить список?</h2>
            <p>{deletionItems.length ? 'Товары из списка будут удалены.' : 'Список пуст.'}</p>
            {hasMarkedItems && <p>Отмеченные товары не попадут в историю покупок и будут удалены без записи в архив. Чтобы сохранить их, сначала завершите список.</p>}
            <div className="dialog-buttons">
              {hasMarkedItems && <button type="button" onClick={() => {
                setDeleteListId(null)
                confirmCompletion(deleteListId, 'marked_only')
              }}>Завершить отмеченные</button>}
              <button type="button" onClick={() => setDeleteListId(null)}>Отмена</button>
              <button type="button" className="danger" disabled={shopping.loading || shopping.busy} onClick={() => {
                setDeleteListId(null)
                if (accountId === null) void deleteLocalList(true, deleteListId)
                else if (localCopy || storage.scOrdinary&&isDraft(deleteListId)) void queueLocalCompletion(deleteListId, 'delete_list', undefined, hasMarkedItems)
                else onCompleteCloudList?.(deleteListId,'delete_list',hasMarkedItems,undefined,itemsForList(visibleItems,deleteListId))
              }}>Удалить</button>
            </div>
          </section>
        </div>}

      {activeListLocked && <p role="status">Обычные действия недоступны до завершения операции или её безопасной отмены. <button type="button" onClick={()=>setSyncEntry({listId:active})}>Открыть синхронизацию</button></p>}
      {list && !activationLocked && !canWriteItems(active) && <p role="status">Облачный список доступен для просмотра. Добавление товаров станет доступно после подтверждённой привязки к локальному хранилищу.</p>}
      {/* Purchase entry is not a native submitted form or a contact field. Keep native text prediction. */}
      <div><div className="input-row"><textarea autoComplete="off" autoCorrect="on" autoCapitalize="sentences" spellCheck inputMode="text" aria-label="Что нужно купить? (можно несколько строк)" value={name} onChange={event => {setName(event.target.value);setItemNotice('');setItemInputError('');shopping.clearError()}} placeholder="Добавьте покупку" rows={2} disabled={activationLocked || shopping.loading || shopping.busy || activeListLocked}/><button type="button" className="add" onClick={() => void submitPurchase()} disabled={shopping.loading || shopping.busy || activeListLocked || !name.trim() || !canWriteItems(active)} aria-label="Добавить товар">+</button></div><div className="item-sort-row">{(rows.length > 1 || sort !== 'recent') && <label className="item-sort" title="Сортировка товаров">
            <svg aria-hidden="true" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 6h9M4 12h7M4 18h5M17 5v14m-3-3 3 3 3-3"/>
            </svg>
            <select aria-label="Сортировка товаров" value={sort} onChange={event => void changeItemSort(active,event.target.value as ItemSort)}>
              <option value="recent">Сначала новые</option>
              <option value="name-asc">По названию: А–Я</option>
              <option value="name-desc">По названию: Я–А</option>
              <option value="quantity-asc">По количеству: по возрастанию</option>
              <option value="quantity-desc">По количеству: по убыванию</option>
            </select>
          </label>}</div>{itemInputError && <p className="field-error" role="alert">{itemInputError}</p>}{itemNotice && <p className="field-error" role="status">{itemNotice}</p>}</div>
      {shopping.readError && !editingItem && <div role="alert" className="error">{shopping.readError}<button onClick={() => void shopping.reload()} disabled={shopping.busy || shopping.loading}>Повторить загрузку</button></div>}
      {writeNotice && !editingItem && <div role="alert" className="item-write-notice">{writeNotice}</div>}
      {listConflicts.length > 0 && <ul className="item-conflicts" aria-label="Конфликты удаления">
        {listConflicts.map(conflict => <li key={conflict.operationId}><button type="button" onClick={() => {
          setSyncEntry({listId:conflict.localListId,itemId:conflict.item.id})
        }}><span className="item-conflict-sync"><SyncIndicatorIcon state="conflict"/></span><strong>{conflict.item.name}</strong><span>{conflict.deleted === 'cloud'
          ? 'Удалён в облаке, изменён здесь' : 'Удалён здесь, изменён в облаке'}</span></button></li>)}
      </ul>}
      {activeNameConflicts.length > 0 && <ul className="item-conflicts" aria-label="Совпадения названий">
        {activeNameConflicts.map(group => {
          const key = itemNameKey(group[0].name)
          return <li key={key}><button type="button" disabled={listMutationBusy || activeListLocked}
            onClick={() => accountId ? setSyncEntry({listId:active,itemId:group[0].id}) : setNameConflict({ listId: active, key })}>
            <span className="item-conflict-sync"><SyncIndicatorIcon state={accountId?'conflict':'error'}/></span><strong>{group[0].name}</strong><span>Совпадение названий · {group.length} позиции</span>
          </button></li>
        })}
      </ul>}
      {syncView.cancellationNotice && accountId && <p role="status">{syncView.cancellationNotice}
        <button type="button" onClick={() => storage.listSyncLedger.dismissCancellationNotice(accountId)}>Понятно</button></p>}
      {shopping.loading ? <p role="status">Загружаем покупки…</p> : rows.length === 0 ? (listConflicts.length || activeNameConflicts.length ? null : <div className="empty"><h3>Здесь начинается ваш список</h3><p>Добавьте первый товар в поле выше.</p></div>) : <ul>{rows.map(item => {
        const intent = completionIntents.get(item.id)
        const specific = intentItemIndicators.get(item.id)
        const sync = syncView.items.get(item.id) ?? (intent && !specific ? cardSync.get(item.listId) : undefined)
        const state = itemIndicatorState(sync?.state,specific)
        const deleting = pendingDeletionIds.has(item.id) || intent==='delete'
        const completing = !deleting && !!intent
        const pendingKind = !deleting && !completing && (state === 'waiting' || state === 'running')
          ? pendingItemKind.get(item.id) : undefined
        const disabled = deleting || completing || shopping.busy || activeListLocked || itemSyncLocked(item, true)
        const itemText = item.name + (item.quantity !== undefined || item.unit ? ` · ${[item.quantity, item.unit].filter(value => value !== undefined).join(' ')}` : '')
        return <li key={item.id} data-item-id={item.id} className={deleting ? 'item-pending-delete' : completing ? 'item-pending-complete' : item.purchased ? 'purchased' : ''}>
          {deleting ? <div className="item"><span className="pending-delete-mark" role="img" aria-label="Удаление ожидает подтверждения">X</span><span className="pending-delete-text">{itemText}</span></div>
            : completing ? <div className="item"><span className="pending-complete-mark" role="img" aria-label={intent==='archive'?'Архивирование ожидает подтверждения':'Завершение ожидает подтверждения'}>▣</span><span className="pending-complete-text">{itemText}</span></div>
            : <label className="item" data-pending-edit={pendingKind}><input type="checkbox" checked={item.purchased} disabled={disabled}
              aria-label={pendingKind ? itemText : undefined}
              aria-description={pendingKind === 'add' ? 'Покупка ожидает добавления в облако' : pendingKind === 'edit' ? 'Изменение ожидает синхронизации' : undefined}
              onChange={() => { if (!disabled) void shopping.toggle(item) }}/><span>{itemText}</span></label>}
          <button type="button" aria-label={`Изменить ${item.name}`} disabled={disabled}
            onClick={() => {
              if(disabled||storedEditor)return
              shopping.clearError();setEditorError('')
              const listId=cloudBoundLists[item.listId]
              editorBase.current=listId?{id:crypto.randomUUID(),item,listId}:undefined
              setEditorExitMotion(false);setEditingId(item.id);setEditingName(item.name);setEditingQuantity(item.quantity?.toString()??'');setEditingUnit(item.unit??'')
            }}
            className="e4-small item-pencil">✎</button>
          {state ? <SyncIndicator item state={state} since={state==='success'?sync?.since:undefined} name={item.name}
              onWaiting={() => openItemSync(item.id)} onError={() => openItemSync(item.id)} onConflict={() => openItemSync(item.id)}/>
            : <button className="delete" aria-label={`Удалить ${item.name}`} disabled={disabled || itemSyncLocked(item)}
                onClick={() => { if (!disabled && !itemSyncLocked(item)) void shopping.remove(item.id) }}>×</button>}
        </li>
      })}</ul>}
      {visibleItems.some(item => item.listId===active) && !activeListLocked && remaining === 0 && <p className="complete" role="status">Всё куплено. Можно завершить список!</p>}
    </section>}
    {(!showArchive || !!syncEntry) && selectedNameConflict && <ItemNameConflictDialog
      key={JSON.stringify(selectedNameConflict.map(item => item.id))}
      group={selectedNameConflict} items={visibleItems}
      available={!activationLocked && (accountId === null || !!onResolveItemName)}
      onDismiss={() => { setNameConflict(undefined); shopping.clearError() }}
      onResolve={async decision => {
        if (activationLocked || listLocked(decision.change.listId) || shopping.loading || shopping.busy) throw new Error('List is busy')
        if (accountId !== null) {
          if (!onResolveItemName) throw new Error('Cloud is unavailable')
          await onResolveItemName(decision)
        } else if (!await shopping.resolveName(decision)) throw new Error('Local item changed')
      }}/>}
    <WorkspaceDialog key={JSON.stringify([workspaceKey, active])} className="e4-editor" label="Редактирование товара"
      initialFocusRef={itemEditorHeading} motion open={!!(!showArchive && editingItem && !activeListLocked)}
      motionExit={editorExitMotion && editingId===null && !showArchive && !activeListLocked &&
        !semanticPending && !semanticPresented && !recoveredEditor}
      onDismiss={() => { if(!shopping.busy)void closeEditor() }}>
      {!showArchive && editingItem && !activeListLocked && <><h2 ref={itemEditorHeading} tabIndex={-1}>Изменить товар</h2><form onSubmit={event => void saveEdit(event, editingItem)}><label htmlFor={`edit-${editingItem.id}`}>Название</label><input id={`edit-${editingItem.id}`} name="shopping-item" autoComplete="off" autoCorrect="on" autoCapitalize="sentences" spellCheck value={editingName} maxLength={120} onChange={event=>updateEditor({name:event.target.value,quantity:editingQuantity,unit:editingUnit})} disabled={shopping.busy}/><label htmlFor={`quantity-${editingItem.id}`}>Количество</label><input id={`quantity-${editingItem.id}`} type="number" min="0.001" step="any" value={editingQuantity} onChange={event=>updateEditor({name:editingName,quantity:event.target.value,unit:editingUnit})} disabled={shopping.busy}/><label htmlFor={`unit-${editingItem.id}`}>Единица измерения</label><input id={`unit-${editingItem.id}`} autoCapitalize="none" maxLength={30} value={editingUnit} onChange={event=>updateEditor({name:editingName,quantity:editingQuantity,unit:event.target.value})} disabled={shopping.busy}/>
      <div className="item-unit-options" role="group" aria-label="Быстрый выбор единицы измерения">
        {['шт.', 'уп.'].map(unit => <button type="button" key={unit} aria-pressed={editingUnit === unit}
          disabled={shopping.busy} onClick={()=>updateEditor({name:editingName,quantity:editingQuantity,unit})}>{unit}</button>)}
      </div>{(editorError||shopping.error) && <p role="alert">{editorError||shopping.error}</p>}
      <div className="item-editor-actions">
        <button type="submit" disabled={shopping.loading || shopping.busy || itemSyncLocked(editingItem, true) || !editingName.trim()}>Сохранить</button>
        <button type="button" onClick={()=>void closeEditor()} disabled={shopping.busy}>Отмена</button>
      </div>
    </form></>}
    </WorkspaceDialog>
    {recoveredEditor && !semanticPending && !semanticPresented && <WorkspaceDialog label="Несохранённые изменения товара" className="create-dialog" onDismiss={()=>{}}>
      <h2>Несохранённые изменения товара</h2>
      <p>Остались несохранённые изменения товара «{recoveredEditor.name}»{recoveredEditor.quantity&&
        ` · ${recoveredEditor.quantity} ${recoveredEditor.unit}`}.</p>
      {editorError && <p role="alert">{editorError}</p>}
      <button type="button" disabled={activationLocked||recoveringEditor||!contextLists.some(row=>row.id===recoveredEditor.localListId)||
        cloudBoundLists[recoveredEditor.localListId]!==recoveredEditor.listId}
        onClick={()=>void resolveRecoveredEditor(recoveredEditor,true)}>Сохранить как новую покупку</button>
      <button type="button" disabled={activationLocked||recoveringEditor}
        onClick={()=>void resolveRecoveredEditor(recoveredEditor,false)}>Отказаться от изменений</button>
    </WorkspaceDialog>}
    {semanticNotice && semanticNoticeKey && <SyncContextNotice key={semanticNoticeKey} notice={semanticNotice}
      itemRemoval={semanticPresented?.fate.itemRemoval}
      busy={semanticBusy || (!semanticLoaded && !semanticError)} error={semanticError}
      onAcknowledge={() => {
        // Capture the exact user-confirmed notice before checking the running
        // guard. A concurrent recovery must not drop this click.
        markSync('semantic-ack', 'queued')
        semanticAttempt.current = ''
        if (semanticGate.current.requestAck(semanticNoticeKey, setDeferredAck))
          void runSemanticAction('ack', semanticNoticeKey)
      }} />}
    {!semanticNotice && semanticError && <p role="alert" className="error">{semanticError}<button type="button"
      onClick={() => { semanticAttempt.current = ''; setSemanticError(''); setSemanticRefresh(value => value + 1) }}>Повторить</button></p>}
    <footer>Списки сохраняются на этом устройстве.<br/>После первого открытия приложение работает без интернета.</footer>
    <SyncIndicatorPreview/>
  </WorkspaceViewport>
}
