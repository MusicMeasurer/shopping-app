import { scOrdinaryEnabled,scStored,itemPatch,applyItemPatch,chooseScBatch,ScUpdateRequired,type ScStored,type ScWork,type ScClaim,type ScReceipt } from './sc-ordinary-contract'
import { cloudListEquivalenceEnabled, assertListCreationDecision, parseListCreationReceipt, parseListCreationRejection, type ListCreationCandidate, type ListCreationDecision, type ListCreationReceipt, type ListCreationRejection } from './e4-list-equivalence'
import { isItemSort, mergeListSort, type BoundListSortOperation, type ListSortOperation, type ListSortPreference } from '../domain/list-sort'
import type { ItemSort } from '../domain/shopping'
import { cloudListSymbolsEnabled, initialListSymbol, isListSymbol } from '../domain/list-symbols'
import type { EquivalentPurchaseReceipt } from './remote-mutation'
import { canAcceptFencedSnapshot, compareListIntent, provenListRemoval } from './list-intent-recovery'
import type { AccountFeedChange } from './account-feed'
import type { RemoteItem } from './remote-snapshot'
import { ListSyncLedger, type SyncWork } from './list-sync-ledger'
import { newSemanticState, rememberContext, rememberOwnOperation, storeSemanticBatch, evaluateSemanticState, semanticReady, presentSemanticNotice, acknowledgeSemanticNotice, consumeSilentRecovery, type AccountSemanticState, type AccountEditorDraft, type SemanticBatch } from './sync-event-state'
import type { ReconciledSyncContext } from './sync-event-fate'
import { mergeItemEdit, recordEditTimes, type EditTimes, type ItemDeletionConflict } from './item-conflict'
import { openDB, type DBSchema, type IDBPObjectStore } from 'idb'
import { MAX_LOCAL_PROFILES, profileName, addProfile, bindProfile, initializeProfiles, switchProfile, removeProfileMetadata, restoredWorkspaceMode, type LocalProfileRegistry, type WorkspaceMode } from './local-profiles'
import { hasItemName, itemNameKey, matchingNamePair, sameItemSnapshot } from '../domain/item-names'
import { ItemSaveError } from './item-save-error'
import { lists as defaultLists, type Item } from '../domain/shopping'
import { ListMergeConflict, planListMerge, sameMergeSnapshot, type ListMergeSnapshot, type MergeChoice } from '../domain/list-merge'
import { verifyReceiptArchives,mergeVerifiedArchive,type CloudArchiveCompletion,type ReceiptArchiveProof } from './cloud-archive'
import type { CloudListChange } from './e4-cloud-list-operations'
import type { CloudListMetadata } from './e4-cloud-list-metadata'
import type { CompletionMode } from './cloud-completion-rpc'
import { initialListIntentQueue, stageListIntentCommand, recordListIntentReceipt, type ListIntentQueueState, type SavedListIntent, type ListIntentDecision, type ListIntentReceipt, type ListIntentFence, type ListOrigin, type RemovalEvidence, type OriginItemStep, projectOriginItems, makeSavedListIntent, type ListIntentMode } from './list-intent-origin'
import { PendingOperationMissingError, type PendingItemOperation, type CloudPendingOperation } from './pending-operations'
import type { ItemCancellation, ItemCancellationReceipt } from './item-cancellation'

function listNameKey(name: string) {
  return name.trim().toLowerCase()
}

function assertFreeListName(lists: readonly { id: string; name: string }[], id: string, name: string) {
  if (lists.some(list => list.id !== id && listNameKey(list.name) === listNameKey(name)))
    throw new Error('Список с таким названием уже существует.')
}

function checkItemNames(existing: Item[], updates: readonly Item[]) {
  const byId = new Map(existing.map(item => [item.id, item]))
  for (const item of updates) {
    const previous = byId.get(item.id)
    if ((!previous || previous.listId !== item.listId || itemNameKey(previous.name) !== itemNameKey(item.name)) &&
        hasItemName([...byId.values()], item.listId, item.name, item.id))
      throw new ItemSaveError('Товар с таким названием уже есть в списке.')
    byId.set(item.id, item)
  }
}

function checkNamePair(keep: Item | undefined, change: Item | undefined, expectedKeep: Item, expectedChange: Item) {
  if (!keep || !change || !matchingNamePair(keep, change) ||
      !sameItemSnapshot(keep, expectedKeep) || !sameItemSnapshot(change, expectedChange))
    throw new ItemSaveError('Товары изменились. Проверьте конфликт ещё раз.')
}

export interface VersionedItemChange {
  before: Item
  expectedVersion: number
  after?: Item
  version: number
}

export interface CloudCompletionIntent {
  operationId: string; accountId: string; localListId: string; remoteListId: string;
  expectedRevision: number; mode: CompletionMode;
  itemIds: string[]; createdAt: number
}
export interface CloudCompletionRequest {
  sc?:ScStored
  operationId: string
  accountId: string
  localListId: string
  remoteListId: string
  name: string
  mode: CompletionMode
  confirmedMarked?: boolean
  localKind?: ShoppingListRecord['kind']
  fromLocalCopy?: boolean
  confirmedItemIds?: readonly string[]
  createdAt: number
  v2?: ListIntentQueueState
  reviewOnly?: true
  draftSourceId?: string
  draftProof?: { creation: ListCreationReceipt; marker: string; children: {itemId: string; operationId: string}[] }
}
interface ScopedCompletionRequest extends CloudCompletionRequest { key: string; items: string }

type CompletionItems = [string, string, boolean, number | null, string | null][]

function completionArchive(request: ScopedCompletionRequest, id: string): CloudArchiveCompletion | undefined {
  if (request.mode === 'delete_list' || request.mode === 'none_purchased') return
  const settled=new Set(request.v2?.receipt?.objects.map(row=>row.item_id)??[])
  const items = (JSON.parse(request.items) as CompletionItems)
    .filter(([itemId, , purchased]) => !settled.has(itemId)&&(request.mode === 'all_purchased' || purchased))
    .map(([, name, , quantity, unit], ordinal) => ({ name, quantity, unit, ordinal }))
  if (items.length) return {
    id, operationId: request.operationId, sourceListId: request.remoteListId, sourceListName: request.name,
    completedAt: new Date(request.createdAt).toISOString(), items,
  }
}


function completionItemSnapshot(items: Item[]): string {
  return JSON.stringify(items.map(item => [item.id, item.name, item.purchased, item.quantity, item.unit])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0]))))
}
interface ScopedCompletionIntent { key: string; accountId: string; intent: CloudCompletionIntent }
export interface AccountDraftList extends ShoppingListRecord {
  sc?: ScStored
  updatedAt?: number
  accountId: string
  operationId: string
  nameConflict?: boolean
  /** Only explicit true proves that this creation has never been claimed. */
  neverDispatched?: boolean
  /** Frozen contract selector. Absence on a claimed draft means legacy RPC. */
  symbolProtocol?: true
  sortChoice?: ListSortOperation
  /** Frozen before first 059 transport; absent on legacy claimed drafts. */
  equivalenceProtocol?: true
  creationConflict?: { candidate: ListCreationCandidate | null; notice?: 'changed'|'occupied' }
  creationDecision?: ListCreationDecision
  creationReceipt?: ListCreationReceipt
}
interface ScopedDraftList extends AccountDraftList { key: string }
type ListMetadata = Pick<CloudListMetadata, 'name' | 'kind' | 'position' | 'updatedAt' | 'symbol' | 'sortMode' | 'sortRevision'>
export interface LocalListChange {
  sc?: ScStored
  queuedAt?: number
  operationId: string
  sequence: number
  localListId: string
  remoteListId: string
  change: CloudListChange
  before: ListMetadata
  targetId?: string
  prepared?: CloudListMetadata
  rejectedAttempts?: { operationId: string; expectedRevision: number }[]
  metadataConflict?: { current: CloudListMetadata; reason: 'changed'|'occupied' }
  lateReview?: RemovalEvidence
}
export interface QueuedListMerge {
  operationId: string
  expected: ListMergeSnapshot
  choices: [string, MergeChoice][]
  result: Item[]
  source: { localListId: string; remoteListId: string }
  target: { localListId: string; remoteListId: string }
  revisions?: { sourceRevision: number; targetRevision: number }
  v2?: ListIntentQueueState
  reviewOnly?: true
}
export type ListIntentQueueKey = Readonly<{
  accountId:string; operationId:string; localListId:string; remoteListId:string; kind:'completion'|'merge'
}>
export type ListIntentReview = Readonly<{
  key:ListIntentQueueKey;generation:number;reason:'missing-origin'|'unsent-reconciliation'|'draft';
  mode:ListIntentMode;source:{listId:string;name:string;kind:ShoppingListRecord['kind'];items:readonly CompletionItems[number][]};
  target?:{listId:string;name:string;kind:ShoppingListRecord['kind'];items:readonly CompletionItems[number][]};
  mergeChoices?:readonly [string,MergeChoice][]
}>
type LegacyReviewScope = {
  listId: string
  revision: number
  name?: string
  kind?: ShoppingListRecord['kind']
  itemIds: readonly string[]
  items: readonly CompletionItems[number][]
}
export type LegacyListIntentReview = {
  key: ListIntentQueueKey
  mode: ListIntentMode
  source: LegacyReviewScope
  target?: LegacyReviewScope
  merge?: Pick<QueuedListMerge, 'choices' | 'result' | 'source' | 'target'>
}
export type TerminalListIntent = Readonly<{key:ListIntentQueueKey;generation:number;snapshotFence:string;executionFence?:ListIntentFence;removals?:readonly RemovalEvidence[]}>
export class TerminalFeedEvidenceMissing extends Error {
  constructor(){super('Недостаточно подтверждённых данных для завершения синхронизации')}
}
export class ListIntentPreparationBlocked extends Error {}
export type ListIntentQueueTransition =
  | {kind:'stage';action:'apply'|'cancel'|'resolve';decision?:ListIntentDecision;admittedReplay?:true}
  | {kind:'record';receipt:ListIntentReceipt;source:'inspect'|'apply'|'cancel'|'resolve';archives?:readonly ReceiptArchiveProof[]}
  | {kind:'fence';receipt:ListIntentReceipt;proof:ListIntentFence;archives?:readonly ReceiptArchiveProof[]}
  | {kind:'cancel-unsent'}

function intentSnapshotMatches(saved:SavedListIntent,scope:'source'|'target',metadata:ListMetadata|undefined,
  items:readonly Item[],versions:readonly ScopedVersion[],remoteListId:string):boolean {
  const expected=(saved.payload.expected as Record<string,unknown>)[scope] as {name:unknown;kind:unknown;items:Record<string,Record<string,unknown>>}|undefined
  if(!metadata||!expected||expected.name!==metadata.name||expected.kind!==metadata.kind||
    !expected.items||Object.keys(expected.items).length!==items.length)return false
  return items.every(item=>{
    const row=expected.items[item.id], version=versions.find(v=>v.itemId===item.id&&v.remoteListId===remoteListId)
    return !!row&&!!version&&Object.keys(row).length===5&&row.version===version.version&&row.name===item.name&&
      row.purchased===item.purchased&&row.quantity===(item.quantity??null)&&row.unit===(item.unit??null)
  })
}

function matchesOriginProjection(saved:SavedListIntent,scope:'source'|'target',mapping:ScopedListMapping,
  steps:readonly OriginItemStep[]=mapping.originSteps??[]):boolean{
  if(!mapping.origin)return false
  const projected=projectOriginItems(mapping.origin,steps)
  const expected=(saved.payload.expected as Record<string,unknown>)[scope]
  const deps=saved.payload.item_dependencies as Record<string,unknown>
  return stableIntentJson(expected)===stableIntentJson(projected.expected)&&
    stableIntentJson(deps[mapping.remoteListId]??{})===stableIntentJson(projected.dependencies)
}
/** Project already queued ordinary edits on the captured origin. A
 * prospective revision is only a local ordering placeholder: it is not
 * stored as a server receipt. First dispatch rechecks the actual receipts.
 * Unscoped legacy operations, ambiguous bases and conflicts fail closed. */
function pendingOriginProjection(mapping:ScopedListMapping,operations:readonly ScopedOperation[],versions:readonly ScopedVersion[]){
  const origin=mapping.origin
  if(!origin||origin.ownerId!==mapping.accountId||origin.listId!==mapping.remoteListId)
    throw new Error('Требуется сверка исходного снимка.')
  const fail=()=>{throw new Error('Требуется сверка несинхронизированных изменений.')}
  const pending=operations.filter(({operation:op})=>op.kind==='upsert'?op.item.listId===mapping.localListId:
    op.kind==='delete'?(!versions.some(v=>v.itemId===op.itemId)||versions.some(v=>v.itemId===op.itemId&&v.remoteListId===mapping.remoteListId)):
    op.remoteListId===mapping.remoteListId||op.localListId===mapping.localListId)
  const steps=[...(mapping.originSteps??[])]
  const base=projectOriginItems(origin,steps).expected.items
  let revision=Math.max(origin.snapshot.revision,...steps.map(step=>step.listRevision))
  const projectedVersions=[...versions],seen=new Set<string>()
  const putStep=(op:CloudPendingOperation)=>{
    const afterVersion=op.kind==='cloud-add'?1:op.expectedVersion+1
    const after=op.kind==='cloud-delete'?null:{version:afterVersion,name:op.item.name,purchased:op.item.purchased,
      quantity:op.item.quantity??null,unit:op.item.unit??null}
    steps.push({operationId:op.operationId,itemId:op.itemId,action:op.kind==='cloud-add'?'add':op.kind==='cloud-delete'?'delete':'update',
      beforeVersion:op.kind==='cloud-add'?null:op.expectedVersion,afterVersion,listRevision:++revision,after})
    const at=projectedVersions.findIndex(v=>v.itemId===op.itemId)
    const v={key:accountKey(mapping.accountId,op.itemId),accountId:mapping.accountId,itemId:op.itemId,
      remoteListId:mapping.remoteListId,version:afterVersion}
    if(at<0)projectedVersions.push(v);else projectedVersions[at]=v
  }
  for(const row of pending){
    const op=row.operation
    if(op.kind==='upsert'||op.kind==='delete')throw new Error('Требуется сверка несинхронизированных изменений.')
    if(row.accountId!==mapping.accountId||op.remoteListId!==mapping.remoteListId||op.localListId!==mapping.localListId||
      row.conflict||row.deferred||row.cancellationId||seen.has(op.itemId)||
      (op.kind==='cloud-add'&&op.recoverEquivalent))fail()
    seen.add(op.itemId)
    const known=versions.find(v=>v.itemId===op.itemId),before=base[op.itemId]
    if(op.kind==='cloud-add'?(known!==undefined||before!==undefined):
      (!before||known?.remoteListId!==mapping.remoteListId||known.version!==op.expectedVersion||
      before.version!==op.expectedVersion))fail()
    if(op.kind!=='cloud-delete'&&(op.item.id!==op.itemId||op.item.listId!==op.localListId))fail()
    putStep(op)
    if(row.following){
      if(op.kind!=='cloud-update'||row.neverDispatched||row.following.item.id!==op.itemId||
        row.following.item.listId!==op.localListId)throw new Error('Требуется сверка несинхронизированных изменений.')
      if(!sameItemSnapshot(op.item,row.following.item))putStep({...op,operationId:row.following.operationId,
        expectedVersion:op.expectedVersion+1,item:row.following.item})
    }
  }
  projectOriginItems(origin,steps)
  return {steps,versions:projectedVersions,hasPending:pending.length>0}
}
function exactDependencyScopes(saved:SavedListIntent,scopes:readonly string[]):boolean{
  return Object.keys(saved.payload.item_dependencies as Record<string,unknown>).every(id=>scopes.includes(id))
}
function wireMergeChoices(choices:ReadonlyMap<string,MergeChoice>) {
  return Object.fromEntries([...choices].sort(([a],[b])=>a.localeCompare(b)).map(([key,value])=>[key,{
    keep_id:value.keepId,renamed:Object.fromEntries(Object.entries(value.renamed).sort(([a],[b])=>a.localeCompare(b))),
    ...(value.custom?{custom:{quantity:value.custom.quantity??null,unit:value.custom.unit?.trim()||null,purchased:value.custom.purchased}}:{})
  }]))
}
function stableIntentJson(value:unknown):string {
  if(value!==null&&typeof value==='object'&&!Array.isArray(value))
    return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+stableIntentJson((value as Record<string,unknown>)[key])).join(',')+'}'
  return JSON.stringify(value)
}

interface ScopedListMapping {
  scTerminal?: true
  key: string; accountId: string; localListId: string; remoteListId: string
  symbol?: string; metadata?: ListMetadata; cloudRevision?: number; pendingMetadata?: LocalListChange[]; pendingSort?: ListSortOperation[]; pendingMerge?: QueuedListMerge; origin?: ListOrigin; originSteps?: OriginItemStep[]
}

function isCandidateListIntent(row:{v2?:ListIntentQueueState;reviewOnly?:true}|undefined):boolean{
  return !!(row?.v2||row?.reviewOnly)
}
function mergeTouches(merge: QueuedListMerge | undefined, id: string) {
  return merge?.source.localListId === id || merge?.target.localListId === id
}

/** An existing intention or ordinary edit may still depend on the old
 * marker, including late evidence and the other side of a queued merge. */
function hasOriginWork(row:ScopedListMapping,rows:readonly ScopedListMapping[],operations:readonly ScopedOperation[],
  versions:readonly ScopedVersion[],requests:readonly ScopedCompletionRequest[],completions:readonly ScopedCompletionIntent[]):boolean{
  return rows.some(r=>mergeTouches(r.pendingMerge,row.localListId)||
    r.pendingMetadata?.some(op=>op.localListId===row.localListId||op.remoteListId===row.remoteListId||op.targetId===row.remoteListId))||
    requests.some(r=>r.remoteListId===row.remoteListId)||completions.some(r=>r.intent.remoteListId===row.remoteListId)||
    operations.some(({operation:op})=>op.kind==='upsert'?op.item.listId===row.localListId:
      op.kind==='delete'?(!versions.some(v=>v.itemId===op.itemId)||versions.some(v=>v.itemId===op.itemId&&v.remoteListId===row.remoteListId)):
      op.remoteListId===row.remoteListId||op.localListId===row.localListId)
}

function mergeSnapshot(mappings: ScopedListMapping[], items: Item[], sourceId: string, targetId: string): ListMergeSnapshot {
  const metadata = projectListMetadata(mappings)
  const source = metadata.get(sourceId)
  const target = metadata.get(targetId)
  if (!source || !target || sourceId === targetId) throw new ListMergeConflict()
  return { source: { id: sourceId, name: source.name, kind: source.kind },
    target: { id: targetId, name: target.name, kind: target.kind },
    items: items.filter(item => item.listId === sourceId || item.listId === targetId) }
}

function orderedListChanges(mappings: ScopedListMapping[]) {
  return mappings.flatMap(row => row.pendingMetadata ?? []).sort((a, b) => a.sequence - b.sequence)
}

function projectListMetadata(mappings: ScopedListMapping[]) {
  const lists = new Map<string, ListMetadata>(mappings.flatMap(row => row.metadata ? [[row.localListId, { ...row.metadata }] as const] : []))
  for (const { localListId, change } of orderedListChanges(mappings)) {
    const list = lists.get(localListId)
    if (!list) continue
    if (change.action === 'rename') list.name = change.name
    else if (change.action === 'kind') list.kind = change.kind
    else if (change.action === 'symbol') list.symbol = change.symbol
    else {
      for (const other of lists.values()) {
        if (other === list) continue
        if (other.position >= change.position && other.position < list.position) other.position++
        else if (other.position <= change.position && other.position > list.position) other.position--
      }
      list.position = change.position
    }
  }
  for (const row of mappings) {
    const list = lists.get(row.localListId)
    const pending = row.pendingSort?.at(-1)
    if (list && pending) list.sortMode = pending.mode
  }
  return lists
}
interface ScopedOperation {
  sc?: ScStored
  key: string
  accountId: string
  operation: PendingItemOperation
  queuedAt?: number
  neverDispatched?: boolean
  following?: { operationId: string; item: Item; editTimes: EditTimes }
  cancellationId?: string
  syncError?: boolean
  conflict?: ItemDeletionConflict
  deferred?: boolean
  lateReview?: RemovalEvidence
}
/** A known ordinary target edit must settle before a purchase recovered
 * from another list can be compared on the server. Never retarget that edit. */
function waitsForAdoptionDependencies(row:ScopedOperation,all:readonly ScopedOperation[]):boolean {
  const op=row.operation
  return op.kind==='cloud-add'&&op.afterListAdoption===true&&row.neverDispatched===true&&all.some(({operation:other,key})=>
    key!==row.key&&(other.kind==='upsert'?other.item.listId===op.localListId:
      other.kind==='delete'?true:other.remoteListId===op.remoteListId&&!(other.kind==='cloud-add'&&other.afterListAdoption)))
}
/** The claimed payload is immutable; further edits live in a durable successor.
 * Cancellation, conflict, failed delivery and new-item semantics stay distinct. */
function editableUpdate(row: ScopedOperation | undefined): row is ScopedOperation & {
  operation: Extract<CloudPendingOperation, { kind: 'cloud-update' }>
} {
  return !!row && !row.conflict && !row.deferred && !row.cancellationId &&
    !row.syncError && row.operation.kind === 'cloud-update' && !!row.operation.base
}
function latestUpdate(row: ScopedOperation & { operation: Extract<CloudPendingOperation, { kind: 'cloud-update' }> }): Item {
  return row.following?.item ?? row.operation.item
}
function mergePendingUpdate(row: ScopedOperation & { operation: Extract<CloudPendingOperation, { kind: 'cloud-update' }> }, item: Item): ScopedOperation {
  if (row.neverDispatched) return { ...row, queuedAt: Date.now(), operation: { ...row.operation, item,
    editTimes: recordEditTimes(row.operation.item, item, row.operation.editTimes) } }
  const following = row.following
  return { ...row, following: { operationId: following?.operationId ?? crypto.randomUUID(), item,
    editTimes: recordEditTimes(following?.item ?? row.operation.item, item, following?.editTimes) } }
}
interface ScopedVersion { key: string; accountId: string; itemId: string; remoteListId: string; version: number; scTerminal?: true }
async function hasEquivalentRecovery(item:Item,remoteListId:string,existing:readonly Item[],
  reviewed:readonly RemoteItem[],pending:readonly ScopedOperation[],readVersion:(id:string)=>Promise<ScopedVersion|undefined>){
  const matches=existing.filter(row=>row.listId===item.listId&&itemNameKey(row.name)===itemNameKey(item.name))
  const changed=()=>new Error('Совпадающие товары изменились. Повторите сверку.')
  if(matches.length!==reviewed.length||new Set(reviewed.map(row=>row.id)).size!==reviewed.length)throw changed()
  let equivalent=false
  for(const remote of reviewed){
    const cached=matches.find(row=>row.id===remote.id)
    const version=await readVersion(remote.id)
    if(remote.listId!==remoteListId||!cached||!version||version.remoteListId!==remoteListId||version.version!==remote.version||
      !sameItemSnapshot(cached,{...remote,listId:item.listId,createdAt:Date.parse(remote.createdAt)})||
      pending.some(({operation})=>(operation.kind==='upsert'?operation.item.id:operation.itemId)===remote.id))
      throw changed()
    if((cached.quantity??null)===(item.quantity??null)&&(cached.unit??null)===(item.unit??null)&&cached.purchased===item.purchased)
      equivalent=true
  }
  return equivalent
}

interface ScopedItem { key: string; accountId: string; item: Item }
// Only a full account snapshot needs this local fence. A server write
// confirmed during the network read could otherwise look absent in the
// earlier snapshot. The value is not a new persistent store or queue.
function terminalSnapshotFence(mappings:ScopedListMapping[],versions:ScopedVersion[],items:ScopedItem[]):string{
  return stableIntentJson([
    mappings.map(({key,remoteListId,localListId,metadata,cloudRevision})=>({key,remoteListId,localListId,
      metadata:metadata??null,cloudRevision:cloudRevision??null})),
    versions.map(({key,remoteListId,version})=>({key,remoteListId,version})),
    items.map(({key,item})=>({key,item})),
  ])
}
export interface ShoppingListRecord {
  id: string; name: string; symbol: string; kind: 'permanent' | 'oneoff'; createdAt: number; position?: number
}
export interface ArchivedListRecord {
  id: string; sourceListId: string; name: string; kind: 'permanent' | 'oneoff'; completedAt: number; items: Item[]
}
function checkConfirmedPurchases(items: Item[], confirmedItemIds?: readonly string[]): void {
  const markedIds = items.filter(item => item.purchased).map(item => item.id)
  if (!confirmedItemIds?.length || markedIds.length !== confirmedItemIds.length ||
      markedIds.some(id => !confirmedItemIds.includes(id))) {
    throw new Error('Список изменился. Проверьте отметки и подтвердите перенос заново.')
  }
}

function itemsForCompletion(items: Item[], mode: Exclude<CompletionMode, 'delete_list'>): Item[] {
  if (mode === 'none_purchased') return []
  if (mode === 'all_purchased') return items.map(item => ({ ...item, purchased: true }))
  const marked = items.filter(item => item.purchased)
  if (!marked.length) throw new Error('Нет отмеченных товаров')
  return marked
}
interface ProfileOwnedRecord<T> { key: string; profileId: string; record: T }
export interface ScGuestImportState {
  version: 3
  stamp: number
  staged?: true
  pending: string[]
  receipts: {operationId:string;listId:string;itemId?:string;terminal:boolean}[]
  history: {sourceId:string;sourceListId:string;operationId:string}[]
}
export interface GuestImport {
  key: string; accountId: string; operationId: string; imported: boolean
  lists: ShoppingListRecord[]; items: Item[]; archives: ArchivedListRecord[]
  collisionMode?: 'separate' | 'merge'
  removeSource?: boolean
  archiveOnly?: boolean
  sc?: ScGuestImportState
  /** Version flag only for newly frozen transfer payloads. */
  symbolProtocol?: true
}
interface AccountDeletionRecord {
  accountId: string
  purged: boolean
  acknowledged?: boolean // Legacy persisted field; no longer written or used.
}
interface ShoppingDB extends DBSchema {
  installationIdentity: { key: string; value: { id: string; proof: string } }
  accountDeletions: { key: string; value: AccountDeletionRecord }
  guestImports: { key: string; value: GuestImport }
  profileLists: { key: string; value: ProfileOwnedRecord<ShoppingListRecord>; indexes: { byProfile: string } }
  profileItems: { key: string; value: ProfileOwnedRecord<Item>; indexes: { byProfile: string } }
  profileArchives: { key: string; value: ProfileOwnedRecord<ArchivedListRecord>; indexes: { byProfile: string } }
  profilePendingOperations: { key: string; value: ProfileOwnedRecord<PendingItemOperation>; indexes: { byProfile: string } }
  profileMigrations: { key: string; value: { key: string; profileId: string; completedAt: number } }
  profileCutover: { key: string; value: { key: string; profileId: string; activatedAt: number } }
  localProfileRegistry: { key: string; value: { key: string; registry: LocalProfileRegistry } }
  lists: { key: string; value: ShoppingListRecord }
  archives: { key: string; value: ArchivedListRecord }
  items: { key: string; value: Item }
  accountItems: { key: string; value: ScopedItem; indexes: { byAccount: string } }
  pendingOperations: { key: string; value: PendingItemOperation }
  accountOperations: { key: string; value: ScopedOperation; indexes: { byAccount: string } }
  accountDraftLists: { key: string; value: ScopedDraftList; indexes: { byAccount: string } }
  accountArchiveCache: { key: string; value: { accountId: string; snapshots: CloudArchiveCompletion[]; awaitingRefresh?: string[]; verifiedReceiptIds?: string[] } }
  accountCompletionRequests: { key: string; value: ScopedCompletionRequest; indexes: { byAccount: string } }
  accountCompletions: { key: string; value: ScopedCompletionIntent; indexes: { byAccount: string } }
  accountListMappings: { key: string; value: ScopedListMapping; indexes: { byAccount: string } }
  accountFeed: { key: string; value: { accountId: string; position: string; deferred: AccountFeedChange[] } }
  accountSyncEvents: { key: string; value: AccountSemanticState }
  accountItemVersions: { key: string; value: ScopedVersion; indexes: { byAccount: string } }
}
function accountKey(accountId: string, operationId: string): string {
  if (!accountId.trim() || !operationId.trim()) throw new Error('Account and operation IDs are required')
  return JSON.stringify([accountId, operationId])
}
export function createStorage(name = 'shopping-app', scMode = scOrdinaryEnabled()) {
  const listSyncLedger = new ListSyncLedger()
  const blockedListeners = new Set<() => void>()
  let upgradeBlocked = false
  // v22 fences older senders which could dispatch drafts without a durable claim.
  // Existing drafts without explicit neverDispatched are conservatively immutable.
  // v23 excludes legacy senders before new immutable symbol payloads exist.
  // v25 fences pre-equivalence senders before a 059 creation/decision is frozen.
  // v26 fences old binaries that cannot recognize the new frozen commands.
  const database = openDB<ShoppingDB>(name, scMode ? 26 : 25, {
    upgrade(db, oldVersion, _newVersion, tx) {
      if (!db.objectStoreNames.contains('installationIdentity')) db.createObjectStore('installationIdentity')
      if (!db.objectStoreNames.contains('accountDeletions')) db.createObjectStore('accountDeletions', { keyPath: 'accountId' })
      if (!db.objectStoreNames.contains('accountFeed')) db.createObjectStore('accountFeed', { keyPath: 'accountId' })
      if (!db.objectStoreNames.contains('accountSyncEvents')) db.createObjectStore('accountSyncEvents', { keyPath: 'accountId' })
      if (!db.objectStoreNames.contains('guestImports')) db.createObjectStore('guestImports', { keyPath: 'key' })
      if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: 'id' })
      if (!db.objectStoreNames.contains('pendingOperations')) db.createObjectStore('pendingOperations', { keyPath: 'operationId' })
      if (!db.objectStoreNames.contains('accountArchiveCache')) db.createObjectStore('accountArchiveCache', { keyPath: 'accountId' })
      if (!db.objectStoreNames.contains('accountDraftLists')) {
        const store = db.createObjectStore('accountDraftLists', { keyPath: 'key' })
        store.createIndex('byAccount', 'accountId')
      }
      if (!db.objectStoreNames.contains('accountCompletionRequests')) {
        const store = db.createObjectStore('accountCompletionRequests', { keyPath: 'key' })
        store.createIndex('byAccount', 'accountId')
      }
      if (!db.objectStoreNames.contains('accountCompletions')) {
        const store = db.createObjectStore('accountCompletions', { keyPath: 'key' })
        store.createIndex('byAccount', 'accountId')
      }
      if (!db.objectStoreNames.contains('accountOperations')) {
        const store = db.createObjectStore('accountOperations', { keyPath: 'key' })
        store.createIndex('byAccount', 'accountId')
      }
      if (!db.objectStoreNames.contains('accountItems')) {
        const store = db.createObjectStore('accountItems', { keyPath: 'key' })
        store.createIndex('byAccount', 'accountId')
      }
      if (!db.objectStoreNames.contains('accountListMappings')) {
        const store = db.createObjectStore('accountListMappings', { keyPath: 'key' })
        store.createIndex('byAccount', 'accountId')
      }
      if (!db.objectStoreNames.contains('accountItemVersions')) {
        const store = db.createObjectStore('accountItemVersions', { keyPath: 'key' })
        store.createIndex('byAccount', 'accountId')
      }
      for (const storeName of ['profileLists', 'profileItems', 'profileArchives', 'profilePendingOperations'] as const) {
        if (!db.objectStoreNames.contains(storeName)) {
          const store = db.createObjectStore(storeName, { keyPath: 'key' })
          store.createIndex('byProfile', 'profileId')
        }
      }
      if (!db.objectStoreNames.contains('profileMigrations')) db.createObjectStore('profileMigrations', { keyPath: 'key' })
      if (!db.objectStoreNames.contains('profileCutover')) db.createObjectStore('profileCutover', { keyPath: 'key' })
      // Additive v8 metadata only. Legacy lists, items, archives and queues remain untouched.
      if (!db.objectStoreNames.contains('localProfileRegistry')) db.createObjectStore('localProfileRegistry', { keyPath: 'key' })
      // Additive upgrade from E3 v6 and from E4 v3. Never delete or overwrite data.
      if (!db.objectStoreNames.contains('lists')) {
        db.createObjectStore('lists', { keyPath: 'id' })
        for (const list of defaultLists) void tx.objectStore('lists').put({ ...list, kind: 'permanent', createdAt: 0 })
      }
      if (!db.objectStoreNames.contains('archives')) db.createObjectStore('archives', { keyPath: 'id' })
      // Only pre-existing lists are normalized. Frozen import/creation payloads,
      // pending operations, archive and historical origin/receipt data stay intact.
      if (oldVersion > 0 && oldVersion < 23) {
        const local = tx.objectStore('lists')
        const profiles = tx.objectStore('profileLists')
        const mappings = tx.objectStore('accountListMappings')
        const drafts = tx.objectStore('accountDraftLists')
        void (async () => {
          for (const row of await local.getAll()) await local.put({...row, symbol: initialListSymbol(row.name)})
          for (const row of await profiles.getAll()) await profiles.put({...row, record: {...row.record, symbol: initialListSymbol(row.record.name)}})
          for (const row of await mappings.getAll()) if (row.metadata && row.metadata.symbol === undefined)
            await mappings.put({...row, symbol: initialListSymbol(row.metadata.name)})
          for (const row of await drafts.getAll()) if (row.neverDispatched === true && !row.nameConflict)
            await drafts.put({...row, symbol: initialListSymbol(row.name)})
        })().catch(() => { try { tx.abort() } catch { /* transaction already closed */ } })
      }

    },
    // The v14 barrier closes pre-consent v13 writers before source snapshots
    // can be frozen or removed. Older builds cannot reopen this database.
    // Uncooperative connections block the upgrade; no transfer can start then.
    blocking() { void database.then(db => db.close()) },
    blocked() {
      upgradeBlocked = true
      for (const listener of blockedListeners) listener()
    },
  })
  /** The fence is checked inside the SAME readwrite transaction as a legacy mutation.
   * New clients cannot race the cutover marker. Already-open older builds
   * lack this guard and still require separate version coordination.
   */
  async function legacyMutation(
    stores: ('lists' | 'items' | 'archives' | 'pendingOperations')[],
    mutate: (tx: import('idb').IDBPTransaction<ShoppingDB, ('lists' | 'items' | 'archives' | 'pendingOperations' | 'profileCutover')[], 'readwrite'>) => Promise<void>,
  ): Promise<void> {
    const db = await database
    const tx = db.transaction([...stores, 'profileCutover'], 'readwrite')
    const done = tx.done
    void done.catch(() => {})
    try {
      if (await tx.objectStore('profileCutover').get('legacy-guest-v1')) {
        throw new Error('Legacy guest writes blocked after profile cutover')
      }
      await mutate(tx)
      await done
    } catch (error) {
      try { tx.abort() } catch { /* already finished */ }
      await done.catch(() => {})
      throw error
    }
  }
  async function markListsChanged(
    store: Pick<IDBPObjectStore<ShoppingDB, ['localProfileRegistry'], 'localProfileRegistry', 'readwrite'>, 'get' | 'put'>,
    lookup: { profileId: string } | { accountId: string },
  ) {
    const record = await store.get('device')
    if (!record) return
    const match = record.registry.profiles.find(p =>
      'profileId' in lookup ? p.id === lookup.profileId : p.cloudAccountId === lookup.accountId)
    if (!match) return
    const listsChangedAt = Math.max(Date.now(), match.listsChangedAt ?? match.createdAt)
    const profiles = record.registry.profiles.map(p => p.id === match.id ? { ...p, listsChangedAt } : p)
    await store.put({ ...record, registry: { ...record.registry, profiles } })
  }

  async function writeAccountEdit(accountId: string, operation: CloudPendingOperation, mergeOnly = false, editor?:AccountEditorDraft): Promise<boolean> {
    if (!operation.itemId.trim() || !operation.localListId.trim() ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operation.remoteListId) ||
        (operation.kind !== 'cloud-add' && (!Number.isSafeInteger(operation.expectedVersion) || operation.expectedVersion < 0)) ||
        (operation.kind !== 'cloud-delete' && (operation.item.id !== operation.itemId || operation.item.listId !== operation.localListId))) {
      throw new Error('Invalid account edit operation')
    }
    const key = accountKey(accountId, operation.operationId)
    const db = await database
    const tx = db.transaction(['accountDeletions', 'localProfileRegistry', 'accountItems', 'accountOperations', 'accountListMappings', 'accountCompletions', 'accountCompletionRequests', 'accountItemVersions', 'accountSyncEvents'], 'readwrite')
    if (await tx.objectStore('accountDeletions').get(accountId)) { tx.abort(); await tx.done.catch(() => {}); throw new Error('Account data was deleted') }
    const mapping = await tx.objectStore('accountListMappings').get(accountKey(accountId, operation.localListId))
    if (!mapping || mapping.remoteListId !== operation.remoteListId) {
      tx.abort()
      await tx.done.catch(() => {})
      throw new Error('Missing verified list mapping')
    }
    if ((await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId))
      .some(row => mergeTouches(row.pendingMerge, operation.localListId))) {
      tx.abort()
      await tx.done.catch(() => {})
      throw new Error('Объединение этих списков ожидает синхронизации.')
    }
    const intents = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
    const request = await tx.objectStore('accountCompletionRequests').get(accountKey(accountId, operation.remoteListId))
    if (request || intents.some(row => row.intent.remoteListId === operation.remoteListId)) {
      tx.abort()
      await tx.done.catch(() => {})
      throw new Error('Completion pending; list edits are temporarily locked')
    }
    const states=tx.objectStore('accountSyncEvents')
    const state=editor ? await states.get(accountId) : undefined
    if(editor&&(!mapping.metadata||operation.kind!=='cloud-update'||editor.itemId!==operation.itemId||
      editor.localListId!==operation.localListId||editor.listId!==operation.remoteListId||state?.editorDraft?.lost||
      stableIntentJson(state?.editorDraft)!==stableIntentJson(editor)||
      !(await tx.objectStore('accountItems').get(accountKey(accountId,editor.itemId))))){
      tx.abort();await tx.done.catch(()=>{})
      throw new ItemSaveError('Товар больше недоступен для редактирования.')
    }
    const clearEditor=async ()=>{
      if(state&&editor){const {editorDraft:_draft,...rest}=state;await states.put(rest)}
    }
    const operations = tx.objectStore('accountOperations')
    const existing = await operations.get(key)
    if (existing) {
      const { base: _base, editTimes: _times, ...payload } =
        existing.operation as CloudPendingOperation & { base?: Item; editTimes?: unknown }
      if (JSON.stringify(payload) !== JSON.stringify(operation)) {
        tx.abort()
        await tx.done.catch(() => {})
        throw new Error('Operation ID collision with different payload')
      }
      await tx.done
      return true
    }
    const queued = (await operations.index('byAccount').getAll(accountId)).filter(({ operation: pending }) =>
      (pending.kind === 'upsert' ? pending.item.id : pending.itemId) === operation.itemId)
    if (operation.kind !== 'cloud-delete') {
      const rows = await tx.objectStore('accountItems').index('byAccount').getAll(accountId)
      try { checkItemNames(rows.map(row => row.item), [operation.item]) }
      catch (error) {
        tx.abort()
        await tx.done.catch(() => {})
        throw error
      }
    }
    const updateRow = queued.length === 1 ? queued[0] : undefined
    if (!mergeOnly && operation.kind === 'cloud-update' && editableUpdate(updateRow)) {
      const pending = updateRow.operation
      const version = await tx.objectStore('accountItemVersions').get(accountKey(accountId, operation.itemId))
      const current = await tx.objectStore('accountItems').get(accountKey(accountId, operation.itemId))
      if (pending.remoteListId !== operation.remoteListId || pending.localListId !== operation.localListId ||
          pending.expectedVersion !== operation.expectedVersion || version?.version !== pending.expectedVersion ||
          version.remoteListId !== pending.remoteListId || !current || !sameItemSnapshot(current.item, latestUpdate(updateRow))) {
        tx.abort(); await tx.done.catch(() => {}); throw new ItemSaveError('Товар изменился. Повторите сохранение.')
      }
      await tx.objectStore('accountItems').put({ key: accountKey(accountId, operation.itemId), accountId, item: operation.item })
      await operations.put(mergePendingUpdate(updateRow, operation.item))
      await clearEditor()
      await markListsChanged(tx.objectStore('localProfileRegistry'), { accountId })
      await tx.done
      if (updateRow.neverDispatched) listSyncLedger.queued(accountId, pending.operationId, [operation.localListId], 'items', [operation.itemId])
      else listSyncLedger.changed()
      return true
    }
    if (mergeOnly) {
      const row = queued.length === 1 ? queued[0] : undefined
      const pending = row?.operation
      if (row?.neverDispatched && !row.conflict && !row.deferred && !row.cancellationId && !row.syncError && (pending?.kind === 'cloud-add' || pending?.kind === 'cloud-update') &&
          operation.kind !== 'cloud-delete' && pending.remoteListId === operation.remoteListId &&
          pending.localListId === operation.localListId) {
        await tx.objectStore('accountItems').put({ key: accountKey(accountId, operation.itemId), accountId, item: operation.item })
        const editTimes = pending.kind === 'cloud-update'
          ? { editTimes: recordEditTimes(pending.item, operation.item, pending.editTimes) }
          : {}
        await operations.put({ ...row, queuedAt: Date.now(), operation: { ...pending, item: operation.item, ...editTimes } })
        await markListsChanged(tx.objectStore('localProfileRegistry'), { accountId })
        await tx.done
        listSyncLedger.queued(accountId, pending.operationId, [operation.localListId], 'items', [operation.itemId])
        return true
      }
      await tx.done
      return false
    }
    if (queued.some(row => row.operation.kind !== 'delete')) {
      tx.abort()
      await tx.done.catch(() => {})
      throw new ItemSaveError('Предыдущее изменение товара ещё синхронизируется. Сначала отмените его или дождитесь подтверждения.')
    }
    const itemKey = accountKey(accountId, operation.itemId)
    const items = tx.objectStore('accountItems')
    const old = await items.get(itemKey)
    const confirmed = await tx.objectStore('accountItemVersions').get(itemKey)
    if (operation.kind !== 'cloud-add' && confirmed &&
        (confirmed.remoteListId !== operation.remoteListId || confirmed.version !== operation.expectedVersion)) {
      tx.abort()
      await tx.done.catch(() => {})
      throw new Error('Item version changed while saving')
    }
    if (old && operation.kind === 'cloud-update') {
      operation = { ...operation, base: old.item, editTimes: recordEditTimes(old.item, operation.item) }
    } else if (old && operation.kind === 'cloud-delete') {
      operation = { ...operation, base: old.item }
    }
    if (operation.kind === 'cloud-delete') {
      await items.delete(itemKey)
    } else {
      await items.put({ key: itemKey, accountId, item: operation.item })
    }
    await operations.add({ key, accountId, operation, queuedAt: Date.now(), neverDispatched: true })
    await clearEditor()
    await markListsChanged(tx.objectStore('localProfileRegistry'), { accountId })
    await tx.done
    listSyncLedger.queued(accountId, operation.operationId, [operation.localListId], 'items', [operation.itemId])
    return true
  }

  function scWork(drafts:ScopedDraftList[],mappings:ScopedListMapping[],operations:ScopedOperation[],requests:ScopedCompletionRequest[]=[],legacyCompletions:ScopedCompletionIntent[]=[]):ScWork[]{
    // Never infer a new wire command from a prior protocol's queue.
    if(legacyCompletions.length||requests.some(row=>!row.sc)||drafts.some(row=>!row.sc)||operations.some(row=>!row.sc)||
      mappings.some(row=>row.pendingSort?.length||row.pendingMerge||row.pendingMetadata?.some(op=>!op.sc)))
      throw new ScUpdateRequired()
    return [
      ...drafts.map(row=>({source:'draft' as const,localListId:row.id,state:row.sc!})),
      ...mappings.flatMap(row=>(row.pendingMetadata??[]).map(op=>({source:'metadata' as const,localListId:row.localListId,state:op.sc!}))),
      ...operations.map(row=>({source:'item' as const,localListId:(row.operation as CloudPendingOperation).localListId,state:row.sc!})),
      ...requests.map(row=>({source:'composition' as const,localListId:row.localListId,state:row.sc!})),
    ]
  }
  function sameScWire(current:ScStored|undefined,claim:ScWork){
    return !!current&&stableIntentJson(current.wire)===stableIntentJson(claim.state.wire)
  }

  return {
    listSyncLedger,
    scOrdinary:scMode,
    /** Account-scoped read-only inventory. No server calls or schema changes. */
    async readListSyncWork(accountId: string): Promise<SyncWork[]> {
      const tx = (await database).transaction(['accountDeletions','accountOperations','accountListMappings',
        'accountDraftLists','accountCompletionRequests','accountCompletions','accountItemVersions','accountFeed'])
      const [deleted, operations, mappings, drafts, requests, completions, feed] = await Promise.all([
        tx.objectStore('accountDeletions').get(accountId),
        tx.objectStore('accountOperations').index('byAccount').getAll(accountId),
        tx.objectStore('accountListMappings').index('byAccount').getAll(accountId),
        tx.objectStore('accountDraftLists').index('byAccount').getAll(accountId),
        tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId),
        tx.objectStore('accountCompletions').index('byAccount').getAll(accountId),
        tx.objectStore('accountFeed').get(accountId),
      ])
      const versions = operations.some(row => row.operation.kind === 'delete')
        ? await tx.objectStore('accountItemVersions').index('byAccount').getAll(accountId) : []
      await tx.done
      if (deleted) return []
      const local = new Map(mappings.map(row => [row.remoteListId, row.localListId]))
      const known = new Map(versions.map(row => [row.itemId, row.remoteListId]))
      const rows = new Map<string, SyncWork>()
      const add = (id: string, listIds: (string | undefined)[], kind: SyncWork['kind'], error = false, scope?: SyncWork['scope'], itemIds?: readonly string[], listAction?: SyncWork['listAction']) => {
        const ids = [...new Set(listIds.filter((v): v is string => !!v))]
        if (ids.length) rows.set(id, { id, listIds: ids, kind, ...(scope ? { scope } : {}), ...(itemIds ? { itemIds } : {}), ...(listAction ? { listAction } : {}), phase: error ? 'error' : 'waiting' })
      }
      for (const row of operations) {
        if (scMode && !row.sc) continue
        const op = row.operation
        add(op.operationId, [op.kind === 'upsert' ? op.item.listId : op.kind === 'delete' ?
          local.get(known.get(op.itemId) ?? '') : op.localListId], 'items', !!row.conflict || !!row.deferred || !!row.syncError || !!row.sc?.error || !!row.sc?.rejected, undefined,
          [op.kind === 'upsert' ? op.item.id : op.itemId])
        const work = rows.get(op.operationId)
        if(work&&row.lateReview)work.lateOperation='item'
        if (work && (op.kind === 'cloud-add' || op.kind === 'cloud-update')) {
          work.itemChange = { operationId: op.operationId, after: row.following?.item ?? op.item,
            before: op.kind === 'cloud-update' ? op.base : undefined,
            addition: op.kind === 'cloud-add', cancelling: !!row.cancellationId, editable: editableUpdate(row),
            canCancel: !row.conflict && !row.lateReview &&
              (op.kind === 'cloud-add' ? !op.recoverEquivalent || !!row.neverDispatched : !!op.base) }
        } else if (work && op.kind === 'cloud-delete' && op.base && !row.conflict) {
          // Retain the deleted item's confirmed snapshot for display only. It
          // must not enter the active item store, counters, bulk marks or archive.
          work.itemChange = { operationId: op.operationId, after: op.base, before: op.base,
            addition: false, deletion: true, cancelling: !!row.cancellationId,
            canCancel: !row.deferred && !row.cancellationId }
        }
        if(work?.itemChange&&row.sc){
          work.itemChange.editable=op.kind!=='cloud-delete'&&!row.sc.rejected&&!row.sc.importId
          work.itemChange.canCancel=!row.sc.importId&&!row.sc.claimed&&!row.sc.rejected&&
            !operations.some(other=>other.sc&&other.sc.sequence>row.sc!.sequence&&other.sc.wire.item_id===row.sc!.wire.item_id)
        }
      }
      function projectListIntent(work:SyncWork,key:ListIntentQueueKey,state:ListIntentQueueState|undefined,reviewOnly:boolean){
        if(!state&&!reviewOnly)return
        const status=reviewOnly?'review':state?.fence?'fenced':state?.receipt?.state==='done'?'done':
          state?.unknown?'unknown':state?.receipt?.conflicts.length?'conflict':state?.delivery??'unsent'
        work.listIntent={key,status,...(state?.command&&!state.unknown&&!state.fence?{canRetryCommand:true as const}:{})}
        if(status==='review')work.phase='waiting'
        if(status==='unknown'||status==='fenced'||status==='conflict')work.phase='error'
        // Only the durable, validated receipt can establish individual outcomes.
        // A previous known effect survives an unknown inspection. A previous
        // conflict is not a current actionable choice after unknown/fence.
        if(state?.receipt){
          const evidence=new Map<string,NonNullable<SyncWork['listIntentItems']>[number]>()
          for(const result of state.receipt.objects){
            const listId=local.get(String(result.list_id)),id=String(result.item_id)
            const outcome=result.outcome
            if(!listId||!work.listIds.includes(listId)||
              (outcome!=='archived'&&outcome!=='deleted'&&outcome!=='preserved'&&outcome!=='moved'&&outcome!=='reconciled'))continue
            const snapshot=result.base_snapshot as {name?:unknown}
            evidence.set(id,{id,listId,outcome,...(typeof snapshot.name==='string'?{name:snapshot.name}:{})})
          }
          for(const conflict of state.receipt.conflicts){
            const listId=local.get(String(conflict.list_id)),id=String(conflict.subject_id)
            if(conflict.subject_kind!=='item'||!listId||!work.listIds.includes(listId))continue
            const snapshot=conflict.observed as {name?:unknown}
            evidence.set(id,{id,listId,outcome:status==='conflict'?'conflict':'review',
              ...(typeof snapshot.name==='string'?{name:snapshot.name}:{})})
          }
          if(evidence.size)work.listIntentItems=[...evidence.values()]
        }
      }
      for (const draft of drafts) if (!scMode || draft.sc) add(draft.operationId, [draft.id], 'lists', !!draft.sc?.error||!!draft.sc?.rejected||!!draft.nameConflict&&!draft.creationDecision&&!draft.creationReceipt, undefined, undefined, 'create')
      for (const row of mappings) {
        for (const change of scMode ? [] : row.pendingSort ?? []) add(change.operationId,[row.localListId],'lists',false,undefined,undefined,'sort')
        for (const change of row.pendingMetadata ?? []){
          if (scMode && !change.sc) continue
          add(change.operationId,[change.localListId,change.targetId?local.get(change.targetId):undefined],
            'lists',!!(change.lateReview||change.metadataConflict||change.sc?.error||change.sc?.rejected),undefined,undefined,change.change.action)
          if(change.lateReview)rows.get(change.operationId)!.lateOperation='list'
          if(change.metadataConflict)rows.get(change.operationId)!.metadataConflict=change.metadataConflict
        }
        const merge = row.pendingMerge
        if (!scMode && merge) {
          add(merge.operationId, [merge.source.localListId, merge.target.localListId], 'lists', !!merge.reviewOnly, undefined, undefined, 'merge')
          projectListIntent(rows.get(merge.operationId)!,{accountId,operationId:merge.operationId,
            ...merge.source,kind:'merge'},merge.v2,!!merge.reviewOnly)
          if(!merge.v2&&!merge.reviewOnly&&merge.revisions)rows.get(merge.operationId)!.legacyReview={
            accountId,operationId:merge.operationId,...merge.source,kind:'merge'
          }
        }
      }
      const completionAction = (mode: CompletionMode): SyncWork['listAction'] => mode === 'delete_list' ? 'delete' : mode === 'archive_purchased' ? 'archive_purchased' : 'complete'
      for (const row of requests) {
        if (scMode && !row.sc) continue
        add(row.operationId, [row.localListId], 'lists', !!row.reviewOnly||!!row.sc?.error||!!row.sc?.rejected, undefined, undefined, completionAction(row.mode))
        const work = rows.get(row.operationId)
        if (work) {
          work.completionItems = (JSON.parse(row.items) as CompletionItems)
            .filter(([, , purchased]) => row.mode !== 'archive_purchased' || purchased)
            .map(([id,name,purchased]) => ({ id,name,archive:row.mode==='all_purchased' ||
              ((row.mode==='marked_only'||row.mode==='archive_purchased')&&purchased) }))
          projectListIntent(work,{accountId,operationId:row.operationId,localListId:row.localListId,
            remoteListId:row.remoteListId,kind:'completion'},row.v2,!!row.reviewOnly)
          work.canCancelList = !row.sc?.claimed && !row.sc?.rejected && !work.listIntent && !completions.some(({intent})=>intent.operationId===row.operationId)
        }
      }
      for (const { intent } of scMode ? [] : completions) {
        if (!rows.has(intent.operationId)) add(intent.operationId, [intent.localListId], 'lists', false, undefined, undefined, completionAction(intent.mode))
        const work = rows.get(intent.operationId)
        if (work) {
          work.completionItems ??= intent.itemIds.map(id=>({id,archive:intent.mode==='marked_only'?undefined:
            intent.mode==='all_purchased'||intent.mode==='archive_purchased'}))
          work.canCancelList = false
          if(!work.listIntent)work.legacyReview={
            accountId,operationId:intent.operationId,localListId:intent.localListId,
            remoteListId:intent.remoteListId,kind:'completion',
          }
        }
      }
      for (const change of feed?.deferred ?? []) add('deferred:' + change.entity + ':' +
        (change.entity === 'list' ? change.listId : change.itemId), [local.get(change.listId) ?? change.listId], 'feed', false, change.entity === 'list' ? 'lists' : 'items')
      return [...rows.values()]
    },
    /** Immediately notifies late subscribers if an older open tab blocks schema upgrade. */
    subscribeUpgradeBlocked(listener: () => void): () => void {
      blockedListeners.add(listener)
      if (upgradeBlocked) listener()
      return () => { blockedListeners.delete(listener) }
    },
    /** Atomic first-use initialization; preserves legacy stores and stable identity across restarts. */
    async ensureLocalProfiles(): Promise<LocalProfileRegistry> {
      const tx = (await database).transaction('localProfileRegistry', 'readwrite')
      const existing = await tx.store.get('device')
      if (existing) { await tx.done; return existing.registry }
      const registry = initializeProfiles(crypto.randomUUID(), Date.now())
      await tx.store.add({ key: 'device', registry })
      await tx.done
      return registry
    },
    async markAccountListsChanged(accountId: string): Promise<void> {
      const tx = (await database).transaction('localProfileRegistry', 'readwrite')
      await markListsChanged(tx.store, { accountId })
      await tx.done
    },
    async readReservedProfileSources(): Promise<string[]> {
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'guestImports'])
      const registry = (await tx.objectStore('localProfileRegistry').get('device'))?.registry
      if (!registry || registry.profiles.length <= MAX_LOCAL_PROFILES) return []
      const batches = await tx.objectStore('guestImports').getAll()
      await tx.done
      return batches.filter(batch => !batch.imported && batch.removeSource &&
        registry.profiles.some(profile => profile.cloudAccountId === batch.accountId)).map(batch => batch.key)
    },
    async readLocalProfiles(): Promise<LocalProfileRegistry | null> {
      return (await (await database).get('localProfileRegistry', 'device'))?.registry ?? null
    },
    /** Persist the selected mode in the same record as activeProfileId. Older
     * registries may use the explicit sessionStorage preference once; a saved
     * cloud binding or token by itself does not imply cloud intent. */
    async restoreWorkspaceSelection(legacyMode?: string | null): Promise<{ mode: WorkspaceMode; accountId: string | null }> {
      const tx = (await database).transaction(['localProfileRegistry','accountDeletions'], 'readwrite')
      const store = tx.objectStore('localProfileRegistry')
      const saved = await store.get('device')
      const registry = saved?.registry
      const profile = registry?.profiles.find(row => row.id === registry.activeProfileId)
      const account = profile?.cloudAccountId ?? null
      const mode = account && await tx.objectStore('accountDeletions').get(account)
        ? 'local' : restoredWorkspaceMode(registry ?? null, legacyMode)
      if (saved && saved.registry.workspaceMode !== mode)
        await store.put({ ...saved, registry: { ...saved.registry, workspaceMode: mode } })
      await tx.done
      return { mode, accountId: mode === 'cloud' ? account : null }
    },
    /** No Auth or network: record local intent without changing the selected profile. */
    async selectLocalWorkspace(): Promise<void> {
      const tx = (await database).transaction('localProfileRegistry','readwrite')
      const saved = await tx.store.get('device')
      if (saved && saved.registry.workspaceMode !== 'local')
        await tx.store.put({ ...saved, registry: { ...saved.registry, workspaceMode: 'local' } })
      await tx.done
    },
    /** Record explicit cloud activation of an existing local binding. This is
     * only intent; the caller must independently verify Auth before sending. */
    async selectSavedCloudWorkspace(profileId: string, accountId: string, isCurrent: () => boolean = () => true): Promise<void> {
      const tx = (await database).transaction(['localProfileRegistry','accountDeletions'],'readwrite')
      const done = tx.done
      void done.catch(() => {})
      const store = tx.objectStore('localProfileRegistry')
      try {
        const saved = await store.get('device')
        if (!saved?.registry.profiles.some(row => row.id === profileId && row.cloudAccountId === accountId) ||
            await tx.objectStore('accountDeletions').get(accountId) || !isCurrent())
          throw new Error('Cloud workspace binding is unavailable')
        await store.put({ ...saved, registry: { ...switchProfile(saved.registry,profileId,Date.now()), workspaceMode: 'cloud' } })
        if (!isCurrent()) throw new Error('Cloud workspace binding is unavailable')
        await done
      } catch (error) { try { tx.abort() } catch {} await done.catch(() => {}); throw error }
    },
    /** Copy legacy guest data into its original local profile, atomically and idempotently.
     * Legacy stores are deliberately retained for rollback and older clients.
     * This method does not activate profile-scoped writes in the UI.
     */
    async migrateLegacyGuestToProfile(): Promise<string> {
      const db = await database
      const tx = db.transaction([
        'localProfileRegistry', 'profileMigrations', 'lists', 'items', 'archives',
        'pendingOperations', 'profileLists', 'profileItems', 'profileArchives', 'profilePendingOperations',
      ], 'readwrite')
      const completion = tx.done
      void completion.catch(() => {})
      try {
        let registry = (await tx.objectStore('localProfileRegistry').get('device'))?.registry
        if (!registry) {
          registry = initializeProfiles(crypto.randomUUID(), Date.now())
          await tx.objectStore('localProfileRegistry').add({ key: 'device', registry })
        }
        // Only the original profile may inherit legacy guest data; a bound or
        // switched account must never be assigned the legacy guest namespace.
        const original = registry.profiles[0]
        if (!original || original.cloudAccountId !== null) throw new Error('Legacy guest profile ownership is ambiguous')
        const marker = await tx.objectStore('profileMigrations').get('legacy-guest-v1')
        if (marker) {
          if (marker.profileId !== original.id) throw new Error('Legacy migration owner mismatch')
          await completion
          return original.id
        }
        for (const record of await tx.objectStore('lists').getAll()) {
          const key = JSON.stringify([original.id, record.id])
          if (await tx.objectStore('profileLists').get(key)) throw new Error('Profile migration destination collision')
          await tx.objectStore('profileLists').add({ key, profileId: original.id, record })
        }
        for (const record of await tx.objectStore('items').getAll()) {
          const key = JSON.stringify([original.id, record.id])
          if (await tx.objectStore('profileItems').get(key)) throw new Error('Profile migration destination collision')
          await tx.objectStore('profileItems').add({ key, profileId: original.id, record })
        }
        for (const record of await tx.objectStore('archives').getAll()) {
          const key = JSON.stringify([original.id, record.id])
          if (await tx.objectStore('profileArchives').get(key)) throw new Error('Profile migration destination collision')
          await tx.objectStore('profileArchives').add({ key, profileId: original.id, record })
        }
        for (const record of await tx.objectStore('pendingOperations').getAll()) {
          const key = JSON.stringify([original.id, record.operationId])
          if (await tx.objectStore('profilePendingOperations').get(key)) throw new Error('Profile migration destination collision')
          await tx.objectStore('profilePendingOperations').add({ key, profileId: original.id, record })
        }
        await tx.objectStore('profileMigrations').add({
          key: 'legacy-guest-v1', profileId: original.id, completedAt: Date.now(),
        })
        await completion
        return original.id
      } catch (error) {
        try { tx.abort() } catch { /* transaction already completed or aborted */ }
        await completion.catch(() => {})
        throw error
      }
    },
    /** Transactionally validate the entire guest snapshot and record cutover readiness.
     * No UI or legacy writer is switched by this marker alone.
     */
    async markGuestCutoverReady(): Promise<string> {
      const db = await database
      const tx = db.transaction([
        'localProfileRegistry', 'profileMigrations', 'profileCutover',
        'lists', 'items', 'archives', 'pendingOperations',
        'profileLists', 'profileItems', 'profileArchives', 'profilePendingOperations',
      ], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        const registry = (await tx.objectStore('localProfileRegistry').get('device'))?.registry
        const original = registry?.profiles[0]
        const migration = await tx.objectStore('profileMigrations').get('legacy-guest-v1')
        if (!original || original.cloudAccountId !== null || !migration ||
            migration.profileId !== original.id) throw new Error('Original guest migration missing or ambiguous')
        // Late legacy-only additions can be replayed safely. Conflicting edits,
        // deletions, or profile-side edits are ambiguous and block cutover.
        // All reconciliation and the fence marker share one readwrite transaction.
        const reconcile = async <T extends { id: string }>(
          source: T[], scoped: ProfileOwnedRecord<T>[],
          store: 'profileLists' | 'profileItems' | 'profileArchives',
        ) => {
          const byId = new Map(source.map(row => [row.id, row]))
          for (const entry of scoped) {
            const legacy = byId.get(entry.record.id)
            if (!legacy || entry.key !== JSON.stringify([original.id, entry.record.id]) ||
                JSON.stringify(legacy) !== JSON.stringify(entry.record)) {
              throw new Error('Legacy guest data conflicts with profile snapshot; cutover blocked')
            }
          }
          const copied = new Set(scoped.map(row => row.record.id))
          for (const row of source) if (!copied.has(row.id)) {
            const key = JSON.stringify([original.id, row.id])
            await tx.objectStore(store).add({ key, profileId: original.id, record: row as unknown as ShoppingListRecord & Item & ArchivedListRecord })
          }
        }
        const lists = await tx.objectStore('lists').getAll()
        const profileLists = await tx.objectStore('profileLists').index('byProfile').getAll(original.id)
        const items = await tx.objectStore('items').getAll()
        const profileItems = await tx.objectStore('profileItems').index('byProfile').getAll(original.id)
        const archives = await tx.objectStore('archives').getAll()
        const profileArchives = await tx.objectStore('profileArchives').index('byProfile').getAll(original.id)
        const pending = await tx.objectStore('pendingOperations').getAll()
        const profilePending = await tx.objectStore('profilePendingOperations').index('byProfile').getAll(original.id)
        await reconcile(lists, profileLists, 'profileLists')
        await reconcile(items, profileItems, 'profileItems')
        await reconcile(archives, profileArchives, 'profileArchives')
        const legacyQueue = new Map(pending.map(row => [row.operationId, row]))
        for (const entry of profilePending) {
          const legacy = legacyQueue.get(entry.record.operationId)
          if (!legacy || entry.key !== JSON.stringify([original.id, entry.record.operationId]) ||
              JSON.stringify(legacy) !== JSON.stringify(entry.record)) {
            throw new Error('Legacy pending operations conflict with profile snapshot; cutover blocked')
          }
        }
        const copiedOperations = new Set(profilePending.map(row => row.record.operationId))
        for (const row of pending) if (!copiedOperations.has(row.operationId)) {
          const key = JSON.stringify([original.id, row.operationId])
          await tx.objectStore('profilePendingOperations').add({ key, profileId: original.id, record: row })
        }
        const existing = await tx.objectStore('profileCutover').get('legacy-guest-v1')
        if (existing && existing.profileId !== original.id) throw new Error('Cutover ownership mismatch')
        if (!existing) await tx.objectStore('profileCutover').add({
          key: 'legacy-guest-v1', profileId: original.id, activatedAt: Date.now(),
        })
        await done
        return original.id
      } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        await done.catch(() => {})
        throw error
      }
    },
    async readGuestCutoverOwner(): Promise<string | null> {
      return (await (await database).get('profileCutover', 'legacy-guest-v1'))?.profileId ?? null
    },
    /** Profile-local queue acknowledgement; cannot touch another profile. */
    async acknowledgeProfilePending(profileId: string, operationId: string): Promise<void> {
      if (!profileId.trim() || !operationId.trim()) throw new Error('Profile and operation IDs required')
      await (await database).delete('profilePendingOperations', JSON.stringify([profileId, operationId]))
    },
    /** Atomically delete a one-off list and its own profile's items. */
    async deleteProfileList(profileId: string, listId: string): Promise<void> {
      if (!profileId.trim() || !listId.trim()) throw new Error('Profile and list IDs required')
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profileLists', 'profileItems', 'guestImports'], 'readwrite')
      if ((await tx.objectStore('guestImports').get(profileId))?.removeSource) {
        tx.abort(); await tx.done.catch(() => {})
        throw new Error('Профиль переносится в аккаунт. Повторите вход для завершения переноса.')
      }
      const done = tx.done
      void done.catch(() => {})
      try {
        const key = JSON.stringify([profileId, listId])
        if (!await tx.objectStore('profileLists').get(key)) throw new Error('Список не найден в профиле')
        const items = await tx.objectStore('profileItems').index('byProfile').getAll(profileId)
        for (const row of items) if (row.record.listId === listId) await tx.objectStore('profileItems').delete(row.key)
        await tx.objectStore('profileLists').delete(key)
        await markListsChanged(tx.objectStore('localProfileRegistry'), { profileId })
        await done
      } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        await done.catch(() => {})
        throw error
      }
    },
    /** Add a separate local profile without modifying the original profile's data. */
    async createLocalProfile(id: string, createdAt: number): Promise<LocalProfileRegistry> {
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profileCutover'], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        const current = await tx.objectStore('localProfileRegistry').get('device')
        if (!current) throw new Error('Initialize local profiles first')
        const cutover = await tx.objectStore('profileCutover').get('legacy-guest-v1')
        if (!cutover) throw new Error('Profile cutover is not active')
        if (current.registry.profiles[0]?.id !== cutover.profileId) throw new Error('Profile cutover owner mismatch')
        const stable = { ...current.registry, profiles: current.registry.profiles.map((p, index) =>
          p.cloudAccountId ? p : { ...p, name: profileName(p, index) }) }
        const names = new Set(stable.profiles.map((p, index) => profileName(p, index)))
        let number = stable.profiles.length + 1
        while (names.has(`Локальный профиль ${number}`)) number++
        const registry = addProfile(stable, { id, cloudAccountId: null, createdAt, name: `Локальный профиль ${number}` })
        await tx.objectStore('localProfileRegistry').put({ key: 'device', registry })
        await done
        return registry
      } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        await done.catch(() => {})
        throw error
      }
    },
    /** Bind an existing secondary local profile to an independently verified account.
     * Never claim the original guest: its offline lists must survive sign-out.
     * The caller must verify the live server identity before calling this method.
     */
    async bindVerifiedLocalProfile(profileId: string, verifiedAccountId: string): Promise<LocalProfileRegistry> {
      if (!profileId.trim() || !verifiedAccountId.trim()) throw new Error('Verified profile and account required')
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profileCutover'], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        const current = await tx.objectStore('localProfileRegistry').get('device')
        const cutover = await tx.objectStore('profileCutover').get('legacy-guest-v1')
        if (!current || !cutover || current.registry.profiles[0]?.id !== cutover.profileId) {
          throw new Error('Profile cutover is not active')
        }
        if (profileId === cutover.profileId) throw new Error('Original guest profile must remain unbound')
        const registry = bindProfile(current.registry, profileId, verifiedAccountId)
        await tx.objectStore('localProfileRegistry').put({ key: 'device', registry })
        await done
        return registry
      } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        await done.catch(() => {})
        throw error
      }
    },
    async readInstallationIdentity(): Promise<{ id: string; proof: string }> {
      const tx = (await database).transaction('installationIdentity', 'readwrite')
      const existing = await tx.store.get('device')
      const identity = existing ?? { id: crypto.randomUUID(), proof: crypto.randomUUID() }
      if (!existing) await tx.store.add(identity, 'device')
      await tx.done
      return identity
    },
    async readAccountDeletions(): Promise<AccountDeletionRecord[]> {
      return (await database).getAll('accountDeletions')
    },
    async isDeletedAccount(accountId: string): Promise<boolean> {
      return !!await (await database).get('accountDeletions', accountId)
    },
    async rememberDeletedAccount(accountId: string): Promise<void> {
      const tx = (await database).transaction('accountDeletions', 'readwrite')
      if (!await tx.store.get(accountId)) await tx.store.add({ accountId, purged: false })
      await tx.done
      listSyncLedger.reset(accountId)
    },
    async purgeDeletedAccount(accountId: string): Promise<void> {
      const accountIndexed = ['accountItems', 'accountOperations', 'accountCompletions', 'accountCompletionRequests',
        'accountListMappings', 'accountItemVersions', 'accountDraftLists'] as const
      const profileIndexed = ['profileLists', 'profileItems', 'profileArchives', 'profilePendingOperations'] as const
      const tx = (await database).transaction(['accountDeletions', 'localProfileRegistry', 'profileMigrations',
        'profileCutover', 'accountArchiveCache', 'accountFeed', 'accountSyncEvents', 'guestImports', 'lists', 'items', 'archives', 'pendingOperations', ...accountIndexed, ...profileIndexed], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        const marker = await tx.objectStore('accountDeletions').get(accountId)
        if (!marker) throw new Error('Account deletion is not confirmed')
        if (!marker.purged) {
          for (const storeName of accountIndexed) {
            const store = tx.objectStore(storeName)
            for (const key of await store.index('byAccount').getAllKeys(accountId)) await store.delete(key)
          }
          await tx.objectStore('accountArchiveCache').delete(accountId)
          await tx.objectStore('accountFeed').delete(accountId)
          await tx.objectStore('accountSyncEvents').delete(accountId)
          await tx.objectStore('profileMigrations').delete('restore-account:' + accountId)
          const imports = tx.objectStore('guestImports')
          const legacyOwner = (await tx.objectStore('profileMigrations').get('legacy-guest-v1'))?.profileId
          const legacyImport = legacyOwner ? await imports.get(legacyOwner) : undefined
          if (legacyImport?.accountId === accountId && legacyImport.removeSource && legacyImport.imported) {
            for (const store of ['lists', 'items', 'archives', 'pendingOperations'] as const) await tx.objectStore(store).clear()
          }
          for (const batch of await imports.getAll()) {
            if (batch.accountId === accountId) await imports.delete(batch.key)
          }
          const registries = tx.objectStore('localProfileRegistry')
          const saved = await registries.get('device')
          const profile = saved?.registry.profiles.find(row => row.cloudAccountId === accountId)
          if (saved && profile) {
            for (const storeName of profileIndexed) {
              const store = tx.objectStore(storeName)
              for (const key of await store.index('byProfile').getAllKeys(profile.id)) await store.delete(key)
            }
            const registry = saved.registry.profiles.length === 1
              ? { ...saved.registry, profiles: [...saved.registry.profiles,
                { id: crypto.randomUUID(), cloudAccountId: null, createdAt: Date.now(), name: 'Мои покупки' }] }
              : saved.registry
            const remaining = removeProfileMetadata(registry, profile.id)
            const fence = tx.objectStore('profileCutover')
            const cutover = await fence.get('legacy-guest-v1')
            if (cutover?.profileId === profile.id) await fence.put({ ...cutover, profileId: remaining.profiles[0].id })
            await registries.put({ key: 'device', registry: remaining })
          }
          await tx.objectStore('accountDeletions').put({ ...marker, purged: true })
        }
        await done
      } catch (error) {
        try { tx.abort() } catch { /* already closed */ }
        await done.catch(() => {})
        throw error
      }
    },
    async readAccountDeletionConfirmation(accountId: string): Promise<number | undefined> {
      const saved = await (await database).get('localProfileRegistry', 'device')
      return saved?.registry.profiles.find(row => row.cloudAccountId === accountId)?.deletionConfirmedAt
    },
    async recordAccountDeletionConfirmation(accountId: string, at: number, isCurrent: () => boolean = () => true): Promise<void> {
      if (!Number.isFinite(at) || !isCurrent()) return
      const tx = (await database).transaction(['localProfileRegistry','accountDeletions'], 'readwrite')
      const registries = tx.objectStore('localProfileRegistry')
      const [saved, marker] = await Promise.all([registries.get('device'),tx.objectStore('accountDeletions').get(accountId)])
      if (saved && !marker && isCurrent() && saved.registry.profiles.some(row => row.cloudAccountId === accountId)) {
        await registries.put({ key:'device', registry:{ ...saved.registry, profiles:saved.registry.profiles.map(row =>
          row.cloudAccountId === accountId ? {...row,deletionConfirmedAt:
            Math.max((row.deletionConfirmedAt ?? 0) <= Date.now() ? row.deletionConfirmedAt ?? 0 : 0, at)} : row) } })
      }
      await tx.done
    },
    /** Consent is explicit and belongs to the active unbound source or the
     * independent source captured by an explicit linked activation, never another account. */
    async ensureVerifiedAccountProfile(verifiedAccountId: string, options: {
      login?: string; sourceProfileId?: string; collisionMode?: 'separate' | 'merge'; scConsent?: true
      activationSelection?: { profileId: string; mode: WorkspaceMode | undefined; isCurrent: () => boolean; linkedSourceProfileId?: string }
    } = {}): Promise<LocalProfileRegistry> {
      if (!verifiedAccountId.trim()) throw new Error('Verified account required')
      const db = await database
      const tx = db.transaction(['accountDeletions', 'localProfileRegistry', 'profileCutover', 'guestImports', 'profileLists', 'profileItems', 'profileArchives', 'profilePendingOperations'], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        if (await tx.objectStore('accountDeletions').get(verifiedAccountId)) throw new Error('Account deletion was confirmed')
        const current = await tx.objectStore('localProfileRegistry').get('device')
        const cutover = await tx.objectStore('profileCutover').get('legacy-guest-v1')
        if (!current || !cutover || current.registry.profiles[0]?.id !== cutover.profileId) throw new Error('Profile cutover is not active')
        current.registry = { ...current.registry, profiles: current.registry.profiles.map((p, index) =>
          p.cloudAccountId ? p : { ...p, name: profileName(p, index) }) }
        const existing = current.registry.profiles.find(p => p.cloudAccountId === verifiedAccountId)
        const selection = options.activationSelection
        const linkedConsent = !!selection?.linkedSourceProfileId &&
          selection.mode === 'cloud' && existing?.id === selection.profileId &&
          selection.linkedSourceProfileId === options.sourceProfileId
        if (selection && (!selection.isCurrent() || current.registry.activeProfileId !== selection.profileId ||
            current.registry.workspaceMode !== selection.mode ||
            (selection.mode === 'cloud' && (existing?.id !== selection.profileId || (!!options.sourceProfileId && !linkedConsent))) ||
            (!!selection.linkedSourceProfileId && !linkedConsent)))
          throw new Error('Cloud activation selection changed')
        if (options.sourceProfileId) {
          const source = current.registry.profiles.find(p => p.id === options.sourceProfileId)
          if (!source || source.cloudAccountId || (!linkedConsent && current.registry.activeProfileId !== source.id) || (scMode?!options.scConsent||!!options.collisionMode:!options.collisionMode||!!options.scConsent))
            throw new Error('Transfer source changed; consent required')
          const prior = await tx.objectStore('guestImports').get(source.id)
          if (prior && !prior.imported && prior.accountId !== verifiedAccountId) throw new Error('Profile transfer already assigned')
          if (!prior || prior.imported) {
            const [lists, items, archives] = await Promise.all([
              tx.objectStore('profileLists').index('byProfile').getAll(source.id),
              tx.objectStore('profileItems').index('byProfile').getAll(source.id),
              tx.objectStore('profileArchives').index('byProfile').getAll(source.id),
            ])
            if(scMode&&(await tx.objectStore('profilePendingOperations').index('byProfile').count(source.id)))throw new ScUpdateRequired()
            if (selection && !selection.isCurrent()) throw new Error('Cloud activation selection changed')
            await tx.objectStore('guestImports').put({ key: source.id, accountId: verifiedAccountId,
              operationId: crypto.randomUUID(), imported: false, removeSource: true, collisionMode: options.collisionMode,
              ...(scMode?{sc:{version:3 as const,stamp:Date.now(),pending:[],receipts:[],history:[]}}:cloudListSymbolsEnabled() ? { symbolProtocol: true as const } : {}),
              lists: lists.map(r => r.record), items: items.map(r => r.record), archives: archives.map(r => r.record) })
          }
        }
        let registry = existing ? { ...current.registry, activeProfileId: existing.id }
          : addProfile(current.registry, { id: crypto.randomUUID(), cloudAccountId: verifiedAccountId, createdAt: Date.now() }, options.sourceProfileId)
        const activatedAt = Date.now()
        registry = { ...registry, workspaceMode: 'cloud', profiles: registry.profiles.map(p => p.cloudAccountId === verifiedAccountId
          ? { ...p, login: options.login?.trim() || p.login, lastActivatedAt: activatedAt, lastCloudActivatedAt: activatedAt } : p) }
        if (selection && !selection.isCurrent()) throw new Error('Cloud activation selection changed')
        await tx.objectStore('localProfileRegistry').put({ key: 'device', registry })
        if (selection && !selection.isCurrent()) throw new Error('Cloud activation selection changed')
        await done
        return registry
      } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        await done.catch(() => {})
        throw error
      }
    },
    async setProfileTransferPromptSkipped(profileId: string, skipped: boolean): Promise<LocalProfileRegistry> {
      const tx = (await database).transaction('localProfileRegistry', 'readwrite')
      const current = await tx.store.get('device')
      const profile = current?.registry.profiles.find(row => row.id === profileId)
      if (!current || !profile || profile.cloudAccountId) {
        await tx.done
        throw new Error('An independent local profile is required')
      }
      const registry = { ...current.registry, profiles: current.registry.profiles.map(row =>
        row.id === profileId ? { ...row, skipTransferPrompt: skipped } : row) }
      await tx.store.put({ key: 'device', registry })
      await tx.done
      return registry
    },
    async renameLocalProfile(profileId: string, name: string): Promise<LocalProfileRegistry> {
      name = name.trim()
      if (!name || name.length > 120) throw new Error('Введите имя от 1 до 120 символов.')
      const tx = (await database).transaction(['localProfileRegistry', 'guestImports'], 'readwrite')
      const current = await tx.objectStore('localProfileRegistry').get('device')
      const profile = current?.registry.profiles.find(p => p.id === profileId)
      if (!current || !profile || profile.cloudAccountId || (await tx.objectStore('guestImports').get(profileId))?.removeSource) {
        tx.abort(); await tx.done.catch(() => {})
        throw new Error('Имя связанного или переносимого профиля изменить нельзя.')
      }
      const registry = { ...current.registry, profiles: current.registry.profiles.map(p => p.id === profileId ? { ...p, name } : p) }
      await tx.objectStore('localProfileRegistry').put({ key: 'device', registry })
      await tx.done
      return registry
    },
    async readGuestImports(accountId: string): Promise<GuestImport[]> {
      return (await (await database).getAll('guestImports')).filter(row => row.accountId === accountId && !row.imported)
    },
    /** Freeze one add-only ordinary outbox and independent historical keys.
     * No network call or source deletion occurs in this transaction. */
    async stageScGuestImports(accountId:string,isActive:()=>boolean,archiveOperationId?:string):Promise<void>{
      if(!scMode)throw new ScUpdateRequired()
      const tx=(await database).transaction(['accountDeletions','guestImports','localProfileRegistry','accountDraftLists',
        'accountListMappings','accountOperations','accountCompletionRequests','accountCompletions'],'readwrite')
      const done=tx.done;void done.catch(()=>{})
      try{
        if(!isActive()||await tx.objectStore('accountDeletions').get(accountId))throw new Error('Account changed')
        const transfers=tx.objectStore('guestImports'),drafts=tx.objectStore('accountDraftLists'),queue=tx.objectStore('accountOperations')
        const batches=(await transfers.getAll()).filter(b=>b.accountId===accountId&&!b.imported&&
          (!archiveOperationId||b.archiveOnly&&b.operationId===archiveOperationId))
        if(batches.some(b=>b.sc?.version!==3||b.collisionMode))throw new ScUpdateRequired()
        if(!batches.length){await done;return}
        const registry=(await tx.objectStore('localProfileRegistry').get('device'))?.registry
        if(!registry?.profiles.some(p=>p.cloudAccountId===accountId))throw new Error('Transfer target missing')
        const [ds,ms,ops,rs,legacy]=await Promise.all([drafts.index('byAccount').getAll(accountId),
          tx.objectStore('accountListMappings').index('byAccount').getAll(accountId),queue.index('byAccount').getAll(accountId),
          tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId),tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)])
        const ordinary=archiveOperationId?[]:scWork(ds,ms,ops,rs,legacy)
        if(ordinary.some(w=>w.state.rejected))throw new ScUpdateRequired()
        let sequence=ordinary.reduce((max,w)=>Math.max(max,w.state.sequence),0)
        for(const batch of batches){
          const state=batch.sc!
          if(state.staged)continue
          if(archiveOperationId&&(!batch.archiveOnly||batch.removeSource)||
            batch.removeSource&&!registry.profiles.some(p=>p.id===batch.key&&!p.cloudAccountId)||
            batch.archiveOnly&&(batch.lists.length||batch.items.length)||!batch.archiveOnly&&!batch.removeSource)
            throw new Error('Transfer source changed')
          const listIds=new Map<string,string>(),historyIds=new Map<string,string>(),pending:string[]=[]
          for(const list of batch.lists){
            if(listIds.has(list.id)||!list.name.trim()||list.name.trim().length>120)throw new Error('Invalid source list')
            const id=crypto.randomUUID(),operationId=crypto.randomUUID(),name=list.name.trim(),symbol=isListSymbol(list.symbol)?list.symbol:initialListSymbol(name)
            listIds.set(list.id,id);pending.push(operationId)
            // Do not infer identity from a cached cloud name. The ordinary
            // writer will adopt the canonical identity under its normal lock.
            const sc={...scStored('list.create',operationId,id,{name,symbol},state.stamp,++sequence),importId:batch.operationId}
            await drafts.add({...list,id,name,symbol,kind:'permanent',accountId,key:accountKey(accountId,id),
              operationId,updatedAt:state.stamp,neverDispatched:true,sc})
          }
          const seen=new Set<string>()
          for(const source of batch.items){
            const listId=listIds.get(source.listId)
            if(!listId||seen.has(source.id))throw new Error('Invalid source purchase')
            seen.add(source.id)
            const item={...source,id:crypto.randomUUID(),listId},operationId=crypto.randomUUID()
            pending.push(operationId)
            const operation:CloudPendingOperation={kind:'cloud-add',operationId,localListId:listId,remoteListId:listId,itemId:item.id,item}
            const sc={...scStored('item.add',operationId,listId,itemPatch(undefined,item),state.stamp,++sequence,item.id),importId:batch.operationId}
            // The locked source is the optimistic copy. Only a verified
            // receipt projects a purchase into the destination.
            await queue.add({key:accountKey(accountId,operationId),accountId,operation,queuedAt:state.stamp,neverDispatched:true,sc})
          }
          const archiveIds=new Set<string>()
          const history=batch.archives.map(source=>{
            if(archiveIds.has(source.id)||!source.items.length||!Number.isFinite(source.completedAt))throw new Error('Invalid source archive')
            archiveIds.add(source.id)
            let sourceListId=historyIds.get(source.sourceListId)
            if(!sourceListId){sourceListId=crypto.randomUUID();historyIds.set(source.sourceListId,sourceListId)}
            return {sourceId:source.id,sourceListId,operationId:crypto.randomUUID()}
          })
          await transfers.put({...batch,sc:{...state,staged:true,pending,receipts:[],history}})
        }
        if(!isActive())throw new Error('Account changed')
        await done
        listSyncLedger.changed()
      }catch(error){try{tx.abort()}catch{}await done.catch(()=>{});throw error}
    },
    async confirmGuestImport(batch: GuestImport, mappings: readonly {
      id: string; name: string; kind: 'permanent' | 'oneoff'; position: number; symbol?: string
    }[], items: readonly { item: Item; version: number }[], confirmedArchive?: CloudArchiveCompletion[],isActive:()=>boolean=()=>true): Promise<void> {
      const tx = (await database).transaction(['accountDeletions', 'accountArchiveCache', 'guestImports', 'accountListMappings', 'accountItems', 'accountItemVersions', 'localProfileRegistry', 'profileCutover', 'profileLists', 'profileItems', 'profileArchives', 'profilePendingOperations'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(batch.accountId)) throw new Error('Account data was deleted')
      const done = tx.done
      void done.catch(() => {})
      try {
        const current = await tx.objectStore('guestImports').get(batch.key)
        if (!current || current.accountId !== batch.accountId || current.operationId !== batch.operationId)
          throw new Error('Guest import ownership changed')
        if (!current.imported) {
          if(scMode){
            if(!isActive()||!current.sc?.staged||current.sc.pending.length||!batch.sc||stableIntentJson(current.sc)!==stableIntentJson(batch.sc)||
              current.sc.receipts.length!==current.lists.length+current.items.length||mappings.length||items.length||
              !confirmedArchive||confirmedArchive.length!==current.archives.length)throw new Error('SC transfer is not fully confirmed')
            for(const [index,source] of current.archives.entries()){
              const key=current.sc.history[index],archive=confirmedArchive[index]
              if(!key||key.sourceId!==source.id||archive.operationId!==key.operationId||archive.sourceListId!==key.sourceListId||
                archive.sourceListName!==source.name||Date.parse(archive.completedAt)!==source.completedAt||archive.pending||
                archive.items.length!==source.items.length||source.items.some((item,ordinal)=>{
                  const saved=archive.items.find(row=>row.ordinal===ordinal)
                  return !saved||saved.name!==item.name||saved.quantity!==(item.quantity??null)||saved.unit!==(item.unit??null)
                }))throw new Error('SC historical archive proof mismatch')
            }
            const cache=tx.objectStore('accountArchiveCache'),existing=await cache.get(batch.accountId)
            const rows=new Map(existing?.snapshots.map(row=>[row.id,row])??[]),verified=new Set(existing?.verifiedReceiptIds??[])
            for(const row of confirmedArchive){const previous=rows.get(row.id);rows.set(row.id,previous&&verified.has(row.id)?mergeVerifiedArchive(previous,row):row);verified.add(row.id)}
            if(confirmedArchive.length)await cache.put({...existing,accountId:batch.accountId,snapshots:[...rows.values()].sort((a,b)=>Date.parse(b.completedAt)-Date.parse(a.completedAt)),
              verifiedReceiptIds:[...verified],awaitingRefresh:existing?.awaitingRefresh?.filter(id=>!verified.has(id))})
          }else if(current.sc)throw new ScUpdateRequired()
          if (current.archiveOnly&&!scMode) {
            if (!confirmedArchive || confirmedArchive.length !== current.archives.length) throw new Error('Archive transfer not confirmed')
            const cache = tx.objectStore('accountArchiveCache')
            const existing = await cache.get(batch.accountId)
            const ids = new Set(confirmedArchive.map(row => row.id))
            await cache.put({ ...existing,accountId: batch.accountId, awaitingRefresh: [...new Set([...(existing?.awaitingRefresh ?? []), ...ids])],
              snapshots: [...confirmedArchive, ...(existing?.snapshots.filter(row => !ids.has(row.id)) ?? [])] })
          }
          for (const { id, name, kind, position, symbol } of mappings) {
            const key = accountKey(batch.accountId, id)
            const existing = (await tx.objectStore('accountListMappings').index('byAccount').getAll(batch.accountId)).find(row => row.remoteListId === id)
            if (existing) continue
            await tx.objectStore('accountListMappings').add({
              key, accountId: batch.accountId, localListId: id, remoteListId: id, symbol, metadata: { name, kind, position, ...(isListSymbol(symbol) && cloudListSymbolsEnabled() ? { symbol } : {}) },
            })
          }
          for (const { item, version } of items) {
            const key = accountKey(batch.accountId, item.id)
            if (await tx.objectStore('accountItems').get(key)) continue
            const mapping = (await tx.objectStore('accountListMappings').index('byAccount').getAll(batch.accountId)).find(row => row.remoteListId === item.listId)
            await tx.objectStore('accountItems').add({ key, accountId: batch.accountId, item: { ...item, listId: mapping?.localListId ?? item.listId } })
            await tx.objectStore('accountItemVersions').add({
              key, accountId: batch.accountId, itemId: item.id, remoteListId: item.listId, version,
            })
          }
          if (current.removeSource) {
            const saved = await tx.objectStore('localProfileRegistry').get('device')
            if (!saved?.registry.profiles.some(p => p.cloudAccountId === batch.accountId)) throw new Error('Transfer target missing')
            const registry = removeProfileMetadata(saved.registry, batch.key)
            for (const storeName of ['profileLists', 'profileItems', 'profileArchives', 'profilePendingOperations'] as const) {
              const store = tx.objectStore(storeName)
              for (const key of await store.index('byProfile').getAllKeys(batch.key)) await store.delete(key)
            }
            const cutover = await tx.objectStore('profileCutover').get('legacy-guest-v1')
            if (cutover?.profileId === batch.key) await tx.objectStore('profileCutover').put({ ...cutover, profileId: registry.profiles[0].id })
            await tx.objectStore('localProfileRegistry').put({ key: 'device', registry })
            await markListsChanged(tx.objectStore('localProfileRegistry'), { accountId: batch.accountId })
          }
          if(scMode&&!isActive())throw new Error('Transfer identity changed')
          await tx.objectStore('guestImports').put({ ...current, imported: true, lists: [], items: [], archives: [] })
          if(scMode&&!isActive())throw new Error('Transfer identity changed')
        }
        await done
      } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        await done.catch(() => {})
        throw error
      }
    },
    /** Persist the active local profile. Does not authenticate or rebind cloud accounts. */
    async switchLocalProfile(profileId: string, expectedIndependentSourceId?: string): Promise<LocalProfileRegistry> {
      if (!profileId.trim()) throw new Error('Profile ID required')
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profileCutover'], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        const current = await tx.objectStore('localProfileRegistry').get('device')
        if (!current) throw new Error('Local profiles not initialized')
        const cutover = await tx.objectStore('profileCutover').get('legacy-guest-v1')
        if (!cutover) throw new Error('Profile cutover is not active')
        if (expectedIndependentSourceId && (current.registry.workspaceMode === 'cloud' ||
          current.registry.activeProfileId !== expectedIndependentSourceId ||
          !current.registry.profiles.some(p=>p.id===expectedIndependentSourceId&&!p.cloudAccountId)))
          throw new Error('Local profile selection changed')
        const registry = switchProfile(current.registry, profileId, Date.now())
        await tx.objectStore('localProfileRegistry').put({ key: 'device', registry })
        await done
        return registry
      } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        await done.catch(() => {})
        throw error
      }
    },
    async readLocalProfileDeletion(profileId: string) {
      const tx = (await database).transaction(['localProfileRegistry', 'profileArchives', 'profileItems'])
      const [saved, archives, items] = await Promise.all([
        tx.objectStore('localProfileRegistry').get('device'),
        tx.objectStore('profileArchives').index('byProfile').getAllKeys(profileId),
        tx.objectStore('profileItems').index('byProfile').getAll(profileId),
      ])
      await tx.done
      if (!saved?.registry.profiles.some(profile => profile.id === profileId)) throw new Error('Unknown local profile')
      return { registry: saved.registry, archiveCount: archives.length, hasMarked: items.some(row => row.record.purchased) }
    },
    /** Transfer and purge device data in one transaction. Linked sources only clear their local cache. */
    async deleteLocalProfile(profileId: string, confirmationId: string, choice?: {
      archiveCount: number; hasMarked: boolean
      target?: { id: string; accountId: string | null } | 'new'
      archiveOperationId?: string
    }, linked?: { accountId: string; discardPending: boolean }): Promise<LocalProfileRegistry> {
      if (!profileId.trim() || confirmationId !== profileId) throw new Error('Profile deletion confirmation mismatch')
      const db = await database
      const tx = db.transaction([
        'localProfileRegistry', 'profileCutover', 'profileLists', 'profileItems',
        'profileArchives', 'profilePendingOperations', 'guestImports', 'profileMigrations', 'accountDeletions',
        'lists', 'items', 'archives', 'pendingOperations',
        'accountItems', 'accountOperations', 'accountCompletions', 'accountCompletionRequests', 'accountListMappings', 'accountItemVersions', 'accountArchiveCache', 'accountDraftLists', 'accountFeed', 'accountSyncEvents',
      ], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        const current = await tx.objectStore('localProfileRegistry').get('device')
        if (!current) throw new Error('Local profiles not initialized')
        const cutover = await tx.objectStore('profileCutover').get('legacy-guest-v1')
        if (!cutover) throw new Error('Profile cutover is not active')
        if ((await tx.objectStore('guestImports').get(profileId))?.removeSource) throw new Error('Profile has unsynced operations; deletion blocked')
        const source = current.registry.profiles.find(profile => profile.id === profileId)
        if (!source) throw new Error('Unknown local profile')
        const accountId = source.cloudAccountId
        if (linked && accountId !== linked.accountId) throw new Error('Profile deletion target changed')
        const archives = tx.objectStore('profileArchives')
        const snapshots = await archives.index('byProfile').getAll(profileId)
        if ((accountId && choice) || (!accountId && snapshots.length && !choice))
          throw new Error('Profile deletion preview changed')
        if (!accountId && choice && (snapshots.length !== choice.archiveCount ||
            (!choice.hasMarked && (await tx.objectStore('profileItems').index('byProfile').getAll(profileId))
              .some(row => row.record.purchased)))) {
          throw new Error('Profile deletion preview changed')
        }
        if (accountId) {
          const [operations, completions, requests, drafts, imports] = await Promise.all([
            tx.objectStore('accountOperations').index('byAccount').count(accountId),
            tx.objectStore('accountCompletions').index('byAccount').count(accountId),
            tx.objectStore('accountCompletionRequests').index('byAccount').count(accountId),
            tx.objectStore('accountDraftLists').index('byAccount').count(accountId),
            tx.objectStore('guestImports').getAll(),
          ])
          const pending = operations || completions || requests || drafts || imports.some(batch => batch.accountId === accountId && !batch.imported) ||
              (await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)).some(row => row.pendingMetadata?.length || row.pendingSort?.length || row.pendingMerge) ||
              await tx.objectStore('profilePendingOperations').index('byProfile').count(profileId)
          if (pending && !linked?.discardPending)
            throw new Error('Profile has unsynced operations; deletion blocked')
          // Explicit local-copy removal never sends a server deletion. Removing
          // an unfinished import releases its independent source, not its data.
          const legacyOwner=(await tx.objectStore('profileMigrations').get('legacy-guest-v1'))?.profileId
          if(legacyOwner&&imports.some(batch=>batch.key===legacyOwner&&batch.accountId===accountId&&batch.imported&&batch.removeSource)){
            for(const name of ['lists','items','archives','pendingOperations'] as const)await tx.objectStore(name).clear()
          }
          for(const batch of imports)if(batch.accountId===accountId)await tx.objectStore('guestImports').delete(batch.key)
          await tx.objectStore('profileMigrations').put({
            key: 'restore-account:' + accountId, profileId, completedAt: Date.now(),
          })
          await tx.objectStore('accountArchiveCache').delete(accountId)
          await tx.objectStore('accountFeed').delete(accountId)
          await tx.objectStore('accountSyncEvents').delete(accountId)
          for (const storeName of ['accountItems', 'accountListMappings', 'accountItemVersions', 'accountOperations', 'accountCompletions', 'accountCompletionRequests', 'accountDraftLists'] as const) {
            const store = tx.objectStore(storeName)
            for (const key of await store.index('byAccount').getAllKeys(accountId)) await store.delete(key)
          }
        }
        const pending = await tx.objectStore('profilePendingOperations').index('byProfile').getAll(profileId)
        if (pending.length && !(accountId && linked?.discardPending)) throw new Error('Profile has unsynced operations; deletion blocked')
        let registry = {
          ...current.registry,
          profiles: current.registry.profiles.map((profile, index) =>
            profile.cloudAccountId || profile.name ? profile : { ...profile, name: profileName(profile, index) }),
        }
        const last = registry.profiles.length === 1
        const targetChoice = choice?.target
        if (targetChoice && (accountId || !snapshots.length)) throw new Error('No local purchase archive to transfer')
        if (targetChoice === 'new' && !last) throw new Error('Profile deletion target changed')
        if (last) registry = addProfile(registry, { id: crypto.randomUUID(), cloudAccountId: null, createdAt: Date.now(), name: 'Мои покупки' })
        if (targetChoice) {
          const target = targetChoice === 'new' ? registry.profiles.find(profile => profile.id === registry.activeProfileId)
            : registry.profiles.find(profile => profile.id === targetChoice.id && profile.cloudAccountId === targetChoice.accountId)
          if (!target || target.id === profileId || (await tx.objectStore('guestImports').get(target.id))?.removeSource ||
              (target.cloudAccountId && await tx.objectStore('accountDeletions').get(target.cloudAccountId)))
            throw new Error('Profile deletion target changed')
          if (target.cloudAccountId) {
            const operationId = choice?.archiveOperationId ?? crypto.randomUUID()
            await tx.objectStore('guestImports').add({
              key: `archive:${operationId}`, accountId: target.cloudAccountId, operationId, imported: false,
              lists: [], items: [], archives: snapshots.map(row => row.record), archiveOnly: true,
              ...(scMode?{sc:{version:3 as const,stamp:Date.now(),pending:[],receipts:[],history:[]}}:{collisionMode:'separate' as const}),
            })
          } else {
            for (const { record } of snapshots) {
              const id = await archives.get(JSON.stringify([target.id, record.id])) ? crypto.randomUUID() : record.id
              await archives.add({ key: JSON.stringify([target.id, id]), profileId: target.id, record: { ...record, id } })
            }
          }
        }
        registry = removeProfileMetadata(registry, profileId)
        if (cutover.profileId === profileId) {
          await tx.objectStore('profileCutover').put({ ...cutover, profileId: registry.profiles[0].id })
          if ((await tx.objectStore('profileMigrations').get('legacy-guest-v1'))?.profileId === profileId) {
            for (const name of ['lists', 'items', 'archives', 'pendingOperations'] as const) await tx.objectStore(name).clear()
          }
        }
        for (const storeName of ['profileLists', 'profileItems', 'profileArchives', 'profilePendingOperations'] as const) {
          const store = tx.objectStore(storeName)
          const records = await store.index('byProfile').getAll(profileId)
          for (const row of records) await store.delete(row.key)
        }
        await tx.objectStore('localProfileRegistry').put({ key: 'device', registry })
        await done
        if(accountId)listSyncLedger.reset(accountId)
        return registry
      } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        await done.catch(() => {})
        throw error
      }
    },
    async needsAccountCacheRestore(accountId: string): Promise<boolean> {
      return !!await (await database).get('profileMigrations', 'restore-account:' + accountId)
    },
    async confirmAccountCacheRestore(accountId: string): Promise<void> {
      await (await database).delete('profileMigrations', 'restore-account:' + accountId)
    },
    /** All profile writes require an existing profile and completed legacy cutover.
     * This guard prevents accidental cross-profile writes before migration.
     */
    async saveProfileItem(profileId: string, item: Item, pair?: { keep: Item; change: Item }): Promise<void> {
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profileMigrations', 'profileItems', 'guestImports'], 'readwrite')
      if ((await tx.objectStore('guestImports').get(profileId))?.removeSource) {
        tx.abort(); await tx.done.catch(() => {})
        throw new Error('Профиль переносится в аккаунт. Повторите вход для завершения переноса.')
      }
      const done = tx.done
      void done.catch(() => {})
      try {
        const registry = (await tx.objectStore('localProfileRegistry').get('device'))?.registry
        if (!registry?.profiles.some(profile => profile.id === profileId)) throw new Error('Unknown local profile')
        if (!await tx.objectStore('profileMigrations').get('legacy-guest-v1')) throw new Error('Profile migration is incomplete')
        const key = JSON.stringify([profileId, item.id])
        const store = tx.objectStore('profileItems')
        if (pair) checkNamePair((await store.get(JSON.stringify([profileId, pair.keep.id])))?.record,
          (await store.get(key))?.record, pair.keep, pair.change)
        checkItemNames((await store.index('byProfile').getAll(profileId)).map(row => row.record), [item])
        await store.put({ key, profileId, record: item })
        await markListsChanged(tx.objectStore('localProfileRegistry'), { profileId })
        await done
      } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        await done.catch(() => {})
        throw error
      }
    },
    /** Batch import is atomic: a multiline add never saves only part of a list. */
    async saveProfileItems(profileId: string, items: Item[], marksOnly = false): Promise<void> {
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profileMigrations', 'profileItems', 'guestImports'], 'readwrite')
      if ((await tx.objectStore('guestImports').get(profileId))?.removeSource) {
        tx.abort(); await tx.done.catch(() => {})
        throw new Error('Профиль переносится в аккаунт. Повторите вход для завершения переноса.')
      }
      const done = tx.done
      void done.catch(() => {})
      try {
        const registry = (await tx.objectStore('localProfileRegistry').get('device'))?.registry
        if (!registry?.profiles.some(profile => profile.id === profileId)) throw new Error('Unknown local profile')
        if (!await tx.objectStore('profileMigrations').get('legacy-guest-v1')) throw new Error('Profile migration is incomplete')
        const store = tx.objectStore('profileItems')
        if (!marksOnly) checkItemNames((await store.index('byProfile').getAll(profileId)).map(row => row.record), items)
        for (const item of items) {
          const key = JSON.stringify([profileId, item.id])
          const previous = marksOnly ? (await store.get(key))?.record : undefined
          if (marksOnly && (!previous || previous.listId !== item.listId)) throw new ItemSaveError('Список изменился. Повторите действие.')
          await store.put({ key, profileId, record: previous ? { ...previous, purchased: item.purchased } : item })
        }
        await markListsChanged(tx.objectStore('localProfileRegistry'), { profileId })
        await done
      } catch (error) {
        try { tx.abort() } catch { /* already finished */ }
        await done.catch(() => {})
        throw error
      }
    },
    async removeProfileItem(profileId: string, itemId: string, pair?: { keep: Item; change: Item }): Promise<void> {
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profileMigrations', 'profileItems', 'guestImports'], 'readwrite')
      if ((await tx.objectStore('guestImports').get(profileId))?.removeSource) {
        tx.abort(); await tx.done.catch(() => {})
        throw new Error('Профиль переносится в аккаунт. Повторите вход для завершения переноса.')
      }
      const done = tx.done
      void done.catch(() => {})
      try {
        const registry = (await tx.objectStore('localProfileRegistry').get('device'))?.registry
        if (!registry?.profiles.some(profile => profile.id === profileId)) throw new Error('Unknown local profile')
        if (!await tx.objectStore('profileMigrations').get('legacy-guest-v1')) throw new Error('Profile migration is incomplete')
        const store = tx.objectStore('profileItems')
        const key = JSON.stringify([profileId, itemId])
        if (pair) checkNamePair((await store.get(JSON.stringify([profileId, pair.keep.id])))?.record,
          (await store.get(key))?.record, pair.keep, pair.change)
        await store.delete(key)
        await markListsChanged(tx.objectStore('localProfileRegistry'), { profileId })
        await done
      } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        await done.catch(() => {})
        throw error
      }
    },
    /** Refuse cutover if legacy guest data changed after its one-time snapshot.
     * No writes occur on failure; this prevents silently discarding newer edits.
     */
    async verifyLegacyProfileCutover(): Promise<string> {
      const db = await database
      const tx = db.transaction([
        'localProfileRegistry', 'profileMigrations', 'lists', 'items', 'archives',
        'pendingOperations', 'profileLists', 'profileItems', 'profileArchives', 'profilePendingOperations',
      ], 'readonly')
      const registry = (await tx.objectStore('localProfileRegistry').get('device'))?.registry
      const original = registry?.profiles[0]
      const marker = await tx.objectStore('profileMigrations').get('legacy-guest-v1')
      if (!original || original.cloudAccountId !== null || !marker || marker.profileId !== original.id) {
        await tx.done
        throw new Error('Legacy profile cutover is not ready')
      }
      const same = <T extends { id: string }>(legacy: T[], scoped: ProfileOwnedRecord<T>[]) =>
        legacy.length === scoped.length && legacy.every(record => {
          const match = scoped.find(row => row.key === JSON.stringify([original.id, record.id]))
          return match && JSON.stringify(match.record) === JSON.stringify(record)
        })
      const legacyLists = await tx.objectStore('lists').getAll()
      const profileLists = await tx.objectStore('profileLists').index('byProfile').getAll(original.id)
      const legacyItems = await tx.objectStore('items').getAll()
      const profileItems = await tx.objectStore('profileItems').index('byProfile').getAll(original.id)
      const legacyArchives = await tx.objectStore('archives').getAll()
      const profileArchives = await tx.objectStore('profileArchives').index('byProfile').getAll(original.id)
      const legacyQueue = await tx.objectStore('pendingOperations').getAll()
      const profileQueue = await tx.objectStore('profilePendingOperations').index('byProfile').getAll(original.id)
      await tx.done
      if (!same(legacyLists, profileLists) || !same(legacyItems, profileItems) ||
          !same(legacyArchives, profileArchives) ||
          legacyQueue.length !== profileQueue.length ||
          legacyQueue.some(record => {
            const row = profileQueue.find(row => row.key === JSON.stringify([original.id, record.operationId]))
            return !row || JSON.stringify(row.record) !== JSON.stringify(record)
          })) {
        throw new Error('Legacy data changed since profile snapshot; cutover blocked')
      }
      return original.id
    },
    /** Profile-only list operations. No legacy or other profile stores are mutated. */
    async saveProfileList(profileId: string, list: ShoppingListRecord): Promise<void> {
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profileLists', 'guestImports'], 'readwrite')
      if ((await tx.objectStore('guestImports').get(profileId))?.removeSource) {
        tx.abort(); await tx.done.catch(() => {})
        throw new Error('Профиль переносится в аккаунт. Повторите вход для завершения переноса.')
      }
      const registry = (await tx.objectStore('localProfileRegistry').get('device'))?.registry
      if (!registry?.profiles.some(profile => profile.id === profileId)) {
        tx.abort(); await tx.done.catch(() => {})
        throw new Error('Unknown local profile')
      }
      const lists = await tx.objectStore('profileLists').index('byProfile').getAll(profileId)
      assertFreeListName(lists.map(row => row.record), list.id, list.name)
      await tx.objectStore('profileLists').put({
        key: JSON.stringify([profileId, list.id]), profileId, record: list,
      })
      await markListsChanged(tx.objectStore('localProfileRegistry'), { profileId })
      await tx.done
    },
    /** Atomic E4 drag reorder within one verified local profile. */
    async reorderProfileLists(profileId: string, records: ShoppingListRecord[]): Promise<void> {
      if (!profileId.trim()) throw new Error('Profile ID required')
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profileLists', 'guestImports'], 'readwrite')
      if ((await tx.objectStore('guestImports').get(profileId))?.removeSource) {
        tx.abort(); await tx.done.catch(() => {})
        throw new Error('Профиль переносится в аккаунт. Повторите вход для завершения переноса.')
      }
      const done = tx.done
      void done.catch(() => {})
      try {
        const registry = (await tx.objectStore('localProfileRegistry').get('device'))?.registry
        if (!registry?.profiles.some(profile => profile.id === profileId)) throw new Error('Unknown local profile')
        const store = tx.objectStore('profileLists')
        const current = await store.index('byProfile').getAll(profileId)
        if (current.length !== records.length || new Set(records.map(row => row.id)).size !== records.length ||
          records.some(row => !current.some(saved => saved.record.id === row.id))) throw new Error('List set changed during reorder')
        for (const row of records) await store.put({key: JSON.stringify([profileId,row.id]),profileId,record:row})
        await markListsChanged(tx.objectStore('localProfileRegistry'), { profileId })
        await done
      } catch (error) {tx.abort();await done.catch(()=>{});throw error}
    },
    async renameProfileList(profileId: string, listId: string, name: string | null, symbol?: string): Promise<void> {
      const trimmed = name?.trim()
      if (name !== null && (!trimmed || trimmed.length > 120)) throw new Error('Введите название списка от 1 до 120 символов.')
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profileLists', 'guestImports'], 'readwrite')
      if ((await tx.objectStore('guestImports').get(profileId))?.removeSource) {
        tx.abort(); await tx.done.catch(() => {})
        throw new Error('Профиль переносится в аккаунт. Повторите вход для завершения переноса.')
      }
      const key = JSON.stringify([profileId, listId])
      const existing = await tx.objectStore('profileLists').get(key)
      if (!existing) { await tx.done; throw new Error('Список не найден в профиле') }
      if (trimmed !== undefined && listNameKey(existing.record.name) !== listNameKey(trimmed)) {
        const lists = await tx.objectStore('profileLists').index('byProfile').getAll(profileId)
        assertFreeListName(lists.map(row => row.record), listId, trimmed)
      }
      await tx.objectStore('profileLists').put({ ...existing, record: { ...existing.record, name: trimmed ?? existing.record.name, symbol: symbol ?? existing.record.symbol } })
      await markListsChanged(tx.objectStore('localProfileRegistry'), { profileId })
      await tx.done
    },
    async changeProfileListKind(profileId: string, listId: string, kind: ShoppingListRecord['kind']): Promise<void> {
      if (kind !== 'permanent' && kind !== 'oneoff') throw new Error('Недопустимый тип списка')
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profileLists', 'guestImports'], 'readwrite')
      if ((await tx.objectStore('guestImports').get(profileId))?.removeSource) {
        tx.abort(); await tx.done.catch(() => {})
        throw new Error('Профиль переносится в аккаунт. Повторите вход для завершения переноса.')
      }
      const key = JSON.stringify([profileId, listId])
      const existing = await tx.objectStore('profileLists').get(key)
      if (!existing) { await tx.done; throw new Error('Список не найден в профиле') }
      await tx.objectStore('profileLists').put({ ...existing, record: { ...existing.record, kind } })
      await markListsChanged(tx.objectStore('localProfileRegistry'), { profileId })
      await tx.done
    },
    async readProfileListMerge(profileId: string, sourceId: string, targetId: string): Promise<ListMergeSnapshot> {
      const tx = (await database).transaction(['profileLists', 'profileItems'])
      const lists = tx.objectStore('profileLists')
      const [source, target, rows] = await Promise.all([
        lists.get(JSON.stringify([profileId, sourceId])),
        lists.get(JSON.stringify([profileId, targetId])),
        tx.objectStore('profileItems').index('byProfile').getAll(profileId),
      ])
      await tx.done
      if (!source || !target || sourceId === targetId) throw new Error('Один из списков недоступен.')
      return { source: source.record, target: target.record,
        items: rows.map(row => row.record).filter(item => item.listId === sourceId || item.listId === targetId) }
    },
    async mergeProfileLists(profileId: string, expected: ListMergeSnapshot, choices: ReadonlyMap<string, MergeChoice>): Promise<void> {
      const tx = (await database).transaction(['localProfileRegistry', 'profileLists', 'profileItems', 'profilePendingOperations', 'guestImports'], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        const registry = tx.objectStore('localProfileRegistry')
        const profile = (await registry.get('device'))?.registry.profiles.find(row => row.id === profileId)
        if (!profile || profile.cloudAccountId || (await tx.objectStore('guestImports').get(profileId))?.removeSource)
          throw new Error('Локальный профиль недоступен для объединения.')
        const lists = tx.objectStore('profileLists')
        const items = tx.objectStore('profileItems')
        const sourceKey = JSON.stringify([profileId, expected.source.id])
        const targetKey = JSON.stringify([profileId, expected.target.id])
        const [source, target, allRows, pending] = await Promise.all([
          lists.get(sourceKey), lists.get(targetKey), items.index('byProfile').getAll(profileId),
          tx.objectStore('profilePendingOperations').index('byProfile').getAll(profileId),
        ])
        const includesList = (id: string) => id === expected.source.id || id === expected.target.id
        const rows = allRows.filter(row => includesList(row.record.listId))
        if (!source || !target) throw new ListMergeConflict()
        const current = { source: source.record, target: target.record, items: rows.map(row => row.record) }
        if (!sameMergeSnapshot(expected, current)) throw new ListMergeConflict()
        if (pending.some(({ record }) => 'localListId' in record ? includesList(record.localListId)
          : record.kind === 'upsert' ? includesList(record.item.listId) : rows.some(row => row.record.id === record.itemId)))
          throw new Error('В этих списках есть ожидающие операции. Повторите после синхронизации.')
        const result = planListMerge(current, choices)
        const keptIds = new Set(result.map(item => item.id))
        for (const row of rows) if (!keptIds.has(row.record.id)) await items.delete(row.key)
        for (const record of result) await items.put({ profileId, key: JSON.stringify([profileId, record.id]), record })
        await lists.delete(sourceKey)
        await markListsChanged(registry, { profileId })
        await done
      } catch (error) {
        try { tx.abort() } catch { /* already closed */ }
        await done.catch(() => {})
        throw error
      }
    },
    async completeProfileList(profileId: string, listId: string, archiveId: string, completedAt: number, mode: Exclude<CompletionMode, 'delete_list'> = 'all_purchased', confirmedItemIds?: readonly string[]): Promise<void> {
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profileLists', 'profileItems', 'profileArchives', 'guestImports'], 'readwrite')
      if ((await tx.objectStore('guestImports').get(profileId))?.removeSource) {
        tx.abort(); await tx.done.catch(() => {})
        throw new Error('Профиль переносится в аккаунт. Повторите вход для завершения переноса.')
      }
      const done = tx.done
      void done.catch(() => {})
      try {
        const key = JSON.stringify([profileId, listId])
        const list = await tx.objectStore('profileLists').get(key)
        if (!list) throw new Error('Список не найден в профиле')
        const rows = (await tx.objectStore('profileItems').index('byProfile').getAll(profileId))
          .filter(row => row.record.listId === listId)
        if (!rows.length) throw new Error('Cannot archive an empty list')
        const items = rows.map(row => row.record)
        if (mode === 'archive_purchased') checkConfirmedPurchases(items, confirmedItemIds)
        const archivedItems = itemsForCompletion(items, mode)
        const archive: ArchivedListRecord = {
          id: archiveId, sourceListId: listId, name: list.record.name,
          kind: list.record.kind, completedAt, items: archivedItems,
        }
        if (archivedItems.length) await tx.objectStore('profileArchives').add({
          key: JSON.stringify([profileId, archiveId]), profileId, record: archive,
        })
        for (const row of rows) {
          if (mode !== 'archive_purchased' || row.record.purchased) await tx.objectStore('profileItems').delete(row.key)
        }
        if (list.record.kind === 'oneoff') await tx.objectStore('profileLists').put({ ...list, record: { ...list.record, kind: 'permanent' } })
        await markListsChanged(tx.objectStore('localProfileRegistry'), { profileId })
        await done
      } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        await done.catch(() => {})
        throw error
      }
    },
    async enqueueProfilePending(profileId: string, operation: PendingItemOperation): Promise<void> {
      const db = await database
      const tx = db.transaction(['localProfileRegistry', 'profilePendingOperations', 'guestImports'], 'readwrite')
      if ((await tx.objectStore('guestImports').get(profileId))?.removeSource) {
        tx.abort(); await tx.done.catch(() => {})
        throw new Error('Профиль переносится в аккаунт. Повторите вход для завершения переноса.')
      }
      const done = tx.done
      void done.catch(() => {})
      try {
        const registry = (await tx.objectStore('localProfileRegistry').get('device'))?.registry
        if (!registry?.profiles.some(profile => profile.id === profileId)) throw new Error('Unknown local profile')
        const key = JSON.stringify([profileId, operation.operationId])
        const existing = await tx.objectStore('profilePendingOperations').get(key)
        if (existing && JSON.stringify(existing.record) !== JSON.stringify(operation)) {
          throw new Error('Operation ID collision with different payload')
        }
        if (!existing) await tx.objectStore('profilePendingOperations').add({ key, profileId, record: operation })
        await done
      } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        await done.catch(() => {})
        throw error
      }
    },
    async readProfileLists(profileId: string): Promise<ShoppingListRecord[]> {
      if (!profileId.trim()) throw new Error('Profile ID required')
      return (await (await database).getAllFromIndex('profileLists', 'byProfile', profileId)).map(row => row.record)
    },
    async readProfileItems(profileId: string): Promise<Item[]> {
      if (!profileId.trim()) throw new Error('Profile ID required')
      return (await (await database).getAllFromIndex('profileItems', 'byProfile', profileId)).map(row => row.record)
    },
    async readProfileArchives(profileId: string): Promise<ArchivedListRecord[]> {
      if (!profileId.trim()) throw new Error('Profile ID required')
      return (await (await database).getAllFromIndex('profileArchives', 'byProfile', profileId)).map(row => row.record)
    },
    async readProfilePending(profileId: string): Promise<PendingItemOperation[]> {
      if (!profileId.trim()) throw new Error('Profile ID required')
      return (await (await database).getAllFromIndex('profilePendingOperations', 'byProfile', profileId)).map(row => row.record)
    },
    async readLists(): Promise<ShoppingListRecord[]> { return (await database).getAll('lists') },
    async saveList(list: ShoppingListRecord): Promise<void> {
      await legacyMutation(['lists'], async tx => {
        const store = tx.objectStore('lists')
        assertFreeListName(await store.getAll(), list.id, list.name)
        await store.put(list)
      })
    },
    async renameList(listId: string, name: string | null, symbol?: string): Promise<void> {
      const trimmed = name?.trim()
      if (name !== null && (!trimmed || trimmed.length > 120)) throw new Error('Введите название списка от 1 до 120 символов.')
      await legacyMutation(['lists'], async tx => {
        const store = tx.objectStore('lists')
        const list = await store.get(listId)
        if (!list) throw new Error('Список не найден')
        if (trimmed !== undefined && listNameKey(list.name) !== listNameKey(trimmed)) assertFreeListName(await store.getAll(), listId, trimmed)
        await store.put({ ...list, name: trimmed ?? list.name, symbol: symbol ?? list.symbol })
      })
    },
    async changeListKind(listId: string, kind: ShoppingListRecord['kind']): Promise<void> {
      if (kind !== 'permanent' && kind !== 'oneoff') throw new Error('Недопустимый тип списка')
      await legacyMutation(['lists'], async tx => {
        const store = tx.objectStore('lists')
        const list = await store.get(listId)
        if (!list) throw new Error('Список не найден')
        await store.put({ ...list, kind })
      })
    },
    async reorderLists(records: ShoppingListRecord[]): Promise<void> {
      await legacyMutation(['lists'], async tx => {
        for (const record of records) await tx.objectStore('lists').put(record)
      })
    },
    async saveItems(items: Item[], marksOnly = false): Promise<void> {
      await legacyMutation(['items'], async tx => {
        const store = tx.objectStore('items')
        if (!marksOnly) checkItemNames(await store.getAll(), items)
        for (const item of items) {
          const previous = marksOnly ? await store.get(item.id) : undefined
          if (marksOnly && (!previous || previous.listId !== item.listId)) throw new ItemSaveError('Список изменился. Повторите действие.')
          await store.put(previous ? { ...previous, purchased: item.purchased } : item)
        }
      })
    },
    async readArchives(): Promise<ArchivedListRecord[]> { return (await database).getAll('archives') },
    async deleteList(listId: string): Promise<void> {
      await legacyMutation(['lists', 'items'], async tx => {
        const items = await tx.objectStore('items').getAll()
        for (const item of items) if (item.listId === listId) await tx.objectStore('items').delete(item.id)
        await tx.objectStore('lists').delete(listId)
      })
    },
    async completeList(list: ShoppingListRecord, archiveId: string, completedAt: number, mode: Exclude<CompletionMode, 'delete_list'> = 'all_purchased', confirmedItemIds?: readonly string[]): Promise<void> {
      await legacyMutation(['lists', 'items', 'archives'], async tx => {
        const items = (await tx.objectStore('items').getAll()).filter(item => item.listId === list.id)
        if (!items.length) throw new Error('Cannot archive an empty list')
        if (mode === 'archive_purchased') checkConfirmedPurchases(items, confirmedItemIds)
        const archivedItems = itemsForCompletion(items, mode)
        if (archivedItems.length) await tx.objectStore('archives').add({
          id: archiveId, sourceListId: list.id, name: list.name, kind: list.kind, completedAt, items: archivedItems,
        })
        for (const item of items) {
          if (mode !== 'archive_purchased' || item.purchased) await tx.objectStore('items').delete(item.id)
        }
        if (list.kind === 'oneoff') await tx.objectStore('lists').put({ ...list, kind: 'permanent' })
      })
    },
    async read(): Promise<Item[]> { return (await database).getAll('items') },
    async save(item: Item, pair?: { keep: Item; change: Item }): Promise<void> {
      await legacyMutation(['items'], async tx => {
        const store = tx.objectStore('items')
        if (pair) checkNamePair(await store.get(pair.keep.id), await store.get(item.id), pair.keep, pair.change)
        checkItemNames(await store.getAll(), [item])
        await store.put(item)
      })
    },
    async remove(id: string, pair?: { keep: Item; change: Item }): Promise<void> {
      await legacyMutation(['items'], async tx => {
        const store = tx.objectStore('items')
        if (pair) checkNamePair(await store.get(pair.keep.id), await store.get(id), pair.keep, pair.change)
        await store.delete(id)
      })
    },
    // Guest items remain in the original store until explicit migration.
    async cacheAccountArchive(accountId: string, snapshots: CloudArchiveCompletion[], isCurrent?: () => boolean): Promise<CloudArchiveCompletion[] | null> {
      const db = await database
      if (isCurrent && !isCurrent()) return null
      const tx = db.transaction(['localProfileRegistry', 'accountArchiveCache', 'accountDeletions'], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      const checkCurrent = () => { if (isCurrent && !isCurrent()) throw new Error('Аккаунт изменился') }
      try {
      const registry = (await tx.objectStore('localProfileRegistry').get('device'))?.registry
      checkCurrent()
      const deleted = await tx.objectStore('accountDeletions').get(accountId)
      checkCurrent()
      let saved: CloudArchiveCompletion[] | null = null
      if (!deleted && registry?.profiles.some(profile => profile.cloudAccountId === accountId &&
          (!isCurrent || (registry.workspaceMode === 'cloud' && registry.activeProfileId === profile.id)))) {
        const store = tx.objectStore('accountArchiveCache')
        const existing = await store.get(accountId)
        checkCurrent()
        const incoming = new Set(snapshots.map(row => row.id))
        const awaitingRefresh = existing?.awaitingRefresh?.filter(id => !incoming.has(id)) ?? []
        const verified=new Set(existing?.verifiedReceiptIds??[])
        const retained = new Set([...awaitingRefresh,...verified])
        const oldById=new Map(existing?.snapshots.map(row=>[row.id,row])??[])
        saved = [...snapshots.map(row=>verified.has(row.id)&&oldById.has(row.id)?mergeVerifiedArchive(oldById.get(row.id)!,row):row),
          ...(existing?.snapshots.filter(row => retained.has(row.id)&&!incoming.has(row.id)) ?? [])]
        await store.put({ accountId, awaitingRefresh, snapshots: saved,verifiedReceiptIds:[...verified] })
        checkCurrent()
      }
      await done
      return saved
      } catch (error) {
        try { tx.abort() } catch { /* closed */ }
        await done.catch(() => {})
        throw error
      }
    },
    async readAccountArchive(accountId: string): Promise<CloudArchiveCompletion[] | null> {
      return (await (await database).get('accountArchiveCache', accountId))?.snapshots ?? null
    },
    async readAccountItems(accountId: string): Promise<Item[]> {
      accountKey(accountId, 'check')
      const rows = await (await database).getAllFromIndex('accountItems', 'byAccount', accountId)
      return rows.map(row => row.item)
    },
    async saveAccountItem(accountId: string, item: Item): Promise<void> {
      const db = await database
      const tx = db.transaction(['accountDeletions', 'accountItems', 'accountCompletions','accountCompletionRequests','accountListMappings'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      try {
        const intents = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
        if (intents.some(row => row.intent.localListId === item.listId))
          throw new Error('Completion pending; list edits are temporarily locked')
        const store = tx.objectStore('accountItems')
        const old=await store.get(accountKey(accountId,item.id))
        const scopes=new Set([item.listId,old?.item.listId])
        if((await tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId))
          .some(row=>(row.v2||row.reviewOnly)&&scopes.has(row.localListId)))throw new Error('Completion pending; list edits are temporarily locked')
        if((await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId))
          .some(row=>(row.pendingMerge?.v2||row.pendingMerge?.reviewOnly)&&[...scopes].some(id=>id&&mergeTouches(row.pendingMerge,id))))
          throw new Error('Объединение этих списков ожидает синхронизации.')
        checkItemNames((await store.index('byAccount').getAll(accountId)).map(row => row.item), [item])
        await store.put({ key: accountKey(accountId, item.id), accountId, item })
        await tx.done
      } catch (error) { try { tx.abort() } catch { /* closed */ }; await tx.done.catch(() => {}); throw error }
    },
    async removeAccountItem(accountId: string, itemId: string): Promise<void> {
      const db = await database
      const tx = db.transaction(['accountDeletions', 'accountItems', 'accountCompletions','accountCompletionRequests','accountListMappings','accountItemVersions'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      try {
        const key = accountKey(accountId, itemId)
        const existing = await tx.objectStore('accountItems').get(key)
        const intents = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
        // Unknown item ownership is ambiguous while completion is pending: fail closed.
        if (intents.some(row => !existing || row.intent.localListId === existing.item.listId))
          throw new Error('Completion pending; list edits are temporarily locked')
        const known=existing?undefined:await tx.objectStore('accountItemVersions').get(key)
        const mappings=await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)
        const affected=existing?.item.listId??mappings.find(row=>row.remoteListId===known?.remoteListId)?.localListId
        if((await tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId))
          .some(row=>(row.v2||row.reviewOnly)&&(!affected||row.localListId===affected)))throw new Error('Completion pending; list edits are temporarily locked')
        if(mappings.some(row=>(row.pendingMerge?.v2||row.pendingMerge?.reviewOnly)&&(!affected||mergeTouches(row.pendingMerge,affected))))
          throw new Error('Объединение этих списков ожидает синхронизации.')
        await tx.objectStore('accountItems').delete(key)
        await tx.done
      } catch (error) { try { tx.abort() } catch { /* closed */ }; await tx.done.catch(() => {}); throw error }
    },
    // Unassigned operations remain local until an explicit guest-data migration.
    async readPending(): Promise<PendingItemOperation[]> {
      return (await database).getAll('pendingOperations')
    },
    async enqueuePending(operation: PendingItemOperation): Promise<void> {
      await legacyMutation(['pendingOperations'], async tx => {
      const existing = await tx.objectStore('pendingOperations').get(operation.operationId)
      if (existing && JSON.stringify(existing) !== JSON.stringify(operation)) throw new Error('Operation ID collision with different payload')
      if (!existing) await tx.objectStore('pendingOperations').add(operation)
      })
    },
    async acknowledgePending(operationId: string): Promise<void> {
      await legacyMutation(['pendingOperations'], async tx => { await tx.objectStore('pendingOperations').delete(operationId) })
    },
    async readAccountDraftLists(accountId: string): Promise<AccountDraftList[]> {
      const rows = await (await database).getAllFromIndex('accountDraftLists', 'byAccount', accountId)
      return rows.map(({ key: _key, ...row }) => row).sort((a, b) => a.createdAt - b.createdAt)
    },
    async saveAccountDraftList(accountId: string, list: ShoppingListRecord): Promise<void> {
      const tx = (await database).transaction(['accountDeletions', 'accountDraftLists', 'accountListMappings', 'localProfileRegistry'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      const done = tx.done
      void done.catch(() => {})
      try {
        const registry = tx.objectStore('localProfileRegistry')
        if (!(await registry.get('device'))?.registry.profiles.some(row => row.cloudAccountId === accountId))
          throw new Error('Локальная копия аккаунта недоступна.')
        const store = tx.objectStore('accountDraftLists')
        const key = accountKey(accountId, list.id)
        const existing = await store.get(key)
        if (existing && (!existing.nameConflict || existing.equivalenceProtocol)) throw new Error('Этот список уже ожидает синхронизации.')
        const name = list.name.trim()
        if (!name || name.length > 120) throw new Error('Введите название списка от 1 до 120 символов.')
        const [drafts, bindings] = await Promise.all([
          store.index('byAccount').getAll(accountId),
          tx.objectStore('accountListMappings').index('byAccount').getAll(accountId),
        ])
        assertFreeListName([...drafts, ...bindings.flatMap(row => row.metadata ? [{ id: row.localListId, name: row.metadata.name }] : [])], list.id, name)
        const operationId=crypto.randomUUID(),updatedAt=Date.now()
        if(scMode&&(!isListSymbol(list.symbol)||list.kind!=='permanent'))throw new Error('Invalid SC draft')
        await store.put({ ...list, name, key, accountId, updatedAt, operationId, nameConflict: undefined, neverDispatched: true,
          ...(scMode?{sc:scStored('list.create',operationId,list.id,{name,symbol:list.symbol},updatedAt,updatedAt)}:
            cloudListSymbolsEnabled()?{symbolProtocol:true as const}:{}) })
        await markListsChanged(registry, { accountId })
        await done
      } catch (error) {
        try { tx.abort() } catch { /* already closed */ }
        await done.catch(() => {})
        throw error
      }
    },
    /** Freeze the creation payload before any network call. Old drafts remain
     * replayable, but never become editable merely because delivery is unknown. */
    async claimAccountDraft(draft: AccountDraftList, useEquivalence = false): Promise<AccountDraftList | undefined> {
      const tx = (await database).transaction(['accountDeletions', 'accountDraftLists'], 'readwrite')
      const store = tx.objectStore('accountDraftLists')
      const key = accountKey(draft.accountId, draft.id)
      const current = await store.get(key)
      if (await tx.objectStore('accountDeletions').get(draft.accountId) ||
          !current || current.operationId !== draft.operationId || (current.nameConflict && !current.creationDecision && !current.creationReceipt)) {
        await tx.done
        return undefined
      }
      if(current.sc||scMode){await tx.done;throw new ScUpdateRequired()}
      const claimed = { ...current, neverDispatched: false,
        ...(current.neverDispatched === true && cloudListSymbolsEnabled() ? { symbolProtocol: true as const } : {}),
        ...(current.neverDispatched === true && useEquivalence && isListSymbol(current.symbol) ? {equivalenceProtocol:true as const,symbolProtocol:true as const} : {}) }
      await store.put(claimed)
      await tx.done
      const { key: _key, ...record } = claimed
      return record
    },
    /** Edit only a creation which provably has not been dispatched. The same
     * transaction excludes concurrent claims, deletion and completion. */
    async editUnsentAccountDraft(accountId: string, id: string, expectedOperation: string,
      changes: Partial<Pick<ShoppingListRecord, 'name' | 'kind' | 'symbol'>>): Promise<void> {
      const tx = (await database).transaction(['accountDeletions', 'accountDraftLists', 'accountListMappings',
        'localProfileRegistry', 'accountCompletionRequests', 'accountCompletions'], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        const registry = tx.objectStore('localProfileRegistry')
        if (await tx.objectStore('accountDeletions').get(accountId) ||
            !(await registry.get('device'))?.registry.profiles.some(row => row.cloudAccountId === accountId))
          throw new Error('Локальная копия аккаунта недоступна.')
        const key = accountKey(accountId, id)
        const store = tx.objectStore('accountDraftLists')
        const current = await store.get(key)
        if (!current || current.operationId !== expectedOperation ||
            current.neverDispatched !== true || current.nameConflict)
          throw new Error('Создание списка уже могло быть отправлено. Дождитесь синхронизации.')
        const [drafts, bindings, requests, intents] = await Promise.all([
          store.index('byAccount').getAll(accountId),
          tx.objectStore('accountListMappings').index('byAccount').getAll(accountId),
          tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId),
          tx.objectStore('accountCompletions').index('byAccount').getAll(accountId),
        ])
        if (bindings.some(row => row.localListId === id || mergeTouches(row.pendingMerge, id)) ||
            requests.some(row => row.localListId === id) || intents.some(row => row.intent.localListId === id))
          throw new Error('Сначала дождитесь завершения операции со списком.')
        const name = (changes.name ?? current.name).trim()
        const kind = changes.kind ?? current.kind
        const symbol = changes.symbol ?? current.symbol
        if (!name || name.length > 120 || (kind !== 'permanent' && kind !== 'oneoff') || !symbol.trim() || (cloudListSymbolsEnabled() && !isListSymbol(symbol)))
          throw new Error('Недопустимые параметры списка.')
        assertFreeListName([...drafts, ...bindings.flatMap(row => row.metadata ? [{ id: row.localListId, name: row.metadata.name }] : []),
          ...[...projectListMetadata(bindings)].map(([id, row]) => ({ id, name: row.name }))], id, name)
        const operationId=crypto.randomUUID(),updatedAt=Date.now()
        if(scMode&&(!current.sc||current.sc.importId||current.sc.claimed||current.sc.rejected||kind!=='permanent'||!isListSymbol(symbol)))throw new ScUpdateRequired()
        await store.put({ ...current, name, kind, symbol, updatedAt, operationId,
          ...(scMode?{sc:scStored('list.create',operationId,id,{name,symbol},updatedAt,updatedAt)}:{}) })
        await markListsChanged(registry, { accountId })
        await done
      } catch (error) {
        try { tx.abort() } catch { /* already closed */ }
        await done.catch(() => {})
        throw error
      }
    },
    async markAccountDraftNameConflict(draft: AccountDraftList): Promise<boolean> {
      const tx = (await database).transaction('accountDraftLists', 'readwrite')
      const key = accountKey(draft.accountId, draft.id)
      const current = await tx.store.get(key)
      const matched = current?.operationId === draft.operationId
      if (matched && !current.equivalenceProtocol) await tx.store.put({ ...current, nameConflict: true })
      await tx.done
      return matched
    },
    /** Persist the exact root conflict or final receipt before touching any
     * account items, mappings or prior completion intentions. */
    async recordAccountDraftCreationReceipt(draft: AccountDraftList, receipt: ListCreationReceipt,isActive:()=>boolean=()=>true): Promise<boolean> {
      const tx=(await database).transaction(['accountDeletions','accountDraftLists'],'readwrite')
      const done=tx.done
      void done.catch(()=>{})
      try {
        const store=tx.objectStore('accountDraftLists')
        const key=accountKey(draft.accountId,draft.id)
        const current=await store.get(key)
        if(!isActive()||await tx.objectStore('accountDeletions').get(draft.accountId) || !current ||
          !current.equivalenceProtocol || current.neverDispatched!==false || current.operationId!==draft.operationId) {
          await done;return false
        }
        // Revalidate the normalized receipt against the frozen local payload,
        // including the exact persisted decision, never against a UI name.
        const m=receipt.metadata
        const parsed=parseListCreationReceipt({operation_id:receipt.operationId,conflict_operation_id:receipt.conflictOperationId,
          owner_id:m.ownerId,outcome:receipt.outcome,incoming:receipt.incoming,candidate:receipt.candidate,
          list_id:m.id,name:m.name,kind:m.kind,symbol:m.symbol,revision:m.revision,position:m.position,
          sort_mode:m.sortMode,sort_revision:m.sortRevision},current,current.creationDecision)
        if(current.creationReceipt) {
          if(stableIntentJson(current.creationReceipt)!==stableIntentJson(parsed))throw new Error('Creation receipt changed')
          await done;return true
        }
        if(parsed.outcome==='conflict') {
          if(current.creationDecision)throw new Error('Unexpected root conflict after decision')
          // An in-flight duplicate root reply must not replace a later review.
          if(!current.creationConflict)await store.put({...current,nameConflict:true,creationConflict:{candidate:parsed.candidate}})
        } else await store.put({...current,creationReceipt:parsed})
        if(!isActive())throw new Error('Аккаунт изменился.')
        await done
        return true
      }catch(error){try{tx.abort()}catch{}await done.catch(()=>{});throw error}
    },
    async recordAccountDraftCreationRejection(draft:AccountDraftList,rejection:ListCreationRejection,isActive:()=>boolean):Promise<boolean>{
      const tx=(await database).transaction(['accountDeletions','accountDraftLists'],'readwrite')
      try{
        const store=tx.objectStore('accountDraftLists'),key=accountKey(draft.accountId,draft.id)
        const current=await store.get(key)
        if(!isActive()||await tx.objectStore('accountDeletions').get(draft.accountId)||!current||!current.equivalenceProtocol||
          current.operationId!==draft.operationId||!current.creationDecision||current.creationReceipt||
          stableIntentJson(current.creationDecision)!==stableIntentJson(draft.creationDecision)){await tx.done;return false}
        const parsed=parseListCreationRejection({operation_id:rejection.operationId,conflict_operation_id:rejection.conflictOperationId,
          owner_id:rejection.ownerId,outcome:'rejected',incoming:rejection.incoming,candidate:rejection.candidate,reason:rejection.reason},
          current,current.creationDecision)
        const {creationDecision:_decision,...rest}=current
        await store.put({...rest,nameConflict:true,creationConflict:{candidate:parsed.candidate,notice:parsed.reason}})
        if(!isActive())throw new Error('Аккаунт изменился.')
        await tx.done;listSyncLedger.changed();return true
      }catch(error){try{tx.abort()}catch{}await tx.done.catch(()=>{});throw error}
    },
    async refreshAccountDraftCreationConflict(draft:AccountDraftList,candidate:ListCreationCandidate|null,isActive:()=>boolean):Promise<boolean>{
      const tx=(await database).transaction(['accountDeletions','accountDraftLists'],'readwrite')
      try{
        const store=tx.objectStore('accountDraftLists'),current=await store.get(accountKey(draft.accountId,draft.id))
        if(!isActive()||await tx.objectStore('accountDeletions').get(draft.accountId)||!current||!current.equivalenceProtocol||
          current.operationId!==draft.operationId||!current.creationConflict||current.creationDecision||current.creationReceipt||
          stableIntentJson(current.creationConflict)!==stableIntentJson(draft.creationConflict)){await tx.done;return false}
        await store.put({...current,creationConflict:{candidate}})
        if(!isActive())throw new Error('Аккаунт изменился.')
        await tx.done;listSyncLedger.changed();return true
      }catch(error){try{tx.abort()}catch{}await tx.done.catch(()=>{});throw error}
    },
    async queueAccountDraftCreationDecision(accountId:string,id:string,rootOperationId:string,
      expected:ListCreationCandidate|null,choice:ListCreationDecision['choice'],newName?:string):Promise<ListCreationDecision>{
      const tx=(await database).transaction(['accountDeletions','accountDraftLists','accountCompletionRequests','accountCompletions'],'readwrite')
      const done=tx.done
      void done.catch(()=>{})
      try{
        const store=tx.objectStore('accountDraftLists')
        const current=await store.get(accountKey(accountId,id))
        if(await tx.objectStore('accountDeletions').get(accountId)||!current||!current.equivalenceProtocol||
          current.operationId!==rootOperationId||!current.creationConflict||current.creationDecision||current.creationReceipt||
          stableIntentJson(current.creationConflict.candidate)!==stableIntentJson(expected))
          throw new Error('Конфликт списков изменился. Повторите сверку.')
        // A completion of the draft was never an authorization to complete
        // or delete the existing destination list.
        if(choice!=='separate'&&choice!=='create'&&(
          (await tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId)).some(row=>row.localListId===id)||
          (await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)).some(row=>row.intent.localListId===id)))
          throw new Error('Сначала разрешите незавершённое намерение по черновику.')
        const decision:ListCreationDecision={operationId:crypto.randomUUID(),conflictOperationId:rootOperationId,expected,choice,
          ...(newName===undefined?{}:{newName:newName.trim()})}
        assertListCreationDecision(current,decision)
        await store.put({...current,creationDecision:decision})
        await done
        return decision
      }catch(error){try{tx.abort()}catch{}await done.catch(()=>{});throw error}
    },
    async promoteAccountDraft(draft: AccountDraftList, remote: { id: string; ownerId: string; name: string; kind: ShoppingListRecord['kind']; position: number; symbol?: string; revision?:number; sortMode?:ItemSort; sortRevision?:number; updatedAt?:number },
      receipt?:ListCreationReceipt,isActive:()=>boolean=()=>true,origin?:ListOrigin): Promise<string | undefined> {
      const adopting=receipt?.outcome==='equivalent'||receipt?.outcome==='adopted'
      if (remote.ownerId!==draft.accountId || (receipt
        ? !draft.equivalenceProtocol||receipt.outcome==='conflict'||receipt.metadata.ownerId!==draft.accountId||
          remote.id!==receipt.metadata.id||remote.revision===undefined||remote.revision<receipt.metadata.revision||
          !isListSymbol(remote.symbol)
        : draft.equivalenceProtocol||remote.name!==draft.name||remote.kind!==draft.kind||
          (draft.symbolProtocol&&remote.symbol!==draft.symbol)))
        throw new Error('Подтверждение создания не совпадает с локальным списком.')
      const tx = (await database).transaction(['accountDeletions', 'accountDraftLists', 'accountListMappings', 'accountItems',
        'accountOperations', 'accountCompletionRequests', 'accountCompletions','accountItemVersions','accountSyncEvents'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(draft.accountId)) throw new Error('Account data was deleted')
      const done = tx.done
      void done.catch(() => {})
      try {
        const { accountId } = draft
        const drafts = tx.objectStore('accountDraftLists')
        const key = accountKey(accountId, draft.id)
        const current = await drafts.get(key)
        const mappings = tx.objectStore('accountListMappings')
        const allMappings=await mappings.index('byAccount').getAll(accountId)
        const remoteMapping = allMappings.find(row => row.remoteListId === remote.id)
        if (!current || current.operationId !== draft.operationId) {
          await done
          return remoteMapping?.localListId
        }
        if(!isActive())throw new Error('Аккаунт изменился.')
        if(current.equivalenceProtocol && (!receipt || !current.creationReceipt ||
          stableIntentJson(receipt)!==stableIntentJson(current.creationReceipt)))
          throw new Error('Требуется сохранённая квитанция создания списка.')
        const localListId = remoteMapping?.localListId ?? (adopting?remote.id:draft.id)
        const { name, kind, position } = remote
        const requests = tx.objectStore('accountCompletionRequests')
        const request = await requests.get(key)
        const provenCreation = origin && !remoteMapping && request?.reviewOnly && request.draftSourceId===draft.id &&
          receipt?.outcome==='created' && receipt.metadata.revision===0 && remote.revision===0 &&
          origin.ownerId===accountId && origin.listId===remote.id && origin.snapshot.revision===0 &&
          origin.snapshot.items.length===0 && origin.snapshot.name===request.name && origin.snapshot.name===name &&
          origin.snapshot.kind===request.localKind && origin.snapshot.kind===kind && origin.snapshot.symbol===remote.symbol
          ? {creation:receipt,marker:origin.marker,children:[] as {itemId:string;operationId:string}[]}
          : undefined
        const items = tx.objectStore('accountItems')
        const operations = tx.objectStore('accountOperations')
        const rows = (await items.index('byAccount').getAll(accountId)).filter(row => row.item.listId === draft.id)
        if(receipt){
          const requests=await tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId)
          const intents=await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
          const pending=await operations.index('byAccount').getAll(accountId)
          if(allMappings.some(row=>row.localListId===draft.id&&row!==remoteMapping)||
            remoteMapping&&!remoteMapping.metadata&&remoteMapping.cloudRevision!==undefined||
            allMappings.some(row=>mergeTouches(row.pendingMerge,draft.id)||mergeTouches(row.pendingMerge,localListId))||
            requests.some(row=>row.remoteListId===remote.id||adopting&&row.localListId===draft.id)||
            intents.some(row=>row.intent.localListId===draft.id||row.intent.remoteListId===remote.id)||
            pending.some(({operation:op})=>op.kind==='upsert'?op.item.listId===draft.id:
              op.kind==='delete'?rows.some(row=>row.item.id===op.itemId):op.localListId===draft.id)||
            adopting&&localListId===draft.id)
            throw new Error('Требуется сверка незавершённых операций перед принятием списка.')
          for(const row of rows)if(await tx.objectStore('accountItemVersions').get(accountKey(accountId,row.item.id)))
            throw new Error('Нельзя перенести уже привязанную покупку.')
        }
        const incomingMetadata:ListMetadata={name,kind,position,
          ...(remote.symbol===undefined?{}:{symbol:remote.symbol}),
          ...(remote.updatedAt===undefined?{}:{updatedAt:remote.updatedAt}),
          ...mergeListSort(remoteMapping?.metadata,remote)}
        const metadata=receipt&&(!remoteMapping?.metadata||(remoteMapping.cloudRevision??-1)<=(remote.revision??-1))
          ? incomingMetadata:remoteMapping?.metadata??incomingMetadata
        await mappings.put({ ...remoteMapping,key: accountKey(accountId, localListId), accountId, localListId, remoteListId: remote.id,
          metadata,
          ...(provenCreation?{origin,originSteps:[]}:{}),
          ...(receipt?{cloudRevision:Math.max(remoteMapping?.cloudRevision??0,remote.revision??0)}:{}),
          ...(remoteMapping?.pendingSort?.length || current.sortChoice ? { pendingSort: [...(remoteMapping?.pendingSort ?? []), ...(current.sortChoice ? [current.sortChoice] : [])] } : {}),
          symbol: metadata.symbol ?? remoteMapping?.symbol ?? remote.symbol ?? (cloudListSymbolsEnabled() ? initialListSymbol(name) : draft.symbol) })
        for (const row of rows) {
          const item = { ...row.item, listId: localListId }
          await items.put({ ...row, item })
          const operation: CloudPendingOperation = { kind: 'cloud-add', operationId: crypto.randomUUID(),
            localListId, remoteListId: remote.id, itemId: item.id, item, preserveCreatedAt: true,
            ...(adopting?{recoverEquivalent:true as const,afterListAdoption:true as const}:{}) }
          await operations.add({ key: accountKey(accountId, operation.operationId), accountId, operation, queuedAt: Date.now(), neverDispatched: true })
          provenCreation?.children.push({itemId:item.id,operationId:operation.operationId})
        }
        if (request) {
          if(request.v2)throw new Error('Исход операции со списком уже привязан к облачному идентификатору.')
          await requests.delete(key)
          await requests.add({ ...request, key: accountKey(accountId, remote.id), localListId, remoteListId: remote.id, name,
            ...(provenCreation?{draftProof:provenCreation}:{}) })
        }
        await drafts.delete(key)
        const semantic = tx.objectStore('accountSyncEvents')
        const state = await semantic.get(accountId)
        if (state && draft.id !== remote.id) {
          // Draft identity is local until the creation receipt binds it.
          const translate = (id: string) => id === draft.id ? remote.id : id
          await semantic.put({ ...state, activity: [...new Set(state.activity.map(translate))],
            context: state.context?.listId === draft.id ? { ...state.context, listId: remote.id } : state.context })
        }
        if(!isActive())throw new Error('Аккаунт изменился.')
        await done
        return localListId
      } catch (error) {
        try { tx.abort() } catch { /* already closed */ }
        await done.catch(() => {})
        throw error
      }
    },
    async writeDraftItem(accountId: string, item: Item, remove = false): Promise<boolean> {
      const tx = (await database).transaction(['accountDeletions', 'accountDraftLists', 'accountItems', 'accountCompletionRequests'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      const key = accountKey(accountId, item.listId)
      const draft = await tx.objectStore('accountDraftLists').get(key)
      if (!draft) { await tx.done; return false }
      try {
        if (await tx.objectStore('accountCompletionRequests').get(key))
          throw new Error('Завершение ожидает синхронизации. Отмените его, чтобы изменить список.')
        const items = tx.objectStore('accountItems')
        const rowKey = accountKey(accountId, item.id)
        if (remove) await items.delete(rowKey)
        else {
          checkItemNames((await items.index('byAccount').getAll(accountId)).map(row => row.item), [item])
          await items.put({ key: rowKey, accountId, item })
        }
        await tx.objectStore('accountDraftLists').put({ ...draft, updatedAt: Date.now() })
        await tx.done
        return true
      } catch (error) {
        try { tx.abort() } catch { /* already closed */ }
        await tx.done.catch(() => {})
        throw error
      }
    },
    async readAccountCompletionRequests(accountId: string): Promise<CloudCompletionRequest[]> {
      const rows = await (await database).getAllFromIndex('accountCompletionRequests', 'byAccount', accountId)
      return rows.map(({ key: _key, items: _items, ...request }) => request)
        .sort((left, right) => left.createdAt - right.createdAt)
    },
    async readLocalCompletionView(accountId: string) {
      const tx = (await database).transaction(['accountCompletionRequests', 'accountArchiveCache', 'accountCompletions', 'guestImports'])
      const [storedRequests, archive, intents, imports] = await Promise.all([
        tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId),
        tx.objectStore('accountArchiveCache').get(accountId),
        tx.objectStore('accountCompletions').index('byAccount').getAll(accountId),
        tx.objectStore('guestImports').getAll(),
      ])
      await tx.done
      const requests = scMode ? storedRequests.filter(request => request.sc) : storedRequests
      const confirmed = archive?.snapshots ?? []
      const operations = requests.filter(request => request.fromLocalCopy).map(request => ({
        localListId: request.localListId, mode: request.mode,
        hiddenItemIds: (JSON.parse(request.items) as CompletionItems)
          .filter(([, , purchased]) => request.mode !== 'archive_purchased' || purchased).map(([id]) => id),
      }))
      const confirmedOperations = new Set(confirmed.map(row => row.operationId))
      const pending = requests.filter(request => request.fromLocalCopy && !request.reviewOnly &&
        (request.v2 ? request.v2.receipt?.state!=='done' : !confirmedOperations.has(request.operationId)))
        .flatMap(request => {
          const snapshot = completionArchive(request, request.operationId)
          return snapshot ? [{ ...snapshot, pending: true }] : []
        })
      const transfers = imports.filter(batch => batch.archiveOnly && !batch.imported && batch.accountId === accountId)
        .flatMap(batch => batch.archives.flatMap((row,index):CloudArchiveCompletion[]=>{
          const history=batch.sc?.history[index]
          if(history&&confirmedOperations.has(history.operationId))return []
          return [{
          id: `${batch.operationId}:${index}`, operationId:history?.operationId,pending:true,sourceListId:history?.sourceListId??row.sourceListId,
          sourceListName: row.name, completedAt: new Date(row.completedAt).toISOString(),
          items: row.items.map((item, ordinal) => ({ name: item.name, quantity: item.quantity ?? null, unit: item.unit ?? null, ordinal })),
        }]}))
      const snapshots = [...pending, ...transfers, ...confirmed]
        .sort((left, right) => Date.parse(right.completedAt) - Date.parse(left.completedAt))
      const unsent = requests.filter(request => request.fromLocalCopy && (!scMode || (!request.sc?.claimed && !request.sc?.rejected)) && !isCandidateListIntent(request) &&
        !intents.some(row => row.intent.operationId === request.operationId))
      return { operations, unsent, snapshots: archive || pending.length || transfers.length ? snapshots : null }
    },
    /** A composition uses the same durable command format and sender. The
     * request store is only its local projection, not a second protocol. */
    async queueScComposition(request:CloudCompletionRequest,local=false,confirmed?:readonly Item[],isCurrent=()=>true):Promise<void>{
      if(!scMode||request.sc||request.v2||request.reviewOnly)throw new ScUpdateRequired()
      const {accountId,localListId,remoteListId,operationId,mode,createdAt}=request
      const tx=(await database).transaction(['accountDeletions','accountCompletionRequests','accountCompletions','accountDraftLists',
        'accountListMappings','accountItems','accountOperations','localProfileRegistry'],'readwrite')
      const done=tx.done;void done.catch(()=>{})
      try{
        if(!isCurrent())throw new Error('Список изменился. Подтвердите действие заново.')
        if(await tx.objectStore('accountDeletions').get(accountId))throw new Error('Account data was deleted')
        const requests=tx.objectStore('accountCompletionRequests'),draftStore=tx.objectStore('accountDraftLists'),
          queue=tx.objectStore('accountOperations'),items=tx.objectStore('accountItems')
        const [ds,ms,ops,rs,legacy]=await Promise.all([draftStore.index('byAccount').getAll(accountId),
          tx.objectStore('accountListMappings').index('byAccount').getAll(accountId),queue.index('byAccount').getAll(accountId),
          requests.index('byAccount').getAll(accountId),tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)])
        if(scWork(ds,ms,ops,rs,legacy).some(w=>w.state.rejected))throw new ScUpdateRequired()
        if(rs.some(r=>r.localListId===localListId))throw new Error('Завершение списка ожидает синхронизации.')
        const map=ms.find(m=>m.localListId===localListId),draft=ds.find(d=>d.id===localListId)
        const meta=map?projectListMetadata(ms).get(localListId):draft
        if(!meta||map?.scTerminal||(map?map.remoteListId!==remoteListId:!draft||remoteListId!==localListId)||
          meta.name!==request.name||request.localKind!==undefined&&meta.kind!==request.localKind)throw new Error('Список изменился. Подтвердите действие заново.')
        const rows=(await items.index('byAccount').getAll(accountId)).filter(r=>r.item.listId===localListId)
        const current=rows.map(r=>r.item)
        if(confirmed&&completionItemSnapshot(current)!==completionItemSnapshot([...confirmed]))throw new Error('Список изменился. Подтвердите действие заново.')
        if(mode!=='delete_list'&&!current.length)throw new Error('Список пуст.')
        if(mode==='delete_list'&&current.some(i=>i.purchased)!==request.confirmedMarked)throw new Error('Список изменился. Подтвердите удаление заново.')
        if(mode==='archive_purchased')checkConfirmedPurchases(current,request.confirmedItemIds)
        if(mode==='delete_list'&&draft&&!map){
          // An unsent draft is not a cloud identity; never delete an adopted
          // same-name cloud list merely to discard a local draft.
          const children=ops.filter(r=>r.sc?.wire.list_id===localListId)
          if(draft.sc?.importId||draft.sc?.claimed||children.some(r=>r.sc?.claimed||r.sc?.importId))throw new Error('Дождитесь подтверждения создания списка.')
          for(const row of children)await queue.delete(row.key)
          for(const row of rows)await items.delete(row.key)
          await draftStore.delete(draft.key)
        }else{
          const members=current.filter(i=>mode!=='archive_purchased'||i.purchased)
          const ids=members.map(i=>i.id).sort()
          const selected=members.filter(i=>mode==='all_purchased'||(mode==='marked_only'||mode==='archive_purchased')&&i.purchased).map(i=>i.id).sort()
          const sc=scStored(mode==='delete_list'?'list.delete':'list.complete',operationId,remoteListId,
            mode==='delete_list'?{}:{mode,item_ids:ids,archive_ids:selected},createdAt,createdAt)
          if(new TextEncoder().encode(JSON.stringify(sc.wire)).length+2>131000)throw new Error('Слишком большой состав списка для одной операции.')
          await requests.add({...request,sc,key:accountKey(accountId,operationId),items:completionItemSnapshot(current),
            ...(local?{fromLocalCopy:true as const,localKind:meta.kind}:{})})
        }
        await markListsChanged(tx.objectStore('localProfileRegistry'),{accountId})
        if(!isCurrent())throw new Error('Список изменился. Подтвердите действие заново.')
        await done
        listSyncLedger.changed()
      }catch(error){try{tx.abort()}catch{}await done.catch(()=>{});throw error}
    },
    async queueAccountCompletion(request: CloudCompletionRequest, local = false, saved?:SavedListIntent|'review',confirmed?:readonly Item[]): Promise<void> {
      if(scMode){if(saved)throw new ScUpdateRequired();return this.queueScComposition(request,local,confirmed)}
      const { accountId, localListId, remoteListId } = request
      if(request.v2||request.reviewOnly||request.draftSourceId)throw new Error('Already prepared list intent')
      const reviewOnly=saved==='review'
      const v2=saved&&saved!=='review'?await initialListIntentQueue(saved,accountId,request.operationId,remoteListId,request.mode):undefined
      const tx = (await database).transaction(['accountDeletions', 'accountCompletionRequests', 'accountCompletions', 'accountListMappings', 'accountItems', 'accountDraftLists','accountItemVersions','accountOperations'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      try {
        const mapping = await tx.objectStore('accountListMappings').get(accountKey(accountId, localListId))
        if ((await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId))
          .some(row => mergeTouches(row.pendingMerge, localListId)))
          throw new Error('Объединение этих списков ожидает синхронизации.')
        const draft = local && !mapping && localListId === remoteListId &&
          await tx.objectStore('accountDraftLists').get(accountKey(accountId, localListId))
        if (!draft && mapping?.remoteListId !== remoteListId) throw new Error('Unverified list mapping')
        const requests = tx.objectStore('accountCompletionRequests')
        const intents = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
        if (intents.some(row => row.intent.remoteListId === remoteListId)) throw new Error('Completion already pending')
        const items = (await tx.objectStore('accountItems').index('byAccount').getAll(accountId))
          .map(row => row.item).filter(item => item.listId === localListId)
        if (local && !items.length && request.mode !== 'delete_list') throw new Error('Список недоступен для завершения.')
        if (local && request.mode === 'delete_list' && items.some(item => item.purchased) !== request.confirmedMarked)
          throw new Error('Список изменился. Проверьте его и подтвердите удаление заново.')
        if (request.mode === 'archive_purchased') checkConfirmedPurchases(items, request.confirmedItemIds)
        const projected = local && mapping ? projectListMetadata(
          await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)).get(localListId) : undefined
        const confirmedList=projected||(draft||mapping?.metadata)
        if(confirmed&&(!confirmedList||confirmedList.name!==request.name||
          request.localKind!==undefined&&confirmedList.kind!==request.localKind||
          completionItemSnapshot(items)!==completionItemSnapshot([...confirmed])))
          throw new Error('Список изменился. Проверьте его и подтвердите действие заново.')
        const pending=saved?await tx.objectStore('accountOperations').index('byAccount').getAll(accountId):[]
        if(pending.some(({operation})=>operation.kind==='cloud-add'&&operation.recoverEquivalent&&operation.localListId===localListId))
          throw new Error('Дождитесь подтверждения восстановления покупки.')
        if(reviewOnly){
          // This local intention has no dispatchable server command yet.
          if(!draft&&(!mapping?.metadata||!projectListMetadata(await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)).has(localListId)))
            throw new Error('Требуется доступная локальная копия списка.')
          if(request.mode!=='delete_list'&&!items.length)throw new Error('Список недоступен для завершения.')
        }
        if(v2){
        const versions=await tx.objectStore('accountItemVersions').index('byAccount').getAll(accountId)
          if(!mapping)throw new Error('Требуется сверка исходного снимка.')
          const projection=pendingOriginProjection(mapping,pending,versions)
          if(mapping.pendingMetadata?.length||mapping.origin?.marker!==v2.saved.identity.marker||
            !exactDependencyScopes(v2.saved,[remoteListId])||!matchesOriginProjection(v2.saved,'source',mapping,projection.steps)||
            !intentSnapshotMatches(v2.saved,'source',projected??mapping.metadata,items,projection.versions,remoteListId))
            throw new Error('Список изменился. Требуется явная сверка исходного снимка.')
        }
        const reviewMeta=reviewOnly?(draft||projectListMetadata(await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)).get(localListId)):undefined
        if(reviewOnly&&reviewMeta?.name!==request.name)throw new Error('Список изменился. Подтвердите действие заново.')
        await requests.add({ ...request, ...(v2?{v2}:{}), ...(local ? { fromLocalCopy: true, localKind: projected?.kind ?? (draft || undefined)?.kind } : {}),
          ...(reviewOnly?{reviewOnly:true as const,localKind:reviewMeta!.kind,...(draft?{draftSourceId:draft.id}:{})}:{}),key: accountKey(accountId, remoteListId), items: completionItemSnapshot(items) })
        await tx.done
      } catch (error) { try { tx.abort() } catch { /* already closed */ }; await tx.done.catch(() => {}); throw error }
    },
    /** Bind only the new cloud list and the confirmed additions generated by
     * its original promotion. Crypto runs outside the transaction. */
    async preparePromotedAccountCompletion(key:ListIntentQueueKey,isActive:()=>boolean):Promise<ListIntentQueueState|undefined>{
      if(key.kind!=='completion'||!isActive())return
      const db=await database
      const requestKey=accountKey(key.accountId,key.remoteListId)
      const mappingKey=accountKey(key.accountId,key.localListId)
      const [request,mapping]=await Promise.all([
        db.get('accountCompletionRequests',requestKey),db.get('accountListMappings',mappingKey)])
      const proof=request?.draftProof,origin=mapping?.origin,steps=mapping?.originSteps??[]
      if(!request||request.v2||!request.reviewOnly||request.operationId!==key.operationId||
        request.localListId!==key.localListId||!proof||!origin||origin.marker!==proof.marker||
        proof.creation.outcome!=='created'||proof.creation.metadata.ownerId!==key.accountId||
        proof.creation.metadata.id!==key.remoteListId||steps.length!==proof.children.length||
        steps.some(step=>step.action!=='add'||!proof.children.some(child=>child.itemId===step.itemId&&child.operationId===step.operationId)))
        return
      const saved=await makeSavedListIntent(origin,key.operationId,request.mode,undefined,{source:steps})
      const v2=await initialListIntentQueue(saved,key.accountId,key.operationId,key.remoteListId,request.mode)
      const tx=db.transaction(['accountDeletions','accountCompletionRequests','accountListMappings','accountItems',
        'accountItemVersions','accountOperations'],'readwrite')
      try{
        const requests=tx.objectStore('accountCompletionRequests')
        const [deleted,current,bound,items,versions,operations]=await Promise.all([
          tx.objectStore('accountDeletions').get(key.accountId),requests.get(requestKey),
          tx.objectStore('accountListMappings').get(mappingKey),
          tx.objectStore('accountItems').index('byAccount').getAll(key.accountId),
          tx.objectStore('accountItemVersions').index('byAccount').getAll(key.accountId),
          tx.objectStore('accountOperations').index('byAccount').getAll(key.accountId)])
        const local=items.map(row=>row.item).filter(item=>item.listId===key.localListId)
        if(!isActive()||deleted||!current||!bound||stableIntentJson(request)!==stableIntentJson(current)||
          bound.origin?.marker!==proof.marker||stableIntentJson(bound.originSteps??[])!==stableIntentJson(steps)||
          bound.pendingMetadata?.length||completionItemSnapshot(local)!==request.items||
          operations.some(({operation:op})=>op.kind==='upsert'?op.item.listId===key.localListId:
            op.kind==='delete'?local.some(item=>item.id===op.itemId):op.localListId===key.localListId||op.remoteListId===key.remoteListId)||
          !intentSnapshotMatches(saved,'source',bound.metadata,local,versions,key.remoteListId)){
          await tx.done;return
        }
        const {reviewOnly:_review,...rest}=current
        await requests.put({...rest,v2})
        if(!isActive())throw new Error('Аккаунт изменился.')
        await tx.done
        listSyncLedger.changed()
        return v2
      }catch(error){try{tx.abort()}catch{}await tx.done.catch(()=>{});throw error}
    },
    async cancelUnsentAccountCompletion(request: CloudCompletionRequest): Promise<boolean> {
      const tx = (await database).transaction(['accountCompletionRequests', 'accountCompletions'], 'readwrite')
      const requests = tx.objectStore('accountCompletionRequests')
      const key = accountKey(request.accountId, request.sc?request.operationId:request.remoteListId)
      const saved = await requests.get(key)
      const intent = await tx.objectStore('accountCompletions').get(accountKey(request.accountId, request.operationId))
      const cancelled = !intent && saved?.operationId === request.operationId && (saved.sc?!saved.sc.claimed&&!saved.sc.rejected:!scMode&&!isCandidateListIntent(saved))
      if (cancelled) await requests.delete(key)
      await tx.done
      return cancelled
    },
    async hasAccountSyncWork(accountId: string): Promise<boolean> {
      const db = await database
      const tx = db.transaction(['accountOperations', 'accountCompletions', 'accountCompletionRequests', 'guestImports', 'accountDraftLists', 'accountListMappings'])
      const [items, completions, requests, drafts, imports, mappings] = await Promise.all([
        tx.objectStore('accountOperations').index('byAccount').count(accountId),
        tx.objectStore('accountCompletions').index('byAccount').count(accountId),
        tx.objectStore('accountCompletionRequests').index('byAccount').count(accountId),
        tx.objectStore('accountDraftLists').index('byAccount').count(accountId),
        tx.objectStore('guestImports').getAll(),
        tx.objectStore('accountListMappings').index('byAccount').getAll(accountId),
      ])
      await tx.done
      return !!(items || completions || requests || drafts || mappings.some(row => row.pendingMetadata?.length || row.pendingSort?.length || row.pendingMerge) || imports.some(batch => batch.accountId === accountId && !batch.imported))
    },
    /** Durable intent is written before RPC; account edits are fenced by the same transaction. */
    async beginAccountCompletion(intent: CloudCompletionIntent, queuedRequest = false): Promise<void> {
      const { accountId, operationId, localListId, remoteListId, itemIds } = intent
      if (!accountId || !operationId || !localListId || !remoteListId ||
          !Number.isSafeInteger(intent.expectedRevision) || intent.expectedRevision < 0 ||
          (intent.mode !== 'delete_list' && !itemIds.length) || new Set(itemIds).size !== itemIds.length) throw new Error('Invalid completion intent')
      const db = await database
      const tx = db.transaction(['accountDeletions', 'accountCompletions', 'accountCompletionRequests', 'accountItems', 'accountOperations', 'accountListMappings'], 'readwrite')
      try {
        if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
        if ((await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId))
          .some(row => mergeTouches(row.pendingMerge, localListId)))
          throw new Error('Объединение этих списков ожидает синхронизации.')
        const mapping = await tx.objectStore('accountListMappings').get(accountKey(accountId, localListId))
        if (!mapping || mapping.remoteListId !== remoteListId) throw new Error('Unverified list mapping')
        const queuedListRequest = await tx.objectStore('accountCompletionRequests').get(accountKey(accountId, remoteListId))
        if(queuedListRequest?.v2||queuedListRequest?.reviewOnly)throw new Error('V2 list intent cannot use legacy completion')
        const request = queuedRequest ? queuedListRequest : undefined
        if (queuedRequest && request?.operationId !== operationId) throw new Error('Completion request changed')
        const existing = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
        if (existing.some(row => row.intent.remoteListId === remoteListId)) throw new Error('Completion already pending')
        const queued = await tx.objectStore('accountOperations').index('byAccount').getAll(accountId)
        if (queued.some(row => row.operation.kind === 'delete' ||
            (row.operation.kind === 'upsert' && row.operation.item.listId === localListId) ||
            (row.operation.kind !== 'upsert' && row.operation.remoteListId === remoteListId)))
          throw new Error('Unsent operations block completion')
        const items = (await tx.objectStore('accountItems').index('byAccount').getAll(accountId))
          .filter(row => row.item.listId === localListId)
        if (request && request.items !== completionItemSnapshot(items.map(row => row.item)))
          throw new Error('Список изменился. Проверьте его и подтвердите операцию заново.')
        if (intent.mode === 'archive_purchased') checkConfirmedPurchases(items.map(row => row.item), itemIds)
        else if (items.length !== itemIds.length || items.some(row => !itemIds.includes(row.item.id)))
          throw new Error('Local list changed before completion')
        await tx.objectStore('accountCompletions').add({ key: accountKey(accountId, operationId), accountId, intent })
        await tx.done
      } catch (error) { try { tx.abort() } catch { /* already closed */ }; await tx.done.catch(() => {}); throw error }
    },
    /** Same durable rows, same account scope. CAS and transaction protect
     * claim against an unsent cancellation, and late responses against
     * replacement or account deletion. A done receipt keeps the lock until
     * its domain effects are reconciled by the v2 worker. */
    async transitionListIntent(key:ListIntentQueueKey,generation:number,transition:ListIntentQueueTransition):
      Promise<{kind:'saved';state:ListIntentQueueState}|{kind:'cancelled'}|{kind:'stale'}>{
      const tx=(await database).transaction(['accountDeletions','accountCompletionRequests','accountListMappings',
        'accountItems','accountItemVersions','accountOperations','accountSyncEvents','accountArchiveCache'],'readwrite')
      try{
        if(await tx.objectStore('accountDeletions').get(key.accountId))throw new Error('Account data was deleted')
        const requests=tx.objectStore('accountCompletionRequests'), mappings=tx.objectStore('accountListMappings')
        const request=key.kind==='completion'?await requests.get(accountKey(key.accountId,key.remoteListId)):undefined
        const mapping=key.kind==='merge'?await mappings.get(accountKey(key.accountId,key.localListId)):undefined
        const merge=mapping?.pendingMerge, row=request??merge
        const state=row?.v2
        if(!state||row?.operationId!==key.operationId||state.saved.identity.ownerId!==key.accountId||
          state.saved.identity.listId!==key.remoteListId||state.generation!==generation||
          (request&&request.localListId!==key.localListId)||(merge&&merge.source.localListId!==key.localListId)){
          await tx.done;return {kind:'stale'}
        }
        if(state.fence){await tx.done;return {kind:'stale'}}
        const recordsReceipt=transition.kind==='record'||transition.kind==='fence'
        let next:ListIntentQueueState|undefined
        if(transition.kind==='cancel-unsent'){
          if(state.delivery!=='unsent'){await tx.done;return {kind:'stale'}}
        }else if(transition.kind==='stage'){
          if(transition.action==='apply'&&state.delivery==='unsent'){
            const [operations,versions,rows]=await Promise.all([
              tx.objectStore('accountOperations').index('byAccount').getAll(key.accountId),
              tx.objectStore('accountItemVersions').index('byAccount').getAll(key.accountId),
              tx.objectStore('accountItems').index('byAccount').getAll(key.accountId)])
            const scopes=merge?[
              {scope:'source' as const,localListId:merge.source.localListId,remoteListId:merge.source.remoteListId},
              {scope:'target' as const,localListId:merge.target.localListId,remoteListId:merge.target.remoteListId}]:
              [{scope:'source' as const,localListId:key.localListId,remoteListId:key.remoteListId}]
            for(const scope of scopes){
              const bound=await mappings.get(accountKey(key.accountId,scope.localListId))
              const wire=state.saved.payload[scope.scope] as {marker:string}
              if(!bound||bound.remoteListId!==scope.remoteListId||bound.origin?.marker!==wire.marker||bound.pendingMetadata?.length)
                throw new ListIntentPreparationBlocked('Требуется явная сверка исходного снимка.')
              const projection=pendingOriginProjection(bound,operations,versions)
              if(projection.hasPending)throw new ListIntentPreparationBlocked('Ожидается подтверждение зависимых изменений.')
              if(!matchesOriginProjection(state.saved,scope.scope,bound)||
                !intentSnapshotMatches(state.saved,scope.scope,bound.metadata,rows.map(r=>r.item).filter(i=>i.listId===scope.localListId),versions,scope.remoteListId))
                throw new ListIntentPreparationBlocked('Требуется явная сверка исходного снимка.')
            }
          }
          if(transition.admittedReplay&&(state.delivery!=='claimed'||state.command?.action!==transition.action||
            JSON.stringify(state.command.decision)!==JSON.stringify(transition.decision)))throw new Error('Команда синхронизации изменилась')
          next=stageListIntentCommand(state,transition.action,transition.decision,transition.admittedReplay)
        }else if(transition.kind==='fence'){
          if(transition.proof.operationId!==state.saved.identity.operationId||
            !Number.isFinite(Date.parse(transition.proof.fencedAt))||
            transition.receipt.state==='done'||transition.receipt.state==='cancelled')throw new Error('Invalid execution fence')
          next={...recordListIntentReceipt(state,transition.receipt,'inspect'),
            fence:structuredClone(transition.proof),command:undefined}
        }else next=recordListIntentReceipt(state,transition.receipt,transition.source)
        if(!next||next.receipt?.state==='cancelled'){
          if(request)await requests.delete(request.key)
          else if(mapping){const {pendingMerge:_pending,...rest}=mapping;await mappings.put(rest)}
          await tx.done;return {kind:'cancelled'}
        }
        // Apply only explicit item tombstones from a completion receipt.
        // Partial results keep the parent locked. Never reconstruct active
        // purchases or archive rows from a historical operation snapshot.
        // Merge needs an atomic two-list snapshot and is reconciled separately.
        if(recordsReceipt&&transition.receipt.state!=='unknown'&&next.receipt){
          const confirmed=verifyReceiptArchives(next.receipt,key.accountId,transition.archives??[])
          if(confirmed.length){
            const cache=tx.objectStore('accountArchiveCache'),old=await cache.get(key.accountId)
            const rows=new Map(old?.snapshots.map(row=>[row.id,row])??[])
            const verified=new Set(old?.verifiedReceiptIds??[])
            for(const row of confirmed){
              const previous=rows.get(row.id)
              rows.set(row.id,previous&&verified.has(row.id)?mergeVerifiedArchive(previous,row):row)
              verified.add(row.id)
            }
            await cache.put({accountId:key.accountId,snapshots:[...rows.values()].sort((a,b)=>Date.parse(b.completedAt)-Date.parse(a.completedAt)),
              awaitingRefresh:old?.awaitingRefresh?.filter(id=>!verified.has(id)),verifiedReceiptIds:[...verified]})
          }
        }
        if(request&&recordsReceipt&&transition.receipt.state!=='unknown'&&next.receipt){
          const bound=await mappings.get(accountKey(key.accountId,key.localListId))
          if(!bound||bound.remoteListId!==key.remoteListId)throw new Error('List mapping changed')
          const items=tx.objectStore('accountItems'),versions=tx.objectStore('accountItemVersions')
          const pending=await tx.objectStore('accountOperations').index('byAccount').getAll(key.accountId)
          for(const result of next.receipt.objects){
            if(result.outcome==='preserved')continue
            if(!['archived','deleted','reconciled'].includes(String(result.outcome))||
              result.list_id!==key.remoteListId||typeof result.item_id!=='string')throw new Error('Invalid completion outcome')
            const final=result.final_snapshot as Record<string,unknown>,base=result.base_snapshot as Record<string,unknown>
            if(final.deleted!==true||final.version!==result.final_version||base.version!==result.base_version||
              !Number.isSafeInteger(result.final_version)||Number(result.final_version)<=0)
              throw new Error('Unconfirmed receipt tombstone')
            const id=result.item_id,version=Number(result.final_version),rowKey=accountKey(key.accountId,id)
            const [existing,known]=await Promise.all([items.get(rowKey),versions.get(rowKey)])
            if((existing&&existing.item.listId!==key.localListId)||(known&&known.remoteListId!==key.remoteListId)||
              pending.some(({operation:op})=>(op.kind==='upsert'?op.item.id:op.itemId)===id))
              throw new Error('Receipt conflicts with local item scope')
            // A newer observed version is never overwritten by an older
            // receipt. Equal-version active data is inconsistent, not proof.
            if(known&&known.version>version)continue
            if(existing&&known?.version===version)throw new Error('Receipt conflicts with active item version')
            if(existing&&!known)throw new Error('Unverified local item version')
            if(existing)await items.delete(rowKey)
            if(!known||known.version<version)await versions.put({key:rowKey,accountId:key.accountId,
              itemId:id,remoteListId:key.remoteListId,version})
          }
        }
        if(recordsReceipt&&transition.receipt.state!=='unknown'){
          // Both completion and merge use the derived server key in feed.
          const semantic=tx.objectStore('accountSyncEvents')
          const before=await semantic.get(key.accountId)??newSemanticState(key.accountId)
          const updated=rememberOwnOperation(before,next.saved.identity.operationId)
          // Receipts are cumulative and archive proofs were verified above.
          // Count only newly confirmed archive-priority rows, atomically with
          // receipt persistence. Replays and inspection cannot reannounce them.
          const priority=next.receipt?.objects.filter(r=>r.outcome==='archived'&&r.provenance==='archive_priority')??[]
          const added=priority.filter(r=>!state.receipt?.objects.some(old=>old.item_id===r.item_id)).length
          if(added)updated.archivePriorityNotice={
            key:next.saved.identity.operationId+':'+priority.length,
            count:(before.archivePriorityNotice?.count??0)+added,
          }
          await semantic.put(updated)
        }
        if(request)await requests.put({...request,v2:next})
        else if(mapping&&merge)await mappings.put({...mapping,pendingMerge:{...merge,v2:next}})
        await tx.done;return {kind:'saved',state:next}
      }catch(error){try{tx.abort()}catch{}await tx.done.catch(()=>{});throw error}
    },
    /** A legacy review is evidence for display only. It cannot consume the old queue. */
    async readLegacyListIntentReview(key:ListIntentQueueKey):Promise<LegacyListIntentReview|undefined>{
      const tx=(await database).transaction(['accountDeletions','accountCompletions','accountCompletionRequests','accountListMappings'])
      if(await tx.objectStore('accountDeletions').get(key.accountId)){await tx.done;return undefined}
      const mapping=await tx.objectStore('accountListMappings').get(accountKey(key.accountId,key.localListId))
      if(mapping?.remoteListId!==key.remoteListId){await tx.done;return undefined}
      if(key.kind==='completion'){
        const {intent}=(await tx.objectStore('accountCompletions').get(accountKey(key.accountId,key.operationId)))??{}
        const request=await tx.objectStore('accountCompletionRequests').get(accountKey(key.accountId,key.remoteListId))
        await tx.done
        if(!intent||intent.accountId!==key.accountId||intent.operationId!==key.operationId||
          intent.remoteListId!==key.remoteListId||intent.localListId!==key.localListId)return undefined
        if(request&&(request.operationId!==key.operationId||request.localListId!==key.localListId||
          request.mode!==intent.mode||request.reviewOnly||request.v2))return undefined
        const selected=new Set(intent.itemIds)
        return {key,mode:intent.mode,source:{listId:key.remoteListId,revision:intent.expectedRevision,
          name:request?.name,kind:request?.localKind,itemIds:intent.itemIds,
          items:request?(JSON.parse(request.items) as CompletionItems).filter(([id])=>selected.has(id)):[]}}
      }
      const merge=mapping.pendingMerge
      const target=merge&&await tx.objectStore('accountListMappings').get(accountKey(key.accountId,merge.target.localListId))
      await tx.done
      if(!merge?.revisions||merge.operationId!==key.operationId||merge.v2||merge.reviewOnly||
        merge.source.localListId!==key.localListId||merge.source.remoteListId!==key.remoteListId||
        target?.remoteListId!==merge.target.remoteListId)return undefined
      const scope=(metadata:ListMergeSnapshot['source'],listId:string,revision:number):LegacyReviewScope=>{
        const items=merge.expected.items.filter(item=>item.listId===metadata.id)
        return {listId,revision,name:metadata.name,kind:metadata.kind,itemIds:items.map(item=>item.id),
          items:JSON.parse(completionItemSnapshot(items)) as CompletionItems}
      }
      return {key,mode:'merge',source:scope(merge.expected.source,merge.source.remoteListId,merge.revisions.sourceRevision),
        target:scope(merge.expected.target,merge.target.remoteListId,merge.revisions.targetRevision),
        merge:{choices:merge.choices,result:merge.result,source:merge.source,target:merge.target}}
    },
    /** Read the original local choice, never attach fresh server evidence
     * to this identifier. Claimed/unknown operations are NOT releasable here. */
    async readUnsentListIntentReview(key:ListIntentQueueKey):Promise<ListIntentReview|undefined>{
      const tx=(await database).transaction(['accountDeletions','accountCompletionRequests','accountListMappings'])
      if(await tx.objectStore('accountDeletions').get(key.accountId)){await tx.done;return undefined}
      const request=key.kind==='completion'?await tx.objectStore('accountCompletionRequests').get(accountKey(key.accountId,key.remoteListId)):undefined
      const mapping=key.kind==='merge'?await tx.objectStore('accountListMappings').get(accountKey(key.accountId,key.localListId)):undefined
      await tx.done
      const merge=mapping?.pendingMerge,row=request??merge
      if(!row||row.operationId!==key.operationId||(!row.reviewOnly&&row.v2?.delivery!=='unsent')||
        (request&&(request.accountId!==key.accountId||request.localListId!==key.localListId))||
        (merge&&(merge.source.localListId!==key.localListId||merge.source.remoteListId!==key.remoteListId)))return undefined
      const common={key,generation:row.v2?.generation??0,reason:request?.draftSourceId?'draft' as const:row.reviewOnly?'missing-origin' as const:'unsent-reconciliation' as const}
      if(request){
        const expected=request.v2?.saved.payload.expected as {source?:{kind:ShoppingListRecord['kind'];name:string}}|undefined
        const kind=request.localKind??expected?.source?.kind
        if(!kind)throw new Error('Missing local list kind')
        return {...common,mode:request.mode,source:{listId:key.remoteListId,name:expected?.source?.name??request.name,
          kind,items:JSON.parse(request.items) as CompletionItems}}
      }
      if(!merge)return undefined
      const scope=(metadata:ListMergeSnapshot['source'],remote:string)=>({listId:remote,name:metadata.name,kind:metadata.kind,
        items:JSON.parse(completionItemSnapshot(merge.expected.items.filter(i=>i.listId===metadata.id))) as CompletionItems})
      return {...common,mode:'merge',source:scope(merge.expected.source,merge.source.remoteListId),
        target:scope(merge.expected.target,merge.target.remoteListId),mergeChoices:merge.choices}
    },
    /** Explicit discard of a review-only local request. No server command
     * has ever been issued. A new user choice needs a NEW operation ID. */
    async discardUnsentListIntentReview(key:ListIntentQueueKey,generation:number):Promise<boolean>{
      const tx=(await database).transaction(['accountDeletions','accountCompletionRequests','accountListMappings','accountCompletions'],'readwrite')
      try{
        if(await tx.objectStore('accountDeletions').get(key.accountId)){await tx.done;return false}
        const requests=tx.objectStore('accountCompletionRequests'),mappings=tx.objectStore('accountListMappings')
        const request=key.kind==='completion'?await requests.get(accountKey(key.accountId,key.remoteListId)):undefined
        const mapping=key.kind==='merge'?await mappings.get(accountKey(key.accountId,key.localListId)):undefined
        const merge=mapping?.pendingMerge,row=request??merge
        if(!row||row.operationId!==key.operationId||(!row.reviewOnly&&row.v2?.delivery!=='unsent')||
          (row.v2?.generation??0)!==generation||(request&&(request.localListId!==key.localListId||
          await tx.objectStore('accountCompletions').get(accountKey(key.accountId,key.operationId))))||
          (merge&&(merge.source.remoteListId!==key.remoteListId||merge.source.localListId!==key.localListId))){
          await tx.done;return false
        }
        if(request)await requests.delete(request.key)
        else if(mapping){const {pendingMerge:_pending,...rest}=mapping;await mappings.put(rest)}
        await tx.done;listSyncLedger.changed();return true
      }catch(error){try{tx.abort()}catch{}await tx.done.catch(()=>{});throw error}
    },
    async readAccountCompletions(accountId: string): Promise<CloudCompletionIntent[]> {
      accountKey(accountId, 'check')
      const rows = await (await database).getAllFromIndex('accountCompletions', 'byAccount', accountId)
      return rows.map(row => row.intent)
    },
    async discardRejectedCompletion(intent: CloudCompletionIntent): Promise<void> {
      const tx = (await database).transaction(['accountCompletions', 'accountCompletionRequests'], 'readwrite')
      const intents = tx.objectStore('accountCompletions')
      const key = accountKey(intent.accountId, intent.operationId)
      const stored = await intents.get(key)
      if (stored && JSON.stringify(stored.intent) === JSON.stringify(intent)) {
        await intents.delete(key)
        const requests = tx.objectStore('accountCompletionRequests')
        const requestKey = accountKey(intent.accountId, intent.remoteListId)
        if ((await requests.get(requestKey))?.operationId === intent.operationId) await requests.delete(requestKey)
      }
      await tx.done
    },
    /** Atomically commit a confirmed receipt and remove exactly the intended local items. */
    async commitAccountCompletion(intent: CloudCompletionIntent, revision: number, tombstones: { id: string; version: number }[], result?: { archiveId: string | null; kind: ShoppingListRecord['kind'] }): Promise<void> {
      if (!Number.isSafeInteger(revision) || revision <= intent.expectedRevision ||
          tombstones.length !== intent.itemIds.length || new Set(tombstones.map(row => row.id)).size !== tombstones.length ||
          tombstones.some(row => !intent.itemIds.includes(row.id) || !Number.isSafeInteger(row.version) || row.version < 1))
        throw new Error('Invalid confirmed completion tombstones')
      const db = await database
      const tx = db.transaction(['accountDeletions', 'localProfileRegistry', 'accountCompletions', 'accountCompletionRequests', 'accountItems', 'accountItemVersions', 'accountOperations', 'accountListMappings', 'accountArchiveCache', 'accountSyncEvents'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(intent.accountId)) throw new Error('Account data was deleted')
      try {
        const key = accountKey(intent.accountId, intent.operationId)
        const stored = await tx.objectStore('accountCompletions').get(key)
        if (!stored || JSON.stringify(stored.intent) !== JSON.stringify(intent)) throw new Error('Completion intent changed')
        const mapping = await tx.objectStore('accountListMappings').get(accountKey(intent.accountId, intent.localListId))
        if (!mapping || mapping.remoteListId !== intent.remoteListId) throw new Error('List mapping changed')
        const queued = await tx.objectStore('accountOperations').index('byAccount').getAll(intent.accountId)
        if (queued.some(row => row.operation.kind === 'delete' ||
            (row.operation.kind === 'upsert' && row.operation.item.listId === intent.localListId) ||
            (row.operation.kind !== 'upsert' && row.operation.remoteListId === intent.remoteListId)))
          throw new Error('Local edits must be reconciled before completion')
        const rows = (await tx.objectStore('accountItems').index('byAccount').getAll(intent.accountId))
          .filter(row => row.item.listId === intent.localListId)
        if (intent.mode === 'archive_purchased') checkConfirmedPurchases(rows.map(row => row.item), intent.itemIds)
        else if (rows.length !== intent.itemIds.length || rows.some(row => !intent.itemIds.includes(row.item.id)))
          throw new Error('Local items changed since completion request')
        for (const row of rows) {
          if (intent.itemIds.includes(row.item.id)) await tx.objectStore('accountItems').delete(row.key)
        }
        for (const tombstone of tombstones) {
          const versionKey = accountKey(intent.accountId, tombstone.id)
          const old = await tx.objectStore('accountItemVersions').get(versionKey)
          if (old && (old.remoteListId !== intent.remoteListId || old.version >= tombstone.version))
            throw new Error('Confirmed tombstone version conflict')
          await tx.objectStore('accountItemVersions').put({
            key: versionKey, accountId: intent.accountId, itemId: tombstone.id,
            remoteListId: intent.remoteListId, version: tombstone.version,
          })
        }
        if (intent.mode === 'delete_list') {
          await tx.objectStore('accountListMappings').delete(accountKey(intent.accountId, intent.localListId))
        } else if (result?.kind === 'oneoff' && intent.mode !== 'archive_purchased') {
          const { metadata: _metadata, ...mappingWithoutMetadata } = mapping
          await tx.objectStore('accountListMappings').put(mappingWithoutMetadata)
        }
        await tx.objectStore('accountCompletions').delete(key)
        const requests = tx.objectStore('accountCompletionRequests')
        const requestKey = accountKey(intent.accountId, intent.remoteListId)
        const request = await requests.get(requestKey)
        if (request?.operationId === intent.operationId) {
          if (request.fromLocalCopy && result?.archiveId) {
            const archive = tx.objectStore('accountArchiveCache')
            const cache = await archive.get(intent.accountId)
            const snapshot = completionArchive(request, result.archiveId)
            const snapshots = cache?.snapshots ?? []
            if (snapshot && !snapshots.some(row => row.id === snapshot.id))
              await archive.put({ ...cache,accountId: intent.accountId, snapshots: [snapshot, ...snapshots],
                awaitingRefresh: [...(cache?.awaitingRefresh ?? []), snapshot.id] })
          }
          await requests.delete(requestKey)
        }
        const semantic = tx.objectStore('accountSyncEvents')
        await semantic.put(rememberOwnOperation(await semantic.get(intent.accountId) ?? newSemanticState(intent.accountId), intent.operationId))
        await markListsChanged(tx.objectStore('localProfileRegistry'), { accountId: intent.accountId })
        await tx.done
      } catch (error) { try { tx.abort() } catch { /* already closed */ }; await tx.done.catch(() => {}); throw error }
    },
    /** Private data-only semantic state. Never expose data after a deletion marker. */
    async readAccountSemanticState(accountId: string): Promise<AccountSemanticState | undefined> {
      const tx = (await database).transaction(['accountDeletions', 'accountSyncEvents'])
      const deleted = await tx.objectStore('accountDeletions').get(accountId)
      const state = deleted ? undefined : await tx.objectStore('accountSyncEvents').get(accountId)
      await tx.done
      return state
    },
    /** UI-only acknowledgement: never changes a receipt, archive or queue.
     * An old timer must not consume a newer notice or a different account. */
    async acknowledgeArchivePriorityNotice(accountId:string,expectedKey:string):Promise<boolean>{
      const tx=(await database).transaction(['accountDeletions','accountSyncEvents'],'readwrite')
      const states=tx.objectStore('accountSyncEvents')
      const before=await tx.objectStore('accountDeletions').get(accountId)?undefined:await states.get(accountId)
      if(!before||before.archivePriorityNotice?.key!==expectedKey){await tx.done;return false}
      const {archivePriorityNotice:_notice,...rest}=before
      await states.put(rest)
      await tx.done
      return true
    },
    async recordAccountEditorDraft(accountId:string,draft:AccountEditorDraft):Promise<boolean>{
      const tx=(await database).transaction(['accountDeletions','accountSyncEvents','accountListMappings'],'readwrite')
      const states=tx.objectStore('accountSyncEvents')
      const state=await states.get(accountId)??newSemanticState(accountId)
      const current=state.editorDraft
      const mapping=await tx.objectStore('accountListMappings').get(accountKey(accountId,draft.localListId))
      const loss=[state.pending,state.presented].some(row=>row?.origin.listId===draft.listId&&row.origin.itemId===draft.itemId)
      if(await tx.objectStore('accountDeletions').get(accountId)||current&&current.id!==draft.id||
        (mapping?.remoteListId!==draft.listId&&current?.id!==draft.id&&!loss)){
        await tx.done;return false
      }
      await states.put({...rememberContext(state,{accountId,listId:draft.listId,itemId:draft.itemId}),
        editorDraft:{...draft,...(loss||current?.lost?{lost:true as const}:{})}})
      await tx.done;return true
    },
    async discardAccountEditorDraft(accountId:string,expected:AccountEditorDraft,allowLost:boolean):Promise<boolean>{
      const tx=(await database).transaction(['accountDeletions','accountSyncEvents'],'readwrite')
      const states=tx.objectStore('accountSyncEvents'),state=await states.get(accountId)
      if(!state||await tx.objectStore('accountDeletions').get(accountId)||!state.editorDraft||stableIntentJson(state.editorDraft)!==stableIntentJson(expected)||
        (!allowLost&&state.editorDraft.lost)){await tx.done;return false}
      const {editorDraft:_draft,...rest}=state
      await states.put(rest)
      await tx.done;return true
    },
    async recordAccountSyncContext(accountId: string, localListId: string, itemId?: string): Promise<void> {
      const tx = (await database).transaction(['accountDeletions', 'accountSyncEvents', 'accountListMappings', 'accountDraftLists'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) { await tx.done; return }
      const mapping = (await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId))
        .find(row => row.metadata && (row.localListId === localListId || row.remoteListId === localListId))
      const draft = mapping ? undefined : await tx.objectStore('accountDraftLists').get(accountKey(accountId, localListId))
      if (mapping || draft) {
        const states = tx.objectStore('accountSyncEvents')
        const before = await states.get(accountId) ?? newSemanticState(accountId)
        const next = rememberContext(before, { accountId, listId: mapping?.remoteListId ?? localListId, ...(itemId ? { itemId } : {}) })
        if (next !== before) await states.put(next)
      }
      await tx.done
    },
    async rememberAccountSyncOperation(accountId: string, operationId: string): Promise<void> {
      const tx = (await database).transaction(['accountDeletions', 'accountSyncEvents'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      const states = tx.objectStore('accountSyncEvents')
      await states.put(rememberOwnOperation(await states.get(accountId) ?? newSemanticState(accountId), operationId))
      await tx.done
    },
    async presentAccountSyncNotice(accountId: string, expectedKey: string): Promise<AccountSemanticState | undefined> {
      const tx = (await database).transaction(['accountDeletions', 'accountSyncEvents'], 'readwrite')
      const states = tx.objectStore('accountSyncEvents')
      const previous = await tx.objectStore('accountDeletions').get(accountId) ? undefined : await states.get(accountId)
      const next = previous ? presentSemanticNotice(previous, expectedKey) : undefined
      if (next && next !== previous) await states.put(next)
      await tx.done
      return next
    },
    async acknowledgeAccountSyncNotice(accountId: string, expectedKey: string | null) {
      const tx = (await database).transaction(['accountDeletions', 'accountSyncEvents', 'accountFeed', 'accountListMappings', 'accountItems', 'accountOperations', 'accountDraftLists'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) { await tx.done; return { kind: 'ignored' as const } }
      const states = tx.objectStore('accountSyncEvents')
      const previous = await states.get(accountId)
      if (!previous) { await tx.done; return { kind: 'ignored' as const } }
      const mappings = await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)
      const remote = new Map(mappings.map(row => [row.localListId, row.remoteListId]))
      const cursor = await tx.objectStore('accountFeed').get(accountId)
      const queued = await tx.objectStore('accountOperations').index('byAccount').getAll(accountId)
      const drafts = await tx.objectStore('accountDraftLists').index('byAccount').getAll(accountId)
      const localTimes = new Map<string, number>()
      for (const { operation, queuedAt } of queued) if (queuedAt !== undefined && 'remoteListId' in operation)
        localTimes.set(operation.remoteListId, Math.max(localTimes.get(operation.remoteListId) ?? -Infinity, queuedAt))
      for (const row of mappings) for (const change of row.pendingMetadata ?? []) if (change.queuedAt !== undefined)
        localTimes.set(row.remoteListId, Math.max(localTimes.get(row.remoteListId) ?? -Infinity, change.queuedAt))
      const current: ReconciledSyncContext = {
        accountId, ready: !!cursor && cursor.position === previous.evidence?.position && semanticReady(previous, cursor.deferred),
        lists: [...mappings.flatMap(row => row.metadata ? [{ id: row.remoteListId, ...row.metadata,
          updatedAt: Math.max(row.metadata.updatedAt ?? -Infinity, localTimes.get(row.remoteListId) ?? -Infinity) }] : []),
          ...drafts.map(row => ({ id: row.id, name: row.name, updatedAt: row.updatedAt ?? row.createdAt }))],
        items: (await tx.objectStore('accountItems').index('byAccount').getAll(accountId)).map(({ item }) => ({
          id: item.id, listId: remote.get(item.listId) ?? item.listId,
        })), activity: previous.activity,
      }
      const result = expectedKey === null ? consumeSilentRecovery(previous, current)
        : acknowledgeSemanticNotice(previous, expectedKey, current, scMode)
      if (result.state !== previous) await states.put(result.state)
      await tx.done
      return result.result
    },
    async readAccountFeedPosition(accountId: string): Promise<string | undefined> {
      return (await (await database).get('accountFeed', accountId))?.position
    },
    async readTerminalFeedBoundary(accountId:string){
      const tx=(await database).transaction(['accountDeletions','accountFeed','accountListMappings','accountItemVersions','accountItems'])
      if(await tx.objectStore('accountDeletions').get(accountId)){await tx.done;throw new Error('Account data was deleted')}
      const [feed,mappings,versions,items]=await Promise.all([
        tx.objectStore('accountFeed').get(accountId),
        tx.objectStore('accountListMappings').index('byAccount').getAll(accountId),
        tx.objectStore('accountItemVersions').index('byAccount').getAll(accountId),
        tx.objectStore('accountItems').index('byAccount').getAll(accountId),
      ])
      await tx.done
      return {position:feed?.position,snapshotFence:terminalSnapshotFence(mappings,versions,items)}
    },
    async applyAccountFeed(accountId: string, expected: string | undefined, position: string,
      changes: readonly AccountFeedChange[], snapshot: boolean, isActive: () => boolean, semanticBatch?: SemanticBatch,
      terminal?:TerminalListIntent): Promise<boolean> {
      const observedWork = new Map<string, { listId: string; itemIds: string[] }>()
      const observe = (listId: string, scope: 'lists' | 'items', itemId?: string) => {
        const id = 'feed:' + scope + ':' + listId
        const work = observedWork.get(id)
        if (work) {
          if (itemId) { work.itemIds.push(itemId); listSyncLedger.changed() }
          return
        }
        const itemIds = itemId ? [itemId] : []
        observedWork.set(id, { listId, itemIds })
        listSyncLedger.begin(accountId, id, [listId], 'feed', false, scope, itemIds)
      }
      const tx = (await database).transaction(['accountDeletions', 'accountFeed', 'accountSyncEvents', 'accountListMappings', 'accountItems',
        'accountItemVersions', 'accountOperations', 'accountCompletions', 'accountCompletionRequests', 'accountDraftLists', 'profileMigrations', 'localProfileRegistry'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      const done = tx.done
      void done.catch(() => {})
      try {
        // A stale response must not recreate a removed local copy, even if a different tab still considers its context active.
        if (await tx.objectStore('profileMigrations').get('restore-account:' + accountId)) {
          const registry = (await tx.objectStore('localProfileRegistry').get('device'))?.registry
          if (!registry?.profiles.some(profile => profile.cloudAccountId === accountId)) throw new Error('Local account copy removed')
        }
        const feeds = tx.objectStore('accountFeed')
        const previous = await feeds.get(accountId)
        if (!isActive()) throw new Error('Account changed during feed synchronization')
        if (previous?.position !== expected) {
          await done
          return false
        }
        if (semanticBatch && (semanticBatch.accountId !== accountId ||
            (semanticBatch.kind === 'delta' ? semanticBatch.from !== expected || semanticBatch.through !== position : semanticBatch.position !== position)))
          throw new Error('Semantic batch does not match feed cursor')
        const states = tx.objectStore('accountSyncEvents')
        const semanticBefore = await states.get(accountId)
        if (!terminal && !snapshot && !changes.length && !previous?.deferred.length && (!semanticBatch ||
            (semanticBefore?.evidence?.position === position && semanticBefore.evidence.caughtUp && semanticBefore.ready && (semanticBatch.kind === 'snapshot' || !semanticBatch.batchThrough)))) {
          await done
          return true
        }
        const mappings = tx.objectStore('accountListMappings')
        const items = tx.objectStore('accountItems')
        const versions = tx.objectStore('accountItemVersions')
        const [accountMappings, operations, completions, requests] = await Promise.all([
          mappings.index('byAccount').getAll(accountId),
          tx.objectStore('accountOperations').index('byAccount').getAll(accountId),
          tx.objectStore('accountCompletions').index('byAccount').getAll(accountId),
          tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId),
        ])
        if(terminal&&snapshot&&terminalSnapshotFence(accountMappings,
          await versions.index('byAccount').getAll(accountId),await items.index('byAccount').getAll(accountId))!==terminal.snapshotFence){
          await done;return false
        }
        const byRemote = new Map(accountMappings.map(mapping => [mapping.remoteListId, mapping]))
        // The parent is removed only at the end of this very transaction.
        // Exclude exactly the matched terminal row from the feed mask.
        let terminalRequest:ScopedCompletionRequest|undefined
        let terminalMapping:ScopedListMapping|undefined
        let terminalState:ListIntentQueueState|undefined
        const terminalScopes=new Set<string>()
        if(terminal){
          const {key,generation}=terminal
          if(key.accountId!==accountId||!semanticBatch||semanticBatch.kind==='delta'&&semanticBatch.batchThrough!==undefined||
            snapshot!==(semanticBatch.kind==='snapshot')||(expected!==undefined&&BigInt(position)<BigInt(expected)))
            throw new Error('Invalid terminal feed boundary')
          terminalRequest=key.kind==='completion'?requests.find(r=>r.operationId===key.operationId&&
            r.localListId===key.localListId&&r.remoteListId===key.remoteListId):undefined
          terminalMapping=key.kind==='merge'?accountMappings.find(r=>r.pendingMerge?.operationId===key.operationId&&
            r.localListId===key.localListId&&r.remoteListId===key.remoteListId):undefined
          terminalState=terminalRequest?.v2??terminalMapping?.pendingMerge?.v2
          const fence=terminal.executionFence
          if(!terminalState||terminalState.generation!==generation||
            (fence?(stableIntentJson(terminalState.fence)!==stableIntentJson(fence)||!snapshot||
              !canAcceptFencedSnapshot(terminalState,compareListIntent(terminalState.saved,changes),terminal.removals)):
              terminalState.receipt?.state!=='done')||
            terminalState.saved.identity.ownerId!==accountId||terminalState.saved.identity.listId!==key.remoteListId){
            await done;return false
          }
          terminalScopes.add(key.remoteListId)
          if(terminalMapping?.pendingMerge)terminalScopes.add(terminalMapping.pendingMerge.target.remoteListId)
        }
        const busyLists = new Set([
          ...completions.map(({ intent }) => intent.remoteListId),
          ...requests.filter(r=>r!==terminalRequest).map(({ remoteListId }) => remoteListId),
          ...accountMappings.filter(r=>r!==terminalMapping).flatMap(({ pendingMerge }) => pendingMerge
            ? [pendingMerge.source.remoteListId, pendingMerge.target.remoteListId] : []),
        ])
        const pendingItems = new Set<string>()
        const editedLists = new Set(accountMappings.filter(row => row.pendingMetadata?.length).map(row => row.remoteListId))
        const remoteByLocal = new Map(accountMappings.map(row => [row.localListId, row.remoteListId]))
        for (const { operation } of operations) {
          const itemId = operation.kind === 'upsert' ? operation.item.id : operation.itemId
          pendingItems.add(itemId)
          const remoteId = operation.kind === 'upsert' ? remoteByLocal.get(operation.item.listId)
            : operation.kind === 'delete' ? (await versions.get(accountKey(accountId, itemId)))?.remoteListId
            : operation.remoteListId
          if (remoteId) editedLists.add(remoteId)
        }
        const latest = new Map<string, AccountFeedChange>()
        const add = (change: AccountFeedChange) => latest.set(change.entity === 'list'
          ? 'list:' + change.listId : 'item:' + change.itemId, change)
        for (const change of snapshot ? [] : previous?.deferred ?? []) add(change)
        for (const change of changes) add(change)
        if (snapshot) {
          for (const mapping of accountMappings) {
            if (mapping.metadata && !latest.has('list:' + mapping.remoteListId))
              add({ entity: 'list', listId: mapping.remoteListId, metadata: null })
          }
          for (const version of await versions.index('byAccount').getAll(accountId)) {
            if (!latest.has('item:' + version.itemId))
              add({ entity: 'item', listId: version.remoteListId, itemId: version.itemId, item: null })
          }
        }
        if(terminal?.executionFence){
          // This snapshot can release only the exact reviewed parent. A
          // live row older than local evidence must not be silently skipped.
          if([...terminalScopes].some(id=>busyLists.has(id)||editedLists.has(id)))throw new TerminalFeedEvidenceMissing()
          for(const {operation} of operations){
            if(operation.kind==='delete'&&!await versions.get(accountKey(accountId,operation.itemId)))
              throw new TerminalFeedEvidenceMissing()
          }
          for(const listId of terminalScopes){
            const removal=provenListRemoval(terminal.removals??[],listId)
            if(!removal)continue
            const bound=byRemote.get(listId)
            if(!bound||(bound.cloudRevision??0)>removal.version)throw new TerminalFeedEvidenceMissing()
            for(const {item} of await items.index('byAccount').getAll(accountId)){
              if(item.listId===bound.localListId&&!await versions.get(accountKey(accountId,item.id)))
                throw new TerminalFeedEvidenceMissing()
            }
          }
          for(const change of changes){
            if(!terminalScopes.has(change.listId))continue
            if(change.entity==='list'){
              if(!change.metadata||change.metadata.revision<(byRemote.get(change.listId)?.cloudRevision??0))
                throw new TerminalFeedEvidenceMissing()
            }else if(change.item){
              const key=accountKey(accountId,change.itemId),known=await versions.get(key)
              if(known&&(known.remoteListId!==change.listId||known.version>change.item.version||
                known.version===change.item.version&&!await items.get(key)))throw new TerminalFeedEvidenceMissing()
            }
          }
        }
        // A terminal receipt is historical proof, not the current snapshot.
        // Validate that the bounded feed (including previously deferred
        // changes) establishes every result, or request a fresh snapshot.
        const terminalVersions=new Map<string,{listId:string;version:number}>()
        if(terminalState?.receipt){
          const receipt=terminalState.receipt
          const saved=terminalState.saved
          const missing=()=>{throw new TerminalFeedEvidenceMissing()}
          const invalid=()=>{throw new Error('Неполная или противоречивая итоговая квитанция')}
          if([...terminalScopes].some(id=>busyLists.has(id)||editedLists.has(id)))invalid()
          // Unknown ordinary deletion ownership must not be crossed.
          for(const {operation:op} of operations)if(op.kind==='delete'&&
            !(await versions.get(accountKey(accountId,op.itemId))))invalid()
          const envelope=saved.payload.expected as Record<string,{items:Record<string,{purchased:boolean}>}>
          for(const scope of receipt.state!=='done'?[]:saved.payload.mode==='merge'?['source','target']:['source']){
            const id=(saved.payload[scope] as {list_id:string}).list_id
            if(!terminalScopes.has(id)||!receipt.lists.some(r=>r.list_id===id))invalid()
            for(const [itemId,item] of Object.entries(envelope[scope].items)){
              if(saved.payload.mode==='archive_purchased'&&!item.purchased)continue
              if(!receipt.objects.some(r=>r.item_id===itemId&&r.list_id===id))invalid()
            }
          }
          const listView=(id:string)=>{
            const change=latest.get('list:'+id)
            return change?.entity==='list'?change.metadata:snapshot?null:byRemote.get(id)?.metadata===undefined?
              undefined:{...byRemote.get(id)!.metadata!,revision:byRemote.get(id)!.cloudRevision??0}
          }
          const itemView=async(id:string)=>{
            const change=latest.get('item:'+id)
            if(change?.entity==='item')return change.item
            if(snapshot)return null
            const row=await items.get(accountKey(accountId,id)),known=await versions.get(accountKey(accountId,id))
            return row&&known?{...row.item,listId:known.remoteListId,version:known.version}:undefined
          }
          const assertLiveList=(id:string,min:number,deleted:boolean,final?:Record<string,unknown>)=>{
            const value=listView(id),known=byRemote.get(id)
            if(value===undefined){
              if(!known?.metadata&&known?.cloudRevision!==undefined&&known.cloudRevision>=min)return
              missing();return
            }
            if(value===null)return // a later deletion is authoritative too
            if(deleted||value.revision<min){missing();return}
            if(value.revision===min&&final&&(value.name!==final.name||value.kind!==final.kind||
              final.symbol!==undefined&&value.symbol!==final.symbol))invalid()
            if(known?.cloudRevision!==undefined&&value.revision<known.cloudRevision)invalid()
          }
          for(const result of receipt.lists){
            const id=String(result.list_id),final=result.final_snapshot as Record<string,unknown>
            if(!terminalScopes.has(id)||final.available!==true||final.revision!==result.final_revision||
              typeof final.deleted!=='boolean'||(result.outcome==='preserved')===final.deleted)invalid()
            assertLiveList(id,Number(result.final_revision),final.deleted===true,final)
          }
          const assertItem=async(id:string,listId:string,min:number,deleted:boolean,final?:Record<string,unknown>)=>{
            const known=await versions.get(accountKey(accountId,id)),local=await items.get(accountKey(accountId,id))
            const bound=byRemote.get(listId)
            if((known&&known.remoteListId!==listId)||(local&&local.item.listId!==(bound?.localListId??listId))||
                pendingItems.has(id))invalid()
            const value=await itemView(id)
            if(value===undefined){
              if(deleted&&!local&&known&&known.version>=min)return
              missing();return
            }
            if(value===null){
              if(deleted)terminalVersions.set(id,{listId,version:Math.max(min,known?.version??0)})
              return
            }
            if(value.listId!==listId)invalid()
            if(deleted||value.version<min){missing();return}
            if(known&&value.version<known.version)invalid()
            if(value.version===min&&final&&(value.name!==final.name||value.purchased!==final.purchased||
              (value.quantity??null)!==final.quantity||(value.unit??null)!==final.unit))invalid()
          }
          const originalItems=new Set(receipt.objects.map(r=>String(r.item_id)))
          for(const scope of Object.values(envelope))for(const id of Object.keys(scope.items))originalItems.add(id)
          const newItems=new Set<string>(),newLists=new Set<string>()
          const independentItem=async(id:string,listId:string)=>{
            if(originalItems.has(id)||newItems.has(id))invalid()
            newItems.add(id)
            await assertItem(id,listId,0,false)
          }
          for(const result of receipt.objects){
            const id=String(result.item_id),listId=String(result.list_id),final=result.final_snapshot as Record<string,unknown>
            if(final.version!==result.final_version||typeof final.deleted!=='boolean'||
              (result.outcome==='preserved')===final.deleted)invalid()
            await assertItem(id,listId,Number(result.final_version),final.deleted===true,final)
            if(result.outcome==='moved')await independentItem(String(result.destination_item_id),String(result.destination_list_id))
          }
          for(const decision of receipt.decisions){
            if(decision.result===null)continue
            if(decision.new_list_id!==null){
              const result=decision.result as Record<string,unknown>
              const equivalent=typeof result.equivalent_list_id==='string'
              const id=equivalent?String(result.equivalent_list_id):String(decision.new_list_id)
              if(terminalScopes.has(id)||newLists.has(id))invalid()
              // An independent target is not a destructive terminal scope.
              // Its pending operations remain intact. Only the historical
              // receipt and bounded feed revision are checked here.
              if(equivalent){
                const proof=result.equivalent_snapshot as Record<string,unknown>
                if(listView(String(decision.new_list_id)))invalid()
                assertLiveList(id,Number(proof.revision),false,proof)
              }else{
                const proof=result.restored_snapshot as Record<string,unknown>|undefined
                if(busyLists.has(id)||editedLists.has(id))invalid()
                assertLiveList(id,Number(proof?.revision??0),false,proof)
              }
              newLists.add(id)
            }
            if(decision.new_item_id!==null){
              if(terminalScopes.size!==1)invalid()
              const result=decision.result as Record<string,unknown>
              if(typeof result.equivalent_item_id==='string'){
                const proof=result.equivalent_snapshot as Record<string,unknown>
                await assertItem(result.equivalent_item_id,saved.identity.listId,Number(proof.version),false,proof)
              }else await independentItem(String(decision.new_item_id),saved.identity.listId)
            }
          }
        }
        const deferred: AccountFeedChange[] = []
        const retiredLists = new Set<string>()
        for (const change of latest.values()) {
          if (change.entity !== 'list') continue
          const current = byRemote.get(change.listId)
          if (busyLists.has(change.listId) || (!change.metadata && editedLists.has(change.listId))) {
            deferred.push(change)
            continue
          }
          if (change.metadata) {
            const { name, kind, position, revision, updatedAt, symbol } = change.metadata
            if (change.metadata.ownerId !== accountId) throw new Error('Foreign feed list')
            if (scMode&&current?.scTerminal)continue
            if ((!snapshot||terminal||scMode) && current?.cloudRevision !== undefined && current.cloudRevision > revision) continue
            const mapping = { ...(current ?? { key: accountKey(accountId, change.listId), accountId,
              localListId: change.listId, remoteListId: change.listId }), metadata: { name, kind, position, ...(updatedAt !== undefined ? { updatedAt } : current?.metadata?.updatedAt !== undefined ? { updatedAt: current.metadata.updatedAt } : {}),
              ...(symbol !== undefined ? {symbol} : current?.metadata?.symbol !== undefined ? {symbol:current.metadata.symbol} : {}), ...mergeListSort(current?.metadata, change.metadata) }, cloudRevision: revision }
            if (!current?.metadata || current.metadata.name !== name || current.metadata.kind !== kind ||
                current.metadata.position !== position || (symbol !== undefined && current.metadata.symbol !== symbol)) observe(mapping.localListId, 'lists')
            if (!current) await mappings.add(mapping)
            else await mappings.put(mapping)
            byRemote.set(change.listId, mapping)
          } else if (current) {
            retiredLists.add(change.listId)
            if (current.metadata) {
              observe(current.localListId, 'lists')
              const { metadata: _metadata, ...mapping } = current
              const retired=scMode?{...mapping,scTerminal:true as const}:mapping
              await mappings.put(retired)
              byRemote.set(change.listId, retired)
            }
          }
        }
        if (retiredLists.size) {
          for (const known of await versions.index('byAccount').getAll(accountId)) {
            if (retiredLists.has(known.remoteListId) && !pendingItems.has(known.itemId)){
              await items.delete(known.key)
              if(scMode)await versions.put({...known,scTerminal:true})
            }
          }
        }
        for (const change of latest.values()) {
          if (change.entity !== 'item') continue
          if (busyLists.has(change.listId) || pendingItems.has(change.itemId)) {
            deferred.push(change)
            continue
          }
          const mapping = byRemote.get(change.listId)
          const key = accountKey(accountId, change.itemId)
          const known = await versions.get(key)
          if (known && known.remoteListId !== change.listId) throw new Error('Account feed item mapping mismatch')
          if (!change.item) {
            if (known) {
              if (await items.get(key)) observe(mapping?.localListId ?? change.listId, 'items', change.itemId)
              await items.delete(key)
              if(scMode)await versions.put({...known,scTerminal:true})
            }
            continue
          }
          if (!mapping?.metadata || (known && known.version > change.item.version) || scMode&&(known?.scTerminal||mapping.scTerminal)) continue
          const { id, name, purchased, quantity, unit, createdAt, version } = change.item
          if (!known || known.version < version) observe(mapping.localListId, 'items', id)
          await items.put({ key, accountId, item: { id, listId: mapping.localListId, name, purchased, quantity, unit,
            createdAt: Date.parse(createdAt) } })
          await versions.put({ key, accountId, itemId: id, remoteListId: change.listId, version })
        }
        if(terminalState){
          // Retain tombstone versions from the receipt, even for an item
          // not previously cached. A deferred older live row cannot revive it.
          for(const [id,result] of terminalVersions){
            const key=accountKey(accountId,id)
            if(await items.get(key))throw new Error('Terminal item still active')
            await versions.put({key,accountId,itemId:id,remoteListId:result.listId,version:result.version})
          }
          if(deferred.some(change=>terminalScopes.has(change.listId)))throw new TerminalFeedEvidenceMissing()
          for(const id of terminalScopes){
            const row=byRemote.get(id)
            if(!row)throw new Error('Terminal list mapping missing')
            const {origin:_origin,originSteps:_steps,pendingMerge:_merge,...rest}=row
            // Clear only the matched merge parent; other scopes were fenced.
            const result=terminalState.receipt?.lists.find(r=>r.list_id===id)
            const confirmed={...rest,cloudRevision:Math.max(rest.cloudRevision??0,Number(result?.final_revision??0),provenListRemoval(terminal?.removals??[],id)?.version??0)}
            await mappings.put(confirmed)
            byRemote.set(id,confirmed)
          }
          if(terminalRequest)await tx.objectStore('accountCompletionRequests').delete(terminalRequest.key)
        }
        if (!isActive()) throw new Error('Account changed during feed synchronization')
        if (semanticBatch) {
          let state = storeSemanticBatch(semanticBefore ?? newSemanticState(accountId), semanticBatch)
          state = { ...state, ready: state.evidence?.caughtUp === true && semanticReady(state, deferred) }
          if (state.context || state.presented) {
            const localTimes = new Map<string, number>()
            for (const { operation, queuedAt } of operations) {
              if (queuedAt !== undefined && 'remoteListId' in operation)
                localTimes.set(operation.remoteListId, Math.max(localTimes.get(operation.remoteListId) ?? -Infinity, queuedAt))
            }
            for (const row of accountMappings) for (const change of row.pendingMetadata ?? []) if (change.queuedAt !== undefined)
              localTimes.set(row.remoteListId, Math.max(localTimes.get(row.remoteListId) ?? -Infinity, change.queuedAt))
            const ownPending = [...operations.map(row => row.operation.operationId),
              ...completions.map(row => row.intent.operationId),
              ...requests.flatMap(row => [row.operationId,...(row.v2?[row.v2.saved.identity.operationId]:[])]),
              ...accountMappings.flatMap(row => row.pendingMerge ? [row.pendingMerge.operationId,
                ...(row.pendingMerge.v2?[row.pendingMerge.v2.saved.identity.operationId]:[])] : [])]
            const current: ReconciledSyncContext = {
              accountId, ready: semanticReady(state, deferred),
              lists: [...[...byRemote.values()].flatMap(row => row.metadata ? [{
                id: row.remoteListId, name: row.metadata.name,
                updatedAt: Math.max(row.metadata.updatedAt ?? -Infinity, localTimes.get(row.remoteListId) ?? -Infinity),
              }] : []), ...(await tx.objectStore('accountDraftLists').index('byAccount').getAll(accountId))
                .map(row => ({ id: row.id, name: row.name, updatedAt: row.updatedAt ?? row.createdAt }))],
              items: state.context?.itemId || state.presented?.origin.itemId ?
                (await items.index('byAccount').getAll(accountId)).map(({ item }) => ({
                  id: item.id, listId: remoteByLocal.get(item.listId) ?? item.listId,
                })) : [],
              activity: state.activity,
            }
            state = evaluateSemanticState(state, current, ownPending, Date.now(), scMode)
            const live = new Set(current.lists.map(row => row.id))
            state = { ...state, activity: state.activity.filter(id => live.has(id)) }
          }
          await states.put(state)
        } else if (semanticBefore?.evidence) {
          // Legacy server fallback has no trustworthy semantic history.
          await states.put({ ...semanticBefore, evidence: undefined, batchThrough: undefined, observedHead: undefined, ready: false })
        }
        if (!isActive()) throw new Error('Account changed during feed synchronization')
        await feeds.put({ accountId, position, deferred })
        await done
        for (const [id, work] of observedWork) {
          if (isActive()) listSyncLedger.confirm(accountId, id, [work.listId], Date.now(), 'items', work.itemIds)
          else listSyncLedger.cancel(accountId, id)
        }
        listSyncLedger.changed()
        return true
      } catch (error) {
        for (const id of observedWork.keys()) {
          if (isActive()) listSyncLedger.fail(accountId, id)
          else listSyncLedger.cancel(accountId, id)
        }
        try { tx.abort() } catch { /* already closed */ }
        await done.catch(() => {})
        throw error
      }
    },
    async readAccountFeedLists(accountId: string): Promise<CloudListMetadata[]> {
      const rows = await (await database).getAllFromIndex('accountListMappings', 'byAccount', accountId)
      const projected=scMode?projectListMetadata(rows):undefined
      return rows.flatMap(row => row.metadata ? [{ ...(projected?.get(row.localListId)??row.metadata), id: row.remoteListId, ownerId: accountId,
        revision: row.cloudRevision ?? 0 }] : []).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
    },
    /** One transaction owns optimistic data and its immutable wire command. */
    async saveScItemChanges(accountId:string,entries:Item[],marksOnly=false,remove=false,editor?:AccountEditorDraft,requireExisting=false):Promise<void>{
      if(!scMode)throw new Error('SC ordinary sync is disabled')
      const listId=entries[0]?.listId
      if(!listId||entries.some(i=>i.listId!==listId)||new Set(entries.map(i=>i.id)).size!==entries.length||
        (editor&&entries.length!==1))throw new Error('Invalid item batch')
      const tx=(await database).transaction(['accountDeletions','accountItems','accountOperations','accountListMappings',
        'accountDraftLists','accountItemVersions','accountCompletionRequests','accountCompletions','localProfileRegistry','accountSyncEvents'],'readwrite')
      const done=tx.done;void done.catch(()=>{})
      const queued:CloudPendingOperation[]=[]
      try{
        if(await tx.objectStore('accountDeletions').get(accountId))throw new Error('Account data was deleted')
        const mappings=await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)
        const drafts=await tx.objectStore('accountDraftLists').index('byAccount').getAll(accountId)
        const mapping=mappings.find(m=>m.localListId===listId),draft=drafts.find(d=>d.id===listId)
        const queue=tx.objectStore('accountOperations'),pending=await queue.index('byAccount').getAll(accountId)
        if(scWork(drafts,mappings,pending).some(w=>w.state.rejected))throw new ScUpdateRequired()
        if((!mapping?.metadata&&!draft)||mapping?.scTerminal||draft?.sc?.rejected||draft?.sc?.importId)throw new ItemSaveError('Список недоступен.')
        const remoteListId=mapping?.remoteListId??listId
        if(mappings.some(m=>mergeTouches(m.pendingMerge,listId))||
          (await tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId)).some(r=>r.remoteListId===remoteListId)||
          (await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)).some(r=>r.intent.remoteListId===remoteListId))
          throw new ItemSaveError('Завершение списка ожидает синхронизации.')
        const items=tx.objectStore('accountItems'),versions=tx.objectStore('accountItemVersions')
        const states=tx.objectStore('accountSyncEvents')
        if(editor){
          const state=await states.get(accountId)
          if(!state||editor.localListId!==listId||editor.listId!==remoteListId||
            stableIntentJson(state.editorDraft)!==stableIntentJson(editor)||
            (editor.lost?(entries[0].id===editor.itemId||await items.get(accountKey(accountId,editor.itemId))):entries[0].id!==editor.itemId))
            throw new ItemSaveError('Черновик изменился.')
          const {editorDraft:_draft,...rest}=state
          await states.put(rest)
        }
        let sequence=pending.reduce((n,r)=>Math.max(n,r.sc?.sequence??0),0)
        const now=Date.now()
        for(const entry of entries){
          const key=accountKey(accountId,entry.id),previous=(await items.get(key))?.item,known=await versions.get(key)
          if((previous&&previous.listId!==listId)||((marksOnly||remove||requireExisting)&&!previous)||
            (known&&(known.remoteListId!==remoteListId||known.scTerminal)))throw new ItemSaveError('Товар недоступен.')
          const original = editor && !editor.lost ? editor.original : undefined
          const item = marksOnly ? { ...previous!, purchased: entry.purchased } : editor && original && previous ? {
            ...previous,
            ...(editor.name !== original.name ? { name: entry.name } : {}),
            ...(editor.quantity !== original.quantity || editor.unit !== original.unit
              ? { quantity: entry.quantity, unit: entry.unit } : {}),
          } : entry
          if(!remove)checkItemNames((await items.index('byAccount').getAll(accountId)).map(r=>r.item),[item])
          const patch=remove?{}:itemPatch(previous,item)
          if(!remove&&!Object.keys(patch).length)continue
          const operationId=crypto.randomUUID()
          const common={operationId,localListId:listId,remoteListId,itemId:item.id}
          const operation:CloudPendingOperation=remove?
            {...common,kind:'cloud-delete',base:previous!,expectedVersion:known?.version??0}:
            previous?{...common,kind:'cloud-update',item,base:previous,expectedVersion:known?.version??0}:
              {...common,kind:'cloud-add',item}
          const sc=scStored(remove?'item.delete':previous?'item.update':'item.add',operationId,remoteListId,patch,now,++sequence,item.id)
          if(remove)await items.delete(key)
          else await items.put({key,accountId,item})
          await queue.add({key:accountKey(accountId,operationId),accountId,operation,queuedAt:now,neverDispatched:true,sc})
          queued.push(operation)
        }
        await markListsChanged(tx.objectStore('localProfileRegistry'),{accountId})
        await done
        for(const op of queued)listSyncLedger.queued(accountId,op.operationId,[listId],'items',[op.itemId])
      }catch(error){try{tx.abort()}catch{}await done.catch(()=>{});throw error}
    },
    async readScQueue(accountId:string):Promise<ScWork[]>{
      const tx=(await database).transaction(['accountDeletions','accountDraftLists','accountListMappings','accountOperations','accountCompletionRequests','accountCompletions'])
      const [deleted,drafts,mappings,operations,requests,legacy]=await Promise.all([
        tx.objectStore('accountDeletions').get(accountId),tx.objectStore('accountDraftLists').index('byAccount').getAll(accountId),
        tx.objectStore('accountListMappings').index('byAccount').getAll(accountId),tx.objectStore('accountOperations').index('byAccount').getAll(accountId),tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId),tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)])
      await tx.done
      return deleted?[]:scWork(drafts,mappings,operations,requests,legacy)
    },
    async claimScBatch(accountId:string,blocked:ReadonlySet<string>,onlyListId:string|undefined,onlyItemId:string|undefined,
      isActive:()=>boolean):Promise<ScClaim[]>{
      if(!scMode)throw new Error('SC ordinary sync is disabled')
      const tx=(await database).transaction(['accountDeletions','accountDraftLists','accountListMappings','accountOperations','accountCompletionRequests','accountCompletions','guestImports'],'readwrite')
      const done=tx.done;void done.catch(()=>{})
      try{
        if(!isActive()||await tx.objectStore('accountDeletions').get(accountId)){await done;return []}
        if((await tx.objectStore('guestImports').getAll()).some(b=>b.accountId===accountId&&!b.imported&&b.sc?.version!==3))throw new ScUpdateRequired()
        const drafts=tx.objectStore('accountDraftLists'),maps=tx.objectStore('accountListMappings'),queue=tx.objectStore('accountOperations')
        const requests=tx.objectStore('accountCompletionRequests')
        const [ds,ms,ops,rs,legacy]=await Promise.all([drafts.index('byAccount').getAll(accountId),maps.index('byAccount').getAll(accountId),queue.index('byAccount').getAll(accountId),requests.index('byAccount').getAll(accountId),tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)])
        const work=scWork(ds,ms,ops,rs,legacy)
        if(work.some(w=>w.state.rejected))throw new ScUpdateRequired()
        const chosen=chooseScBatch(work,blocked,onlyListId,onlyItemId),claims:ScClaim[]=[]
        for(const w of chosen){
          const replay=!!w.state.claimed,state:ScStored={...w.state,claimed:true,error:undefined}
          if(w.source==='draft'){
            const row=ds.find(d=>d.id===w.localListId)!
            await drafts.put({...row,sc:state,neverDispatched:false})
          }else if(w.source==='metadata'){
            const row=ms.find(m=>m.localListId===w.localListId)!
            await maps.put({...row,pendingMetadata:row.pendingMetadata!.map(p=>p.operationId===state.wire.operation_id?{...p,sc:state}:p)})
          }else if(w.source==='composition'){
            const row=rs.find(r=>r.operationId===state.wire.operation_id)!
            if(!ms.some(m=>m.localListId===w.localListId&&m.remoteListId===state.wire.list_id))throw new Error('SC composition list mapping missing')
            await requests.put({...row,sc:state})
          }else{
            const row=ops.find(o=>o.operation.operationId===state.wire.operation_id)!
            if(!ms.some(m=>m.localListId===w.localListId&&m.remoteListId===state.wire.list_id))throw new Error('SC list mapping missing')
            await queue.put({...row,sc:state,neverDispatched:false,syncError:false})
          }
          claims.push({...w,state,replay})
        }
        if(!isActive())throw new Error('Account changed')
        await done
        return claims
      }catch(error){try{tx.abort()}catch{}await done.catch(()=>{});throw error}
    },
    async failScClaims(accountId:string,claims:readonly ScClaim[],rejected:boolean,isActive:()=>boolean):Promise<void>{
      const tx=(await database).transaction(['accountDeletions','accountDraftLists','accountListMappings','accountOperations','accountCompletionRequests','accountCompletions'],'readwrite')
      const done=tx.done;void done.catch(()=>{})
      try{
        if(!isActive()||await tx.objectStore('accountDeletions').get(accountId)){await done;return}
        const drafts=tx.objectStore('accountDraftLists'),maps=tx.objectStore('accountListMappings'),queue=tx.objectStore('accountOperations')
        const fail=(state:ScStored):ScStored=>({...state,error:true,...(rejected?{rejected:true as const}:{})})
        for(const c of claims){
          if(c.source==='draft'){
            const row=await drafts.get(accountKey(accountId,c.localListId))
            if(row?.sc&&sameScWire(row.sc,c))await drafts.put({...row,sc:fail(row.sc)})
          }else if(c.source==='metadata'){
            const row=await maps.get(accountKey(accountId,c.localListId))
            if(row)await maps.put({...row,pendingMetadata:row.pendingMetadata?.map(p=>p.sc&&sameScWire(p.sc,c)?{...p,sc:fail(p.sc)}:p)})
          }else if(c.source==='composition'){
            const requests=tx.objectStore('accountCompletionRequests'),row=await requests.get(accountKey(accountId,c.state.wire.operation_id))
            if(row?.sc&&sameScWire(row.sc,c))await requests.put({...row,sc:fail(row.sc)})
          }else{
            const row=await queue.get(accountKey(accountId,c.state.wire.operation_id))
            if(row?.sc&&sameScWire(row.sc,c))await queue.put({...row,sc:fail(row.sc),syncError:true})
          }
        }
        await done
        for(const c of claims)listSyncLedger.fail(accountId,c.state.wire.operation_id)
      }catch(error){try{tx.abort()}catch{}await done.catch(()=>{});throw error}
    },
    async commitScReceipt(accountId:string,claim:ScClaim,receipt:ScReceipt,live:readonly AccountFeedChange[]|undefined,isActive:()=>boolean,archiveSnapshots?:CloudArchiveCompletion[]):Promise<boolean>{
      const tx=(await database).transaction(['accountDeletions','accountDraftLists','accountListMappings','accountOperations',
        'accountItems','accountItemVersions','accountFeed','accountSyncEvents','localProfileRegistry','accountCompletionRequests','accountArchiveCache','guestImports'],'readwrite')
      const done=tx.done;void done.catch(()=>{})
      try{
        if(!isActive()||await tx.objectStore('accountDeletions').get(accountId)){await done;return false}
        const wire=claim.state.wire
        if(receipt.operationId!==wire.operation_id)throw new Error('SC receipt mismatch')
        const drafts=tx.objectStore('accountDraftLists'),maps=tx.objectStore('accountListMappings'),queue=tx.objectStore('accountOperations')
        const items=tx.objectStore('accountItems'),versions=tx.objectStore('accountItemVersions'),feed=tx.objectStore('accountFeed')
        const currentFeed=await feed.get(accountId),deferred=currentFeed?.deferred??[]
        const allMaps=await maps.index('byAccount').getAll(accountId)
        let localListId=claim.localListId
        const localKey=accountKey(accountId,localListId)
        const oldMap=allMaps.find(m=>m.localListId===localListId)
        let consumed:(c:AccountFeedChange)=>boolean
        const requests=tx.objectStore('accountCompletionRequests')
        if(claim.source==='composition'){
          const key=accountKey(accountId,wire.operation_id),row=await requests.get(key),effect=receipt.composition
          if(!row){await done;return false}
          if(!row.sc?.claimed||row.sc.rejected||!sameScWire(row.sc,claim)||!oldMap||oldMap.remoteListId!==receipt.listId||
            !effect||!live||!archiveSnapshots||receipt.revision===undefined)throw new Error('SC composition evidence missing')
          if((await queue.index('byAccount').getAll(accountId)).some(r=>r.sc?.wire.list_id===receipt.listId)||
            oldMap.pendingMetadata?.length)throw new Error('SC composition dependencies changed')
          const list=live.find(c=>c.entity==='list'&&c.listId===receipt.listId)
          const meta=list?.entity==='list'?list.metadata:undefined
          const terminal=receipt.terminal||!!oldMap.scTerminal||!meta
          if(meta&&(terminal||meta.revision<(oldMap.cloudRevision??0)||meta.revision<receipt.revision))throw new Error('SC composition snapshot regressed')
          const {origin:_origin,originSteps:_steps,...rest}=oldMap
          await maps.put({...rest,cloudRevision:Math.max(oldMap.cloudRevision??0,receipt.revision,meta?.revision??0),
            ...(terminal?{metadata:undefined,scTerminal:true as const}:meta?{metadata:{name:meta.name,kind:meta.kind,position:meta.position,
              symbol:meta.symbol,updatedAt:meta.updatedAt,...mergeListSort(oldMap.metadata,meta)}}:{})})
          const removed=new Map(effect.effects.map(e=>[e.itemId,e.version]))
          const active=live.flatMap(c=>c.entity==='item'&&c.listId===receipt.listId&&c.item?[c.item]:[])
          const ids=new Set(active.map(i=>i.id))
          if(active.some(i=>removed.has(i.id))||terminal&&active.length)throw new Error('SC terminal composition contradicted')
          for(const known of await versions.index('byAccount').getAll(accountId)){
            if(known.remoteListId!==receipt.listId)continue
            if(ids.has(known.itemId))continue
            await versions.put({...known,version:Math.max(known.version,removed.get(known.itemId)??0),scTerminal:true})
          }
          for(const e of effect.effects){
            const itemKey=accountKey(accountId,e.itemId),known=await versions.get(itemKey)
            if(known&&known.remoteListId!==receipt.listId)throw new Error('SC composition item mapping changed')
            await versions.put({key:itemKey,accountId,itemId:e.itemId,remoteListId:receipt.listId,
              version:Math.max(known?.version??0,e.version),scTerminal:true})
          }
          for(const r of await items.index('byAccount').getAll(accountId))
            if(r.item.listId===localListId&&!ids.has(r.item.id))await items.delete(r.key)
          for(const i of active){
            const itemKey=accountKey(accountId,i.id),known=await versions.get(itemKey)
            if(known&&(known.remoteListId!==receipt.listId||known.scTerminal||known.version>i.version))throw new Error('SC item snapshot regressed')
            await items.put({key:itemKey,accountId,item:{id:i.id,listId:localListId,name:i.name,purchased:i.purchased,
              createdAt:Date.parse(i.createdAt),quantity:i.quantity,unit:i.unit}})
            await versions.put({key:itemKey,accountId,itemId:i.id,remoteListId:receipt.listId,version:i.version})
          }
          if(archiveSnapshots.length){
            const cache=tx.objectStore('accountArchiveCache'),old=await cache.get(accountId)
            const rows=new Map(old?.snapshots.map(r=>[r.id,r])??[]),verified=new Set(old?.verifiedReceiptIds??[])
            for(const r of archiveSnapshots){
              const previous=rows.get(r.id)
              rows.set(r.id,previous&&verified.has(r.id)?mergeVerifiedArchive(previous,r):r)
              verified.add(r.id)
            }
            await cache.put({accountId,snapshots:[...rows.values()].sort((a,b)=>Date.parse(b.completedAt)-Date.parse(a.completedAt)),
              awaitingRefresh:old?.awaitingRefresh?.filter(id=>!verified.has(id)),verifiedReceiptIds:[...verified]})
          }
          const states=tx.objectStore('accountSyncEvents')
          await states.put(rememberOwnOperation(await states.get(accountId)??newSemanticState(accountId),wire.operation_id))
          await requests.delete(key)
          consumed=c=>c.listId===receipt.listId
        }else if(claim.source!=='item'){
          const draft=claim.source==='draft'?await drafts.get(localKey):undefined
          const edit=claim.source==='metadata'?oldMap?.pendingMetadata?.find(p=>p.operationId===wire.operation_id):undefined
          const state=draft?.sc??edit?.sc
          if(!state){await done;return false}
          if(!state.claimed||state.rejected||!sameScWire(state,claim))throw new Error('SC list claim changed')
          const canonical=allMaps.find(m=>m.remoteListId===receipt.listId)
          if(oldMap&&oldMap.remoteListId!==receipt.listId)throw new Error('SC list identity changed')
          localListId=canonical?.localListId??localListId
          const base:ScopedListMapping=canonical??{key:accountKey(accountId,localListId),accountId,localListId,remoteListId:receipt.listId}
          const current=live?.find(c=>c.entity==='list'&&c.listId===receipt.listId)
          const changes=deferred.filter(c=>c.entity==='list'&&c.listId===receipt.listId)
          let metadata=live?(current?.entity==='list'?current.metadata??undefined:undefined):receipt.metadata
          let terminal=receipt.terminal||!!base.scTerminal||(!!live&&!metadata)
          for(const c of changes)if(c.entity==='list'){
            if(!c.metadata)terminal=true
            else if(!metadata||c.metadata.revision>=metadata.revision)metadata=c.metadata
          }
          if(!terminal&&base.metadata&&(base.cloudRevision??0)>(metadata?.revision??-1))
            metadata={...base.metadata,id:base.remoteListId,ownerId:accountId,revision:base.cloudRevision??0}
          const {origin:_origin,originSteps:_steps,...rest}=base
          const next:ScopedListMapping={...rest,pendingMetadata:rest.pendingMetadata?.filter(p=>p.operationId!==wire.operation_id),
            cloudRevision:Math.max(base.cloudRevision??0,receipt.revision??0,metadata?.revision??0),
            ...(terminal?{metadata:undefined,scTerminal:true as const}:metadata?{metadata:{name:metadata.name,kind:metadata.kind,
              position:metadata.position,symbol:metadata.symbol,updatedAt:metadata.updatedAt,...mergeListSort(base.metadata,metadata)}}:{})}
          await maps.put(next)
          if(draft){
            for(const row of await queue.index('byAccount').getAll(accountId)){
              const op=row.operation
              if(!row.sc||!('localListId'in op)||op.localListId!==claim.localListId)continue
              if(row.sc.claimed)throw new Error('Claimed child cannot be rebound')
              const translated={...op,localListId,remoteListId:receipt.listId,
                ...('item'in op?{item:{...op.item,listId:localListId}}:{}),
                ...('base'in op&&op.base?{base:{...op.base,listId:localListId}}:{})} as CloudPendingOperation
              await queue.put({...row,operation:translated,sc:{...row.sc,wire:{...row.sc.wire,list_id:receipt.listId}}})
            }
            for(const row of await items.index('byAccount').getAll(accountId))if(row.item.listId===claim.localListId)
              await items.put({...row,item:{...row.item,listId:localListId}})
            for(const row of await requests.index('byAccount').getAll(accountId))if(row.sc&&row.localListId===claim.localListId){
              if(row.sc.claimed)throw new Error('Claimed composition cannot be rebound')
              await requests.put({...row,localListId,remoteListId:receipt.listId,sc:{...row.sc,wire:{...row.sc.wire,list_id:receipt.listId}}})
            }
            await drafts.delete(localKey)
          }
          if(terminal){
            for(const row of await items.index('byAccount').getAll(accountId))if(row.item.listId===localListId)await items.delete(row.key)
            for(const row of await versions.index('byAccount').getAll(accountId))if(row.remoteListId===receipt.listId)
              await versions.put({...row,scTerminal:true})
          }
          consumed=c=>c.entity==='list'&&c.listId===receipt.listId
        }else{
          const key=accountKey(accountId,wire.operation_id),row=await queue.get(key)
          if(!row){await done;return false}
          const op=row.operation
          if(!row.sc?.claimed||row.sc.rejected||!sameScWire(row.sc,claim)||!('localListId'in op)||
            !oldMap||oldMap.remoteListId!==receipt.listId||op.remoteListId!==receipt.listId||!receipt.itemId)throw new Error('SC item claim changed')
          const canonicalId=receipt.itemId,oldId=op.itemId,itemKey=accountKey(accountId,canonicalId),oldKey=accountKey(accountId,oldId)
          if(canonicalId!==oldId){
            if(op.kind!=='cloud-add'||await versions.get(oldKey))throw new Error('Invalid SC item alias')
            for(const successor of await queue.index('byAccount').getAll(accountId)){
              if(successor.key===key||successor.sc?.wire.item_id!==oldId)continue
              if(successor.sc.claimed)throw new Error('Claimed successor cannot be rebound')
              const p=successor.operation
              const translated={...p,itemId:canonicalId,...('item'in p?{item:{...p.item,id:canonicalId}}:{}),
                ...('base'in p&&p.base?{base:{...p.base,id:canonicalId}}:{})} as CloudPendingOperation
              await queue.put({...successor,operation:translated,sc:{...successor.sc,wire:{...successor.sc.wire,item_id:canonicalId}}})
            }
            for(const request of await requests.index('byAccount').getAll(accountId)){
              const state=request.sc,patch=state?.wire.patch
              if(!state||!patch?.item_ids?.includes(oldId))continue
              if(state.claimed)throw new Error('Claimed composition cannot be rebound')
              const rebind=(ids:string[])=>[...new Set(ids.map(id=>id===oldId?canonicalId:id))].sort()
              const snapshots=new Map((JSON.parse(request.items) as CompletionItems).map(tuple=>[tuple[0]===oldId?canonicalId:tuple[0],
                [tuple[0]===oldId?canonicalId:tuple[0],...tuple.slice(1)]]))
              await requests.put({...request,items:JSON.stringify([...snapshots.values()]),sc:{...state,wire:{...state.wire,
                patch:{...patch,item_ids:rebind(patch.item_ids),archive_ids:rebind(patch.archive_ids??[])}}}})
            }
            await items.delete(oldKey)
          }
          const known=await versions.get(itemKey)
          if(known&&known.remoteListId!==receipt.listId)throw new Error('SC item mapping changed')
          const current=live?.find(c=>c.entity==='item'&&c.listId===receipt.listId&&c.itemId===canonicalId)
          let remote=live?(current?.entity==='item'?current.item??undefined:undefined):receipt.item
          let terminal=receipt.terminal||!!oldMap.scTerminal||!!known?.scTerminal||(!!live&&!remote)
          for(const c of deferred)if(c.entity==='item'&&c.listId===receipt.listId&&c.itemId===canonicalId){
            if(!c.item)terminal=true
            else if(!remote||c.item.version>=remote.version)remote=c.item
          }
          let item:Item|undefined
          if(!terminal){
            if(known&&(known.version>(remote?.version??-1)))item=(await items.get(itemKey))?.item
            else if(remote)item={id:canonicalId,listId:localListId,name:remote.name,purchased:remote.purchased,
              createdAt:Date.parse(remote.createdAt),quantity:remote.quantity,unit:remote.unit}
          }
          await queue.delete(key)
          const successors=(await queue.index('byAccount').getAll(accountId)).filter(r=>r.sc?.wire.item_id===canonicalId)
            .sort((a,b)=>a.sc!.sequence-b.sc!.sequence)
          for(const successor of successors){
            if(!item||terminal)break
            if(successor.sc!.wire.kind==='item.delete')item=undefined
            else item=applyItemPatch(item,successor.sc!.wire.patch)
          }
          if(item)await items.put({key:itemKey,accountId,item})
          else await items.delete(itemKey)
          await versions.put({key:itemKey,accountId,itemId:canonicalId,remoteListId:receipt.listId,
            version:Math.max(known?.version??0,remote?.version??0,receipt.revision??0),...(terminal?{scTerminal:true as const}:{})})
          const {origin:_origin,originSteps:_steps,...rest}=oldMap
          await maps.put(rest)
          if(wire.kind==='item.delete'){
            const states=tx.objectStore('accountSyncEvents')
            await states.put(rememberOwnOperation(await states.get(accountId)??newSemanticState(accountId),wire.operation_id))
          }
          consumed=c=>c.entity==='item'&&c.listId===receipt.listId&&c.itemId===canonicalId
        }
        if(claim.state.importId){
          const transfers=tx.objectStore('guestImports'),parent=(await transfers.getAll()).find(b=>b.accountId===accountId&&!b.imported&&b.operationId===claim.state.importId)
          if(!parent?.sc?.staged||!parent.sc.pending.includes(wire.operation_id)||receipt.reason==='identity_exists')throw new Error('SC transfer receipt mismatch')
          await transfers.put({...parent,sc:{...parent.sc,pending:parent.sc.pending.filter(id=>id!==wire.operation_id),
            receipts:[...parent.sc.receipts,{operationId:wire.operation_id,listId:receipt.listId,itemId:receipt.itemId,terminal:receipt.terminal}]}})
        }
        if(currentFeed)await feed.put({...currentFeed,deferred:deferred.filter(c=>!consumed(c))})
        await markListsChanged(tx.objectStore('localProfileRegistry'),{accountId})
        if(!isActive())throw new Error('Account changed')
        await done
        listSyncLedger.confirm(accountId,wire.operation_id,[localListId],Date.now(),claim.source==='item'?'items':'lists',receipt.itemId?[receipt.itemId]:[])
        return true
      }catch(error){try{tx.abort()}catch{}await done.catch(()=>{});throw error}
    },
    async readAccountPending(accountId: string): Promise<PendingItemOperation[]> {
      accountKey(accountId, 'check')
      const records = await (await database).getAllFromIndex('accountOperations', 'byAccount', accountId)
      return records.map(record => record.operation)
    },
    async enqueueAccountPending(accountId: string, operation: PendingItemOperation): Promise<void> {
      const key = accountKey(accountId, operation.operationId)
      const db = await database
      const tx = db.transaction(['accountDeletions', 'accountOperations', 'accountCompletions', 'accountListMappings', 'accountItems','accountCompletionRequests'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      const inFlight = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
      const affected = operation.kind === 'upsert'
        ? operation.item.listId
        : operation.kind === 'delete'
          ? (await tx.objectStore('accountItems').get(accountKey(accountId, operation.itemId)))?.item.listId
          : (await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId))
              .find(row => row.remoteListId === operation.remoteListId)?.localListId
      const merges = await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)
      if (merges.some(row => row.pendingMerge && (!affected || mergeTouches(row.pendingMerge, affected)))) {
        tx.abort()
        await tx.done.catch(() => {})
        throw new Error('Объединение этих списков ожидает синхронизации.')
      }
      const requests=await tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId)
      if (inFlight.some(row => !affected || row.intent.localListId === affected)||
          requests.some(row=>(row.v2||row.reviewOnly)&&(!affected||row.localListId===affected))) {
        tx.abort()
        await tx.done.catch(() => {})
        throw new Error('Completion pending; cannot queue list edits')
      }
      const operations = tx.objectStore('accountOperations')
      const existing = await operations.get(key)
      if (existing && JSON.stringify(existing.operation) !== JSON.stringify(operation)) {
        await tx.done
        throw new Error('Operation ID collision with different payload')
      }
      if (!existing) await operations.add({ key, accountId, operation })
      await tx.done
    },
    async readSyncableAccountPending(accountId: string): Promise<PendingItemOperation[]> {
      const rows = await (await database).getAllFromIndex('accountOperations', 'byAccount', accountId)
      if(scMode)throw new ScUpdateRequired()
      return rows.filter(row => !row.sc && !row.conflict && !row.deferred && !row.cancellationId && !waitsForAdoptionDependencies(row,rows)).map(row => row.operation)
    },
    async readLateItemReviews(accountId:string){
      const tx=(await database).transaction(['accountDeletions','accountOperations'])
      const deleted=await tx.objectStore('accountDeletions').get(accountId)
      const rows=deleted?[]:await tx.objectStore('accountOperations').index('byAccount').getAll(accountId)
      await tx.done
      return rows.flatMap(row=>row.lateReview?[{operation:row.operation,evidence:row.lateReview,following:row.following?.item}]:[])
    },
    async reconcileLateItemReview(accountId:string,operationId:string,review:{
      operation:PendingItemOperation;evidence:RemovalEvidence;following?:Item
    },proof:RemovalEvidence,target?:CloudListMetadata,isActive:()=>boolean=()=>true,recoveryMatches?:readonly RemoteItem[]){
      const tx=(await database).transaction(['accountDeletions','accountListMappings','accountOperations','accountItems',
        'accountItemVersions','accountCompletionRequests','accountCompletions','localProfileRegistry'],'readwrite')
      try{
        const queue=tx.objectStore('accountOperations'),old=await queue.get(accountKey(accountId,operationId))
        const op=old?.operation
        if(!old?.lateReview||!op||op.kind==='upsert'||op.kind==='delete'||old.cancellationId||old.conflict||
          !isActive()||await tx.objectStore('accountDeletions').get(accountId)||
          stableIntentJson(old.lateReview)!==stableIntentJson(review.evidence)||
          stableIntentJson(op)!==stableIntentJson(review.operation)||
          stableIntentJson(old.following?.item)!==stableIntentJson(review.following))throw new Error('Операция изменилась.')
        const listGone=op.kind==='cloud-add'&&(proof.status==='deleted'||proof.status==='merged')&&proof.itemId===null
        const itemGone=op.kind!=='cloud-add'&&(proof.status==='archived'||proof.status==='deleted'||proof.status==='moved')&&
          proof.itemId===op.itemId&&proof.version>op.expectedVersion
        if(proof.listId!==op.remoteListId||!listGone&&!itemGone)throw new Error('Судьба исходной операции ещё не подтверждена.')
        const mappings=await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)
        const bound=mappings.find(row=>row.localListId===op.localListId&&row.remoteListId===op.remoteListId)
        const requests=await tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId)
        const completions=await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
        const blocked=(listId:string)=>mappings.some(row=>mergeTouches(row.pendingMerge,listId))||
          requests.some(row=>row.localListId===listId)||completions.some(row=>row.intent.localListId===listId)
        const items=tx.objectStore('accountItems'),versions=tx.objectStore('accountItemVersions')
        const itemKey=accountKey(accountId,op.itemId),[current,known,other]=await Promise.all([
          items.get(itemKey),versions.get(itemKey),queue.index('byAccount').getAll(accountId),
        ])
        if(!bound||blocked(op.localListId)||current&&current.item.listId!==op.localListId||
          known&&(known.remoteListId!==op.remoteListId||itemGone&&known.version>proof.version)||
          other.some(row=>row.key!==old.key&&(row.operation.kind==='upsert'?row.operation.item.id:row.operation.itemId)===op.itemId))
          throw new Error('Локальное состояние товара изменилось.')
        const destination=target&&mappings.find(row=>row.remoteListId===target.id)
        let replacement:CloudPendingOperation|undefined
        if(target){
          const allowedList=proof.status==='moved'?proof.destinationListId:proof.status==='merged'?proof.targetListId:
            itemGone?op.remoteListId:undefined
          if(target.ownerId!==accountId||target.id!==allowedList||!destination?.metadata||
            destination.cloudRevision!==target.revision||destination.pendingMetadata?.length||blocked(destination.localListId)||op.kind==='cloud-delete')
            throw new Error('Список для восстановления изменился или недоступен.')
          const item={...(old.following?.item??op.item),listId:destination.localListId,id:crypto.randomUUID(),createdAt:Date.now()}
          const existing=(await items.index('byAccount').getAll(accountId)).filter(row=>row.key!==itemKey).map(row=>row.item)
          // Only a freshly reviewed, version-matched purchase in this exact
          // destination can satisfy the late intention without a new add.
          // A different purchase with the same name follows the existing
          // ordinary name-conflict path (two confirmed positions), not a suffix.
          let equivalent=false
          if(recoveryMatches!==undefined){
            equivalent=await hasEquivalentRecovery(item,target.id,existing,recoveryMatches,other,
              id=>versions.get(accountKey(accountId,id)))
          }else checkItemNames(existing,[item])
          if(!equivalent){
            replacement={kind:'cloud-add',operationId:crypto.randomUUID(),itemId:item.id,item,localListId:item.listId,
              remoteListId:target.id,...(recoveryMatches!==undefined?{recoverEquivalent:true as const}:{})}
            await items.add({key:accountKey(accountId,item.id),accountId,item})
            await queue.add({key:accountKey(accountId,replacement.operationId),accountId,operation:replacement,neverDispatched:true})
          }
        }
        await items.delete(itemKey)
        if(itemGone)await versions.put({key:itemKey,accountId,itemId:op.itemId,remoteListId:op.remoteListId,version:proof.version})
        await queue.delete(old.key)
        if(!isActive())throw new Error('Аккаунт изменился.')
        await markListsChanged(tx.objectStore('localProfileRegistry'),{accountId})
        await tx.done
        listSyncLedger.discard(accountId,operationId,[op.itemId])
        if(replacement)listSyncLedger.queued(accountId,replacement.operationId,[replacement.localListId],'items',[replacement.itemId])
      }catch(error){try{tx.abort()}catch{}await tx.done.catch(()=>{});throw error}
    },
    async readItemDeletionConflicts(accountId: string): Promise<ItemDeletionConflict[]> {
      const rows = await (await database).getAllFromIndex('accountOperations', 'byAccount', accountId)
      return rows.flatMap(row => row.conflict ? [row.conflict] : [])
    },
    async reconcileRejectedEdit(
      accountId: string, operation: CloudPendingOperation,
      decision: { conflict: ItemDeletionConflict } | { defer: true; lateReview?:RemovalEvidence } | {
        serverVersion: number; serverItem?: Item; replacement?: CloudPendingOperation; fieldChangedAt?: EditTimes;
        lateResolution?:Extract<RemovalEvidence,{status:'archived'|'deleted'}>
        lateMatches?:{revision:number;items:readonly RemoteItem[];isActive:()=>boolean}
      },
    ): Promise<void> {
      const tx = (await database).transaction(['accountDeletions', 'accountOperations', 'accountItems', 'accountItemVersions', 'accountListMappings'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      try {
        const queue = tx.objectStore('accountOperations')
        const key = accountKey(accountId, operation.operationId)
        const current = await queue.get(key)
        const mapping = await tx.objectStore('accountListMappings').get(accountKey(accountId, operation.localListId))
        if (!current || JSON.stringify(current.operation) !== JSON.stringify(operation) ||
            mapping?.remoteListId !== operation.remoteListId ||
            (current.conflict && 'serverVersion' in decision && current.conflict.remoteVersion !== decision.serverVersion))
          throw new Error('Cloud item changed during reconciliation')
        if (current.cancellationId) {
          await tx.done
          listSyncLedger.queued(accountId, operation.operationId, [operation.localListId], 'items', [operation.itemId])
          return
        }
        // A proven removal conflict cannot be dismissed by the legacy
        // tombstone-only resolver. Compare the exact evidence and keep the
        // original intent if the proposed replacement collides.
        if(current.lateReview&&!('defer' in decision))throw new Error('Требуется явная сверка судьбы товара.')
        if(current.conflict?.lateRemoval&&(!('serverVersion' in decision)||
          stableIntentJson(current.conflict.lateRemoval)!==stableIntentJson(decision.lateResolution)))
          throw new Error('Требуется подтверждение судьбы товара.')
        if('serverVersion' in decision&&decision.lateResolution){
          const proof=decision.lateResolution
          if(proof.listId!==operation.remoteListId||proof.itemId!==operation.itemId||proof.version!==decision.serverVersion||
            proof.version<= (operation.kind==='cloud-add'?0:operation.expectedVersion)||decision.serverItem||
            (proof.status!=='archived'&&proof.status!=='deleted')||
            (!current.conflict&&operation.kind!=='cloud-delete')||
            (decision.replacement&&(decision.replacement.kind!=='cloud-add'||!current.conflict||
              decision.replacement.itemId===operation.itemId||decision.replacement.operationId===operation.operationId||
              decision.replacement.remoteListId!==operation.remoteListId||decision.replacement.localListId!==operation.localListId||
              decision.replacement.item.id!==decision.replacement.itemId||
              !sameItemSnapshot({...current.conflict.item,id:decision.replacement.itemId,name:decision.replacement.item.name,
                createdAt:decision.replacement.item.createdAt},decision.replacement.item))))
            throw new Error('Invalid late removal resolution')
          if(decision.replacement?.kind==='cloud-add'){
            const replacement=decision.replacement,rows=await tx.objectStore('accountItems').index('byAccount').getAll(accountId)
            if(!mapping?.metadata||await queue.get(accountKey(accountId,replacement.operationId))||
              await tx.objectStore('accountItemVersions').get(accountKey(accountId,replacement.itemId))||
              rows.some(r=>r.item.id===replacement.itemId))throw new Error('Invalid independent purchase')
            const existing=rows.filter(r=>r.item.id!==operation.itemId).map(r=>r.item)
            if(decision.lateMatches){
              const {revision,items,isActive}=decision.lateMatches
              if(!isActive()||mapping.cloudRevision!==revision||mapping.pendingMetadata?.length)
                throw new Error('Список для восстановления изменился или недоступен.')
              const pending=await queue.index('byAccount').getAll(accountId)
              const versions=tx.objectStore('accountItemVersions')
              if(await hasEquivalentRecovery(replacement.item,operation.remoteListId,existing,items,pending,
                id=>versions.get(accountKey(accountId,id))))decision={...decision,replacement:undefined}
            }else checkItemNames(existing,[replacement.item])
          }
        }
        if ('conflict' in decision) {
          await queue.put({ ...current, conflict: current.following && !current.conflict && decision.conflict.deleted === 'cloud'
            ? { ...decision.conflict, item: current.following.item } : decision.conflict })
        } else if ('defer' in decision) {
          await queue.put({ ...current, deferred: true,...(decision.lateReview?{lateReview:decision.lateReview}:{}) })
        } else {
          const { serverVersion, serverItem } = decision
          let replacement = decision.replacement
          // The rejected immutable head did not apply. Rebase the full latest
          // intention with per-field timestamps against the actual server item.
          if (current.following && !current.conflict) {
            if (operation.kind !== 'cloud-update' || !operation.base || !operation.editTimes || !serverItem || !decision.fieldChangedAt)
              throw new Error('Missing evidence for successor reconciliation')
            const times = { ...operation.editTimes, ...current.following.editTimes }
            const item = mergeItemEdit(operation.base, current.following.item, serverItem, times, decision.fieldChangedAt)
            replacement = sameItemSnapshot(item, serverItem) ? undefined : {
              ...operation, operationId: current.following.operationId, expectedVersion: serverVersion,
              base: serverItem, item, editTimes: times,
            }
            decision = { ...decision, replacement }
          }
          const itemKey = accountKey(accountId, operation.itemId)
          const versions = tx.objectStore('accountItemVersions')
          const known = await versions.get(itemKey)
          if (known && (known.remoteListId !== operation.remoteListId || known.version > serverVersion))
            throw new Error('Cloud item version changed during reconciliation')
          await versions.put({ key: itemKey, accountId, itemId: operation.itemId, remoteListId: operation.remoteListId, version: serverVersion })
          const items = tx.objectStore('accountItems')
          if (serverItem && !replacement) await items.put({ key: itemKey, accountId, item: serverItem })
          else await items.delete(itemKey)
          if (replacement) {
            await queue.add({ key: accountKey(accountId, replacement.operationId), accountId, operation: replacement, neverDispatched: true })
            if (replacement.kind !== 'cloud-delete') await items.put({
              key: accountKey(accountId, replacement.itemId), accountId, item: replacement.item,
            })
          }
          if(decision.lateMatches&&!decision.lateMatches.isActive())throw new Error('Аккаунт изменился.')
          await queue.delete(key)
        }
        await tx.done
        if ('serverVersion' in decision && !decision.replacement) listSyncLedger.confirm(accountId, operation.operationId, [operation.localListId], Date.now(), 'items', [operation.itemId])
        else { listSyncLedger.cancel(accountId, operation.operationId); listSyncLedger.changed() }
      } catch (error) {
        try { tx.abort() } catch { /* already closed */ }
        await tx.done.catch(() => {})
        throw error
      }
    },
    /** Freeze the payload before the first request, including retries after a restart. */
    async claimAccountPending(accountId: string, operationId: string): Promise<PendingItemOperation> {
      const key = accountKey(accountId, operationId)
      const tx = (await database).transaction('accountOperations', 'readwrite')
      const row = await tx.store.get(key)
      if (!row || row.sc||scMode||row.cancellationId||row.conflict||row.deferred||
        row.operation.kind==='cloud-add'&&row.operation.afterListAdoption&&row.neverDispatched===true&&
        waitsForAdoptionDependencies(row,await tx.store.index('byAccount').getAll(accountId))) {
        await tx.done
        throw new PendingOperationMissingError()
      }
      if (row.neverDispatched || row.syncError) await tx.store.put({ ...row, neverDispatched: false, syncError: false })
      await tx.done
      return row.operation
    },

    /**
     * Roll back only a versioned item change which has never been claimed.
     * The queue, item and version checks share one IndexedDB transaction with
     * claimAccountPending's accountOperations store. Unknown server outcomes
     * deliberately remain queued; this method must never be used for them.
     */
    async cancelUnsentAccountItemEdit(accountId: string, operationId: string, itemId: string):
      Promise<'cancelled' | 'missing' | 'requires-reconciliation' | 'changed'> {
      const key = accountKey(accountId, operationId)
      const itemKey = accountKey(accountId, itemId)
      const tx = (await database).transaction(['accountDeletions', 'accountOperations', 'accountItems',
        'accountItemVersions', 'accountListMappings', 'accountCompletionRequests', 'accountCompletions',
        'localProfileRegistry'], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
        const queue = tx.objectStore('accountOperations')
        const row = await queue.get(key)
        if (!row) { await done; return 'missing' }
        const op = row.operation
        if ((op.kind !== 'cloud-add' && op.kind !== 'cloud-update' && op.kind !== 'cloud-delete') ||
            op.itemId !== itemId || row.accountId !== accountId ||
            (op.kind !== 'cloud-delete' && (op.item.id !== itemId || op.item.listId !== op.localListId))) {
          await done; return 'changed'
        }
        if(row.sc){
          if(row.sc.importId||row.sc.claimed||row.sc.rejected||!row.neverDispatched){await done;return 'changed'}
          const other=(await queue.index('byAccount').getAll(accountId)).some(r=>r.key!==key&&r.sc?.wire.item_id===itemId&&r.sc.sequence>row.sc!.sequence)
          const items=tx.objectStore('accountItems'),current=(await items.get(itemKey))?.item
          const mapping=await tx.objectStore('accountListMappings').get(accountKey(accountId,op.localListId))
          if(other||mapping?.scTerminal||(await tx.objectStore('accountItemVersions').get(itemKey))?.scTerminal||(await tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId)).some(r=>r.remoteListId===op.remoteListId)||
            (await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)).some(r=>r.intent.remoteListId===op.remoteListId)||
            (op.kind==='cloud-delete'?!!current:!current||!sameItemSnapshot(current,op.item))){await done;return 'changed'}
          if(op.kind==='cloud-add')await items.delete(itemKey)
          else{
            if(!op.base||hasItemName((await items.index('byAccount').getAll(accountId)).map(r=>r.item),op.localListId,op.base.name,op.base.id)){
              await done;return 'changed'
            }
            await items.put({key:itemKey,accountId,item:op.base})
          }
          await queue.delete(key)
          await markListsChanged(tx.objectStore('localProfileRegistry'),{accountId})
          await done
          listSyncLedger.discard(accountId,operationId,[itemId])
          return 'cancelled'
        }
        if(scMode){await done;return 'changed'}
        if(row.lateReview){await done;return 'changed'}
        if (!row.neverDispatched || row.conflict || row.deferred || row.cancellationId) {
          await done; return 'requires-reconciliation'
        }
        const mapping = await tx.objectStore('accountListMappings').get(accountKey(accountId, op.localListId))
        const mappings = await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)
        const request = await tx.objectStore('accountCompletionRequests').get(accountKey(accountId, op.remoteListId))
        const completions = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
        const other = (await queue.index('byAccount').getAll(accountId)).some(entry =>
          entry.key !== key && (entry.operation.kind === 'upsert' ? entry.operation.item.id : entry.operation.itemId) === itemId)
        const items = tx.objectStore('accountItems')
        const current = await items.get(itemKey)
        const version = await tx.objectStore('accountItemVersions').get(itemKey)
        if (!mapping || mapping.remoteListId !== op.remoteListId ||
            mappings.some(entry => mergeTouches(entry.pendingMerge, op.localListId)) ||
            request || completions.some(entry => entry.intent.remoteListId === op.remoteListId) || other ||
            (op.kind === 'cloud-delete' ? !!current :
              !current || !sameItemSnapshot(current.item, op.item) || current.item.createdAt !== op.item.createdAt)) {
          await done; return 'changed'
        }
        if (op.kind === 'cloud-add') {
          if (version) { await done; return 'requires-reconciliation' }
          await items.delete(itemKey)
        } else {
          const before = op.base
          if (!before || before.id !== itemId || before.listId !== op.localListId ||
              (op.kind !== 'cloud-delete' && before.createdAt !== current?.item.createdAt) || !version ||
              version.remoteListId !== op.remoteListId || version.version !== op.expectedVersion) {
            await done; return 'requires-reconciliation'
          }
          if (hasItemName((await items.index('byAccount').getAll(accountId)).map(entry => entry.item),
              before.listId, before.name, before.id)) {
            await done; return 'changed'
          }
          await items.put({ key: itemKey, accountId, item: before })
        }
        await queue.delete(key)
        await markListsChanged(tx.objectStore('localProfileRegistry'), { accountId })
        await done
        listSyncLedger.discard(accountId, operationId, [itemId])
        return 'cancelled'
      } catch (error) {
        try { tx.abort() } catch { /* already closed */ }
        await done.catch(() => {})
        throw error
      }
    },

    /** Mark an uncertain cancellation durably. The original operation stays
     * immutable and cannot be claimed again by the regular sender. */
    async requestAccountItemCancellation(accountId: string, operationId: string, itemId: string):
      Promise<'queued' | 'missing' | 'changed'> {
      const key = accountKey(accountId, operationId)
      const tx = (await database).transaction(['accountDeletions','accountOperations','accountItems',
        'accountListMappings','accountCompletions','accountCompletionRequests'], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
        const queue = tx.objectStore('accountOperations')
        const row = await queue.get(key)
        if (!row) { await done; return 'missing' }
        if(scMode||row.sc){await done;return 'changed'}
        const op = row.operation
        if ((op.kind !== 'cloud-add' && op.kind !== 'cloud-update' && op.kind !== 'cloud-delete') || op.itemId !== itemId ||
            row.accountId !== accountId ||
            (op.kind !== 'cloud-delete' && (op.item.id !== itemId || op.item.listId !== op.localListId)) ||
            (op.kind !== 'cloud-add' && (!op.base || op.base.id !== itemId || op.base.listId !== op.localListId)) ||
            row.lateReview || row.conflict || (op.kind === 'cloud-delete' && row.deferred) ||
            (op.kind === 'cloud-add' && op.recoverEquivalent)) { await done; return 'changed' }
        const mapping = await tx.objectStore('accountListMappings').get(accountKey(accountId, op.localListId))
        const mappings = await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)
        const request = await tx.objectStore('accountCompletionRequests').get(accountKey(accountId,op.remoteListId))
        const completions = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
        const current = await tx.objectStore('accountItems').get(accountKey(accountId,itemId))
        const other = (await queue.index('byAccount').getAll(accountId)).some(entry =>
          entry.key !== key && (entry.operation.kind === 'upsert' ? entry.operation.item.id : entry.operation.itemId) === itemId)
        if (!mapping || mapping.remoteListId !== op.remoteListId ||
            (op.kind === 'cloud-delete' ? !!current : !current || !sameItemSnapshot(current.item,row.following?.item ?? op.item)) || other || request ||
            mappings.some(entry => mergeTouches(entry.pendingMerge,op.localListId)) ||
            completions.some(entry => entry.intent.remoteListId === op.remoteListId)) {
          await done; return 'changed'
        }
        if (!row.cancellationId) await queue.put({ ...row, cancellationId: crypto.randomUUID(),
          neverDispatched: false, syncError: false, deferred: false })
        await done
        listSyncLedger.queued(accountId, operationId, [op.localListId], 'items', [itemId])
        return 'queued'
      } catch (error) { try { tx.abort() } catch {} await done.catch(() => {}); throw error }
    },
    async readAccountItemCancellations(accountId: string): Promise<ItemCancellation[]> {
      const rows = await (await database).getAllFromIndex('accountOperations','byAccount',accountId)
      return rows.flatMap(row => row.cancellationId && !row.conflict &&
        (row.operation.kind === 'cloud-add' || row.operation.kind === 'cloud-update' || row.operation.kind === 'cloud-delete')
        ? [{ operation: row.operation, cancellationId: row.cancellationId }] : [])
    },
    async markAccountItemSyncFailed(accountId: string, operationId: string, cancellationId?: string): Promise<void> {
      const tx = (await database).transaction('accountOperations','readwrite')
      const row = await tx.store.get(accountKey(accountId,operationId))
      if (row && row.cancellationId === cancellationId) await tx.store.put({ ...row, syncError: true })
      await tx.done
      if (row && row.cancellationId === cancellationId) listSyncLedger.fail(accountId,operationId)
    },
    async beginAccountItemCancellation(accountId: string, cancellation: ItemCancellation): Promise<boolean> {
      const op = cancellation.operation
      const tx = (await database).transaction(['accountDeletions','accountOperations'],'readwrite')
      const deleted = await tx.objectStore('accountDeletions').get(accountId)
      const queue = tx.objectStore('accountOperations')
      const row = await queue.get(accountKey(accountId,op.operationId))
      const active = !deleted && !!row && row.cancellationId === cancellation.cancellationId &&
        JSON.stringify(row.operation) === JSON.stringify(op)
      if (active && row?.syncError) await queue.put({ ...row, syncError: false })
      await tx.done
      if (active) listSyncLedger.begin(accountId,op.operationId,[op.localListId],'items',true,undefined,[op.itemId])
      return active
    },
    async commitAccountItemCancellation(accountId: string, cancellation: ItemCancellation, receipt: ItemCancellationReceipt): Promise<void> {
      const op = cancellation.operation
      if (receipt.operationId !== op.operationId || receipt.cancellationId !== cancellation.cancellationId ||
          receipt.remoteListId !== op.remoteListId || receipt.itemId !== op.itemId ||
          !['cancelled','superseded'].includes(receipt.status) ||
          (receipt.version !== null && (!Number.isSafeInteger(receipt.version) || receipt.version < 1)) ||
          (receipt.item && (receipt.version === null || receipt.item.id !== op.itemId || receipt.item.listId !== op.localListId)))
        throw new Error('Invalid item cancellation receipt')
      const key = accountKey(accountId,op.operationId), itemKey = accountKey(accountId,op.itemId)
      const tx = (await database).transaction(['accountDeletions','accountOperations','accountItems','accountItemVersions',
        'accountListMappings','accountSyncEvents','localProfileRegistry'],'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
        const queue = tx.objectStore('accountOperations')
        const row = await queue.get(key)
        const mapping = await tx.objectStore('accountListMappings').get(accountKey(accountId,op.localListId))
        const versions = tx.objectStore('accountItemVersions')
        const known = await versions.get(itemKey)
        if (!row || row.cancellationId !== cancellation.cancellationId ||
            JSON.stringify(row.operation) !== JSON.stringify(op) || mapping?.remoteListId !== op.remoteListId ||
            (known && (known.remoteListId !== op.remoteListId || receipt.version === null || known.version > receipt.version)))
          throw new Error('Cancellation receipt does not match pending item/version')
        const other = (await queue.index('byAccount').getAll(accountId)).some(entry =>
          entry.key !== key && (entry.operation.kind === 'upsert' ? entry.operation.item.id : entry.operation.itemId) === op.itemId)
        if (other) throw new Error('A newer local operation exists')
        const items = tx.objectStore('accountItems')
        if (receipt.item) await items.put({ key: itemKey, accountId, item: receipt.item })
        else await items.delete(itemKey)
        if (receipt.version !== null) await versions.put({ key: itemKey, accountId, itemId: op.itemId,
          remoteListId: op.remoteListId, version: receipt.version })
        const semantic = tx.objectStore('accountSyncEvents')
        await semantic.put(rememberOwnOperation(await semantic.get(accountId) ?? newSemanticState(accountId), cancellation.cancellationId))
        await queue.delete(key)
        await markListsChanged(tx.objectStore('localProfileRegistry'),{accountId})
        await done
        listSyncLedger.discard(accountId,op.operationId,[op.itemId])
        if (receipt.status === 'superseded') listSyncLedger.notifyCancellation(accountId,
          op.kind === 'cloud-delete' ? 'Отмена удаления не выполнена: товар уже удалён или изменился. Загружено актуальное состояние.' :
          'Отмена не выполнена: товар уже изменён на другом устройстве. Загружено актуальное состояние.')
      } catch (error) { try { tx.abort() } catch {} await done.catch(() => {}); throw error }
    },
    async acknowledgeAccountPending(accountId: string, operationId: string): Promise<void> {
      await (await database).delete('accountOperations', accountKey(accountId, operationId))
    },
    /** Cheap local preflight before an origin RPC. The cache transaction
     * repeats these guards and validates the exact returned snapshot. */
    async canRefreshAccountListOrigins(accountId:string,localListIds:readonly string[]):Promise<boolean>{
      if(!localListIds.length||new Set(localListIds).size!==localListIds.length)return false
      const tx=(await database).transaction(['accountDeletions','accountListMappings','accountItemVersions',
        'accountOperations','accountCompletionRequests','accountCompletions'])
      const [deleted,rows,versions,operations,requests,completions]=await Promise.all([
        tx.objectStore('accountDeletions').get(accountId),
        tx.objectStore('accountListMappings').index('byAccount').getAll(accountId),
        tx.objectStore('accountItemVersions').index('byAccount').getAll(accountId),
        tx.objectStore('accountOperations').index('byAccount').getAll(accountId),
        tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId),
        tx.objectStore('accountCompletions').index('byAccount').getAll(accountId),
      ])
      await tx.done
      return !deleted&&localListIds.every(id=>{
        const row=rows.find(r=>r.localListId===id)
        return !!row?.metadata&&!hasOriginWork(row,rows,operations,versions,requests,completions)
      })
    },
    /** Persist only an origin that agrees with the already confirmed local
     * account snapshot. Pair capture commits both origins or neither.
     * No capture/refresh is permitted for a scope with pending work. */
    async cacheAccountListOrigins(accountId:string,origins:readonly ListOrigin[],isActive:()=>boolean=()=>true):Promise<boolean>{
      const copies=structuredClone(origins)
      if(!copies.length||copies.some(o=>o.ownerId!==accountId)||
        new Set(copies.map(o=>o.listId)).size!==copies.length||
        new Set(copies.map(o=>o.marker)).size!==copies.length)throw new Error('Invalid origin scope')
      const tx=(await database).transaction(['accountDeletions','accountListMappings','accountItems','accountItemVersions',
        'accountOperations','accountCompletionRequests','accountCompletions'],'readwrite')
      try{
        if(await tx.objectStore('accountDeletions').get(accountId))throw new Error('Account data was deleted')
        const mappings=tx.objectStore('accountListMappings')
        const [rows,items,versions,operations,requests,completions]=await Promise.all([
          mappings.index('byAccount').getAll(accountId),
          tx.objectStore('accountItems').index('byAccount').getAll(accountId),
          tx.objectStore('accountItemVersions').index('byAccount').getAll(accountId),
          tx.objectStore('accountOperations').index('byAccount').getAll(accountId),
          tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId),
          tx.objectStore('accountCompletions').index('byAccount').getAll(accountId),
        ])
        const updates:ScopedListMapping[]=[]
        for(const origin of copies){
          const row=rows.find(r=>r.remoteListId===origin.listId)
          // An acknowledged ordinary mutation can carry a newer list
          // revision than the last cached list-feed metadata. These steps
          // were validated when their receipts were committed; never use
          // prospective pending steps here. The exact local items below
          // must still match the fresh server snapshot.
          const confirmedRevision=row?.originSteps?.reduce((latest,step)=>Math.max(latest,step.listRevision),
            row.cloudRevision??-1)??row?.cloudRevision
          if(!row||!row.metadata||confirmedRevision!==origin.snapshot.revision||
            row.metadata.name!==origin.snapshot.name||row.metadata.kind!==origin.snapshot.kind||
            (row.metadata.symbol!==undefined&&row.metadata.symbol!==origin.snapshot.symbol)||
            hasOriginWork(row,rows,operations,versions,requests,completions)||
            (row.origin&&Date.parse(row.origin.issuedAt)>Date.parse(origin.issuedAt))){
            await tx.done;return false
          }
          const local=items.filter(r=>r.item.listId===row.localListId)
          const ids=new Set(origin.snapshot.items.map(i=>i.id))
          if(ids.size!==origin.snapshot.items.length||local.length!==ids.size||local.some(({item})=>{
            const remote=origin.snapshot.items.find(i=>i.id===item.id),version=versions.find(v=>v.itemId===item.id&&v.remoteListId===origin.listId)
            return !remote||!version||remote.version!==version.version||remote.name!==item.name||
              remote.purchased!==item.purchased||remote.quantity!==(item.quantity??null)||remote.unit!==(item.unit??null)||
              Date.parse(remote.createdAt)!==item.createdAt
          })){await tx.done;return false}
          updates.push({...row,origin,originSteps:[],cloudRevision:origin.snapshot.revision})
        }
        if(!isActive()){await tx.done;return false}
        for(const row of updates)await mappings.put(row)
        if(!isActive())throw new Error('Аккаунт изменился.')
        await tx.done;return true
      }catch(error){try{tx.abort()}catch{}await tx.done.catch(()=>{});throw error}
    },
    async readAccountListOrigin(accountId:string,localListId:string):Promise<ListOrigin|undefined>{
      const tx=(await database).transaction(['accountDeletions','accountListMappings'])
      const deleted=await tx.objectStore('accountDeletions').get(accountId)
      const row=deleted?undefined:await tx.objectStore('accountListMappings').get(accountKey(accountId,localListId))
      await tx.done
      return row?.origin?.ownerId===accountId&&row.origin.listId===row.remoteListId?row.origin:undefined
    },
    /** Read the original marker and its confirmed ordinary receipt chain.
     * Enqueue rechecks the exact projection in its own transaction. */
    async prepareSavedListIntent(accountId:string,localListId:string,nonce:string,mode:ListIntentMode,
      pair?:{targetLocalListId:string;choices:ReadonlyMap<string,MergeChoice>}):Promise<SavedListIntent>{
      const tx=(await database).transaction(['accountDeletions','accountListMappings','accountOperations','accountItemVersions','accountItems'])
      const deleted=await tx.objectStore('accountDeletions').get(accountId)
      const store=tx.objectStore('accountListMappings')
      const source=deleted?undefined:await store.get(accountKey(accountId,localListId))
      const target=deleted||!pair?undefined:await store.get(accountKey(accountId,pair.targetLocalListId))
      const [operations,versions,items]=await Promise.all([tx.objectStore('accountOperations').index('byAccount').getAll(accountId),
        tx.objectStore('accountItemVersions').index('byAccount').getAll(accountId),
        tx.objectStore('accountItems').index('byAccount').getAll(accountId)])
      await tx.done
      if(!source?.origin||source.origin.ownerId!==accountId||source.origin.listId!==source.remoteListId||
        source.pendingMetadata?.length||
        (pair&&(!target?.origin||target.origin.ownerId!==accountId||target.origin.listId!==target.remoteListId||target.pendingMetadata?.length)))
        throw new Error('Требуется сверка исходного снимка.')
      const sourceProjection=pendingOriginProjection(source,operations,versions)
      const targetProjection=target?pendingOriginProjection(target,operations,versions):undefined
      const saved=await makeSavedListIntent(source.origin,nonce,mode,pair&&target?.origin?
        {target:target.origin,choices:wireMergeChoices(pair.choices)}:undefined,
        {source:sourceProjection.steps,target:targetProjection?.steps})
      // An offline or dependent new action must not inherit a stale origin.
      // The enqueue transaction still checks the exact snapshot and marker
      // again; this early check allows the existing review-only fallback.
      if(!intentSnapshotMatches(saved,'source',source.metadata,items.map(r=>r.item).filter(i=>i.listId===source.localListId),
        sourceProjection.versions,source.remoteListId)||
        (target&&targetProjection&&!intentSnapshotMatches(saved,'target',target.metadata,
          items.map(r=>r.item).filter(i=>i.listId===target.localListId),targetProjection.versions,target.remoteListId)))
        throw new Error('Требуется сверка исходного снимка.')
      return saved
    },
    async readAccountListMappings(accountId: string): Promise<ScopedListMapping[]> {
      accountKey(accountId, 'check')
      return (await database).getAllFromIndex('accountListMappings', 'byAccount', accountId)
    },
    async readLocalListMerge(accountId: string, sourceId: string, targetId: string) {
      const tx = (await database).transaction(['accountListMappings', 'accountItems'])
      const [mappings, rows] = await Promise.all([
        tx.objectStore('accountListMappings').index('byAccount').getAll(accountId),
        tx.objectStore('accountItems').index('byAccount').getAll(accountId),
      ])
      await tx.done
      return mergeSnapshot(mappings, rows.map(row => row.item), sourceId, targetId)
    },
    async readQueuedListMerges(accountId: string) {
      const mappings = await (await database).getAllFromIndex('accountListMappings', 'byAccount', accountId)
      return mappings.flatMap(row => row.pendingMerge ? [row.pendingMerge] : [])
    },
    async queueLocalListMerge(accountId: string, expected: ListMergeSnapshot, choices: ReadonlyMap<string, MergeChoice>, operationId: string, saved?:SavedListIntent|'review') {
      // Crypto verification must finish before opening an IndexedDB transaction.
      const reviewOnly=saved==='review',prepared=saved&&saved!=='review'?saved:undefined
      const sourceScope=prepared?.payload.source as {list_id?:string}|undefined
      const targetScope=prepared?.payload.target as {list_id?:string}|undefined
      const v2=prepared?await initialListIntentQueue(prepared,accountId,operationId,sourceScope?.list_id??'','merge',targetScope?.list_id):undefined
      const tx = (await database).transaction(['accountDeletions', 'accountListMappings', 'accountItems', 'accountCompletions', 'accountCompletionRequests','accountItemVersions','accountOperations'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      try {
        const store = tx.objectStore('accountListMappings')
        const mappings = await store.index('byAccount').getAll(accountId)
        const sourceId = expected.source.id, targetId = expected.target.id
        const touched = (id: string) => id === sourceId || id === targetId
        const source = mappings.find(row => row.localListId === sourceId)
        const target = mappings.find(row => row.localListId === targetId)
        if (!source || !target) throw new ListMergeConflict()
        const requests = await tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId)
        const intents = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
        if (mappings.some(row => mergeTouches(row.pendingMerge, sourceId) || mergeTouches(row.pendingMerge, targetId)) ||
            [...requests, ...intents.map(row => row.intent)].some(row => touched(row.localListId)))
          throw new Error('Дождитесь завершения операции с одним из списков.')
        const rows = await tx.objectStore('accountItems').index('byAccount').getAll(accountId)
        const current = mergeSnapshot(mappings, rows.map(row => row.item), sourceId, targetId)
        if (!sameMergeSnapshot(expected, current)) throw new ListMergeConflict()
        const pending=saved?await tx.objectStore('accountOperations').index('byAccount').getAll(accountId):[]
        if(pending.some(({operation})=>operation.kind==='cloud-add'&&operation.recoverEquivalent&&touched(operation.localListId)))
          throw new Error('Дождитесь подтверждения восстановления покупки.')
        if(v2){
          const versions=await tx.objectStore('accountItemVersions').index('byAccount').getAll(accountId)
          const sourceProjection=pendingOriginProjection(source,pending,versions)
          const targetProjection=pendingOriginProjection(target,pending,versions)
          if(source.pendingMetadata?.length||target.pendingMetadata?.length)throw new ListMergeConflict()
          const projected=projectListMetadata(mappings)
          if(source.remoteListId!==sourceScope?.list_id||target.remoteListId!==targetScope?.list_id||
            source.origin?.marker!==v2.saved.identity.marker||
            target.origin?.marker!==(v2.saved.payload.target as {marker:string}).marker||
            !exactDependencyScopes(v2.saved,[source.remoteListId,target.remoteListId])||
            !matchesOriginProjection(v2.saved,'source',source,sourceProjection.steps)||!matchesOriginProjection(v2.saved,'target',target,targetProjection.steps)||
            !intentSnapshotMatches(v2.saved,'source',projected.get(sourceId),current.items.filter(i=>i.listId===sourceId),sourceProjection.versions,source.remoteListId)||
            !intentSnapshotMatches(v2.saved,'target',projected.get(targetId),current.items.filter(i=>i.listId===targetId),targetProjection.versions,target.remoteListId)||
            stableIntentJson(v2.saved.payload.merge_choices)!==stableIntentJson(wireMergeChoices(choices)))throw new ListMergeConflict()
        }
        const bind = ({ localListId, remoteListId }: ScopedListMapping) => ({ localListId, remoteListId })
        await store.put({ ...source, pendingMerge: {
          operationId, expected: current, result: planListMerge(current, choices),...(v2?{v2}:{}),...(reviewOnly?{reviewOnly:true as const}:{}),
          source: bind(source), target: bind(target), choices: [...choices],
        } })
        await tx.done
      } catch (error) {
        try { tx.abort() } catch { /* closed */ }
        await tx.done.catch(() => {})
        throw error
      }
    },
    async prepareQueuedListMerge(accountId: string, merge: QueuedListMerge, revisions: NonNullable<QueuedListMerge['revisions']>) {
      const tx = (await database).transaction('accountListMappings', 'readwrite')
      const source = await tx.store.get(accountKey(accountId, merge.source.localListId))
      const pending = source?.pendingMerge
      if (!source || pending?.operationId !== merge.operationId) { await tx.done; return undefined }
      if(pending.v2||pending.reviewOnly){await tx.done;throw new Error('V2 list intent cannot use legacy merge')}
      const prepared = pending.revisions ? pending : { ...pending, revisions }
      if (!pending.revisions) await tx.store.put({ ...source, pendingMerge: prepared })
      await tx.done
      return prepared
    },
    async finishQueuedListMerge(accountId: string, merge: QueuedListMerge, confirmed?: { item: Item; version: number }[]) {
      const tx = (await database).transaction(['accountDeletions', 'accountSyncEvents', 'accountListMappings', 'accountItems', 'accountItemVersions', 'localProfileRegistry'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      try {
        const mappings = tx.objectStore('accountListMappings')
        const source = await mappings.get(accountKey(accountId, merge.source.localListId))
        if (source?.pendingMerge?.operationId !== merge.operationId) { await tx.done; return }
        if(source.pendingMerge.v2||source.pendingMerge.reviewOnly)throw new Error('V2 list intent cannot use legacy merge')
        if (!confirmed) {
          const { pendingMerge: _pending, ...rest } = source
          await mappings.put(rest)
        } else {
          const target = await mappings.get(accountKey(accountId, merge.target.localListId))
          if (target?.remoteListId !== merge.target.remoteListId) throw new ListMergeConflict()
          const items = tx.objectStore('accountItems')
          const versions = tx.objectStore('accountItemVersions')
          const rows = await items.index('byAccount').getAll(accountId)
          for (const row of rows) {
            if (!mergeTouches(merge, row.item.listId)) continue
            await items.delete(row.key)
            // Keep the last known version for removed target IDs. A pull
            // started before the merge must not import those rows again.
            if (row.item.listId === merge.source.localListId) await versions.delete(row.key)
          }
          for (const { item, version } of confirmed) {
            const key = accountKey(accountId, item.id)
            await items.put({ key, accountId, item })
            await versions.put({ key, accountId, itemId: item.id, remoteListId: target.remoteListId, version })
          }
          await mappings.delete(source.key)
          const semantic = tx.objectStore('accountSyncEvents')
          await semantic.put(rememberOwnOperation(await semantic.get(accountId) ?? newSemanticState(accountId), merge.operationId))
          await markListsChanged(tx.objectStore('localProfileRegistry'), { accountId })
        }
        await tx.done
      } catch (error) {
        try { tx.abort() } catch { /* closed */ }
        await tx.done.catch(() => {})
        throw error
      }
    },
    async readLocalListMappings(accountId: string) {
      const mappings = await (await database).getAllFromIndex('accountListMappings', 'byAccount', accountId)
      const projected = projectListMetadata(mappings)
      return mappings.map(row => ({ ...row, metadata: projected.get(row.localListId) }))
    },
    async queueAccountListSort(accountId: string, id: string, mode: ItemSort): Promise<boolean> {
      if (!isItemSort(mode)) throw new Error('Invalid list sort preference')
      const tx = (await database).transaction(['accountDeletions','accountDraftLists','accountListMappings'], 'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
        const key = accountKey(accountId,id)
        const drafts = tx.objectStore('accountDraftLists')
        const mappings = tx.objectStore('accountListMappings')
        const draft = await drafts.get(key)
        const choice = { operationId: crypto.randomUUID(), mode, queuedAt: Date.now() }
        if (draft) {
          if ((draft.sortChoice?.mode ?? 'recent') === mode) { await done; return false }
          // Independent of the immutable create payload, even after dispatch.
          await drafts.put({ ...draft, sortChoice: choice })
        } else {
          const row = await mappings.get(key)
          if (!row?.metadata) throw new Error('List unavailable')
          if ((row.pendingSort?.at(-1)?.mode ?? row.metadata.sortMode ?? 'recent') === mode) { await done; return false }
          await mappings.put({ ...row, pendingSort: [...(row.pendingSort ?? []), choice] })
        }
        await done
        return true
      } catch (error) {
        try { tx.abort() } catch { /* closed */ }
        await done.catch(() => {})
        throw error
      }
    },
    async readPendingAccountListSorts(accountId: string): Promise<BoundListSortOperation[]> {
      const rows = await (await database).getAllFromIndex('accountListMappings','byAccount',accountId)
      return rows.flatMap(row => (row.pendingSort ?? []).map(op => ({ ...op, localListId: row.localListId, remoteListId: row.remoteListId })))
    },
    async finishAccountListSort(accountId: string, op: BoundListSortOperation, confirmed?: ListSortPreference): Promise<boolean> {
      if (confirmed && confirmed.sortMode !== op.mode) throw new Error('Invalid sort confirmation')
      const tx = (await database).transaction(['accountDeletions','accountListMappings'],'readwrite')
      const done = tx.done
      void done.catch(() => {})
      try {
        if (await tx.objectStore('accountDeletions').get(accountId)) { await done; return false }
        const mappings = tx.objectStore('accountListMappings')
        const row = await mappings.get(accountKey(accountId,op.localListId))
        if (!row || row.remoteListId !== op.remoteListId || !row.pendingSort?.some(saved => saved.operationId === op.operationId && saved.mode === op.mode)) {
          await done
          return false
        }
        await mappings.put({ ...row, metadata: row.metadata && confirmed ? { ...row.metadata, ...mergeListSort(row.metadata,confirmed) } : row.metadata,
          pendingSort: row.pendingSort.filter(saved => saved.operationId !== op.operationId) })
        await done
        return true
      } catch (error) {
        try { tx.abort() } catch { /* closed */ }
        await done.catch(() => {})
        throw error
      }
    },
    async readLocalListChanges(accountId: string) {
      return orderedListChanges(await (await database).getAllFromIndex('accountListMappings', 'byAccount', accountId))
    },
    async readSyncableLocalListChanges(accountId:string){
      const rows=orderedListChanges(await (await database).getAllFromIndex('accountListMappings','byAccount',accountId))
      const blocked=new Set(rows.filter(row=>row.lateReview||row.metadataConflict).flatMap(row=>[row.remoteListId,...(row.targetId?[row.targetId]:[])]))
      if(scMode)throw new ScUpdateRequired()
      return rows.filter(row=>!row.sc&&!blocked.has(row.remoteListId)&&(!row.targetId||!blocked.has(row.targetId)))
    },
    async retainLateListChange(accountId:string,change:LocalListChange,evidence:RemovalEvidence):Promise<boolean>{
      if(evidence.listId!==change.remoteListId||evidence.itemId!==null||evidence.status==='active'&&!evidence.expired)
        throw new Error('Invalid late list evidence')
      const tx=(await database).transaction(['accountDeletions','accountListMappings'],'readwrite')
      try{
        if(await tx.objectStore('accountDeletions').get(accountId)){await tx.done;return false}
        const mappings=tx.objectStore('accountListMappings'),mapping=await mappings.get(accountKey(accountId,change.localListId))
        const saved=mapping?.pendingMetadata?.find(row=>row.operationId===change.operationId)
        if(!mapping||mapping.remoteListId!==change.remoteListId||!saved||
          stableIntentJson(saved)!==stableIntentJson(change)){await tx.done;return false}
        await mappings.put({...mapping,pendingMetadata:mapping.pendingMetadata!.map(row=>row.operationId===change.operationId?
          {...row,lateReview:structuredClone(evidence)}:row)})
        await tx.done;listSyncLedger.fail(accountId,change.operationId);listSyncLedger.changed();return true
      }catch(error){try{tx.abort()}catch{}await tx.done.catch(()=>{});throw error}
    },
    async reconcileLateListReview(accountId:string,change:LocalListChange,proof:RemovalEvidence,restore:boolean,
      isActive:()=>boolean){
      if((proof.status!=='deleted'&&proof.status!=='merged')||proof.listId!==change.remoteListId||proof.itemId!==null)
        throw new Error('Судьба исходного списка ещё не подтверждена.')
      const tx=(await database).transaction(['accountDeletions','accountListMappings','accountDraftLists',
        'accountCompletionRequests','accountCompletions','localProfileRegistry'],'readwrite')
      try{
        if(!isActive()||await tx.objectStore('accountDeletions').get(accountId))throw new Error('Аккаунт изменился.')
        const mappings=tx.objectStore('accountListMappings'),rows=await mappings.index('byAccount').getAll(accountId)
        const row=rows.find(row=>row.localListId===change.localListId&&row.remoteListId===change.remoteListId)
        const stored=row?.pendingMetadata?.find(op=>op.operationId===change.operationId)
        if(!row||!stored?.lateReview||stableIntentJson(stored)!==stableIntentJson(change)||
          (row.cloudRevision??0)>proof.version||rows.some(value=>mergeTouches(value.pendingMerge,row.localListId))||
          await tx.objectStore('accountCompletionRequests').get(accountKey(accountId,row.remoteListId))||
          (await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)).some(value=>value.intent.remoteListId===row.remoteListId))
          throw new Error('Операция со списком изменилась.')
        const registry=tx.objectStore('localProfileRegistry')
        if(restore){
          if(change.change.action==='reorder')throw new Error('Порядок исчезнувшего списка нельзя перенести.')
          if(!(await registry.get('device'))?.registry.profiles.some(profile=>profile.cloudAccountId===accountId))
            throw new Error('Локальная копия аккаунта недоступна.')
          const drafts=tx.objectStore('accountDraftLists')
          const id=crypto.randomUUID(),name=change.change.action==='rename'?change.change.name:change.before.name
          const kind=change.change.action==='kind'?change.change.kind:change.before.kind
          const active=rows.flatMap(value=>value!==row&&value.metadata?[{id:value.localListId,name:value.metadata.name}]:[])
          if(!cloudListEquivalenceEnabled())assertFreeListName([...active,...await drafts.index('byAccount').getAll(accountId)],id,name)
          await drafts.add({key:accountKey(accountId,id),accountId,id,name,kind,symbol:change.change.action==='symbol'?change.change.symbol:change.before.symbol??row.symbol??initialListSymbol(name),
            operationId:crypto.randomUUID(),createdAt:Date.now(),neverDispatched:true,...(cloudListSymbolsEnabled()?{symbolProtocol:true as const}:{})})
        }
        await mappings.put({...row,pendingMetadata:row.pendingMetadata!.filter(op=>op.operationId!==change.operationId)})
        if(!isActive())throw new Error('Аккаунт изменился.')
        await markListsChanged(registry,{accountId})
        await tx.done
        listSyncLedger.discard(accountId,change.operationId,[])
      }catch(error){try{tx.abort()}catch{}await tx.done.catch(()=>{});throw error}
    },
    async queueLocalListChange(accountId: string, id: string, action: 'rename' | 'kind' | 'reorder' | 'symbol', value: string) {
      const tx = (await database).transaction(['accountDeletions', 'accountListMappings', 'accountCompletionRequests', 'accountCompletions'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      try {
        const store = tx.objectStore('accountListMappings')
        const mappings = await store.index('byAccount').getAll(accountId)
        if (mappings.some(row => mergeTouches(row.pendingMerge, id) || (action === 'reorder' && mergeTouches(row.pendingMerge, value))))
          throw new Error('Объединение этих списков ожидает синхронизации.')
        const mapping = mappings.find(row => row.localListId === id)
        const projected = projectListMetadata(mappings)
        const before = projected.get(id)
        if (!mapping || !before) throw new Error('Локальная копия списка недоступна.')
        if(mappings.some(row=>row.pendingMetadata?.some(op=>op.lateReview&&
          (op.localListId===id||op.targetId===mapping.remoteListId||
            action==='reorder'&&(op.localListId===value||op.targetId===mappings.find(m=>m.localListId===value)?.remoteListId)))))
          throw new Error('Требуется явная сверка судьбы списка.')
        const requests = await tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId)
        const intents = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
        if ([...requests, ...intents.map(row => row.intent)].some(row => row.localListId === id || (action === 'reorder' && row.localListId === value)))
          throw new Error('Сначала дождитесь завершения операции со списком.')
        let change: CloudListChange
        let targetId: string | undefined
        if (action === 'rename') {
          const name = value.trim()
          if (!name || name.length > 120) throw new Error('Введите название списка от 1 до 120 символов.')
          assertFreeListName([...projected].map(([listId, row]) => ({ id: listId, name: row.name })), id, name)
          change = { action, name }
        } else if (action === 'kind') {
          if (value !== 'oneoff' && value !== 'permanent') throw new Error('Неизвестный тип списка.')
          change = { action, kind: value }
        } else if (action === 'symbol') {
          if (!isListSymbol(value)) throw new Error('Недопустимая пиктограмма списка.')
          // A pre-057 offline cache may lack the field. The initial value is
          // only a proposed baseline, not evidence; the sender must verify it.
          before.symbol ??= initialListSymbol(before.name)
          change = { action, symbol: value }
        } else {
          const target = projected.get(value)
          if (!target || before.position === target.position) throw new Error('Порядок списков изменился. Попробуйте ещё раз.')
          targetId = mappings.find(row => row.localListId === value)?.remoteListId
          change = { action, position: target.position }
        }
        const sequence = (orderedListChanges(mappings).at(-1)?.sequence ?? 0) + 1
        const operationId=crypto.randomUUID(),queuedAt=Date.now()
        if(scMode&&change.action!=='rename'&&change.action!=='symbol')throw new Error('Local-only list setting')
        const operation = { localListId: id, remoteListId: mapping.remoteListId, operationId,
          before, change, sequence, targetId, queuedAt,
          ...(scMode?{sc:scStored('list.update',operationId,mapping.remoteListId,
            change.action==='rename'?{name:change.name}:change.action==='symbol'?{symbol:change.symbol}:{},queuedAt,sequence)}:{}) }
        await store.put({ ...mapping, pendingMetadata: [...(mapping.pendingMetadata ?? []), operation] })
        await tx.done
      } catch (error) { try { tx.abort() } catch { /* already closed */ }; await tx.done.catch(() => {}); throw error }
    },
    async prepareLocalListChange(accountId: string, change: LocalListChange, before: CloudListMetadata) {
      const tx = (await database).transaction('accountListMappings', 'readwrite')
      const mapping = await tx.store.get(accountKey(accountId, change.localListId))
      const saved = mapping?.pendingMetadata?.find(row => row.operationId === change.operationId)
      if (!mapping || !saved ||saved.lateReview|| before.ownerId !== accountId || before.id !== change.remoteListId) {
        await tx.done
        throw new Error('Локальная операция со списком недоступна.')
      }
      if(saved.sc||scMode){await tx.done;throw new ScUpdateRequired()}
      if (!saved.prepared) {
        await tx.store.put({ ...mapping, pendingMetadata: mapping.pendingMetadata!.map(row =>
          row.operationId === saved.operationId ? { ...row, prepared: before } : row) })
      }
      await tx.done
      return saved.prepared ?? before
    },
    async updateLocalMetadataConflict(accountId:string,previous:LocalListChange,current:CloudListMetadata,
      action:'rebase'|'changed'|'occupied'|'discard'|'apply',isActive:()=>boolean):Promise<LocalListChange|undefined>{
      if(current.ownerId!==accountId||current.id!==previous.remoteListId||!isActive())return
      const tx=(await database).transaction(['accountDeletions','accountListMappings'],'readwrite')
      const store=tx.objectStore('accountListMappings')
      const mapping=await store.get(accountKey(accountId,previous.localListId))
      const saved=mapping?.pendingMetadata?.find(row=>row.operationId===previous.operationId)
      if(!isActive()||await tx.objectStore('accountDeletions').get(accountId)||!mapping||!saved||
        stableIntentJson(saved)!==stableIntentJson(previous)){
        await tx.done;return
      }
      const rebase=action==='rebase'||action==='apply'
      if(action==='rebase'&&(!saved.prepared||current.revision<=saved.prepared.revision||saved.change.action==='reorder')||
        (action==='discard'||action==='apply')&&!saved.metadataConflict){
        await tx.done;return
      }
      const {prepared,metadataConflict:_conflict,...rest}=saved
      const next:LocalListChange=rebase?{...rest,operationId:crypto.randomUUID(),before:current,
        ...(prepared?{rejectedAttempts:[...(saved.rejectedAttempts??[]),{operationId:saved.operationId,expectedRevision:prepared.revision}]}:{})}
        :action==='changed'||action==='occupied'?{...saved,metadataConflict:{current,reason:action}}:saved
      await store.put({...mapping,pendingMetadata:mapping.pendingMetadata!.flatMap(row=>row.operationId!==saved.operationId?
        [row]:action==='discard'?[]:[next])})
      if(!isActive()){tx.abort();await tx.done.catch(()=>{});return}
      await tx.done
      listSyncLedger.cancel(accountId,saved.operationId)
      listSyncLedger.changed()
      return next
    },
    async finishLocalListChange(accountId: string, change: LocalListChange) {
      const tx = (await database).transaction('accountListMappings', 'readwrite')
      const mapping = await tx.store.get(accountKey(accountId, change.localListId))
      if (mapping?.pendingMetadata) {
        if(mapping.pendingMetadata.some(row=>row.operationId===change.operationId&&row.lateReview)){
          await tx.done;throw new Error('Требуется явная сверка судьбы списка.')
        }
        await tx.store.put({ ...mapping, pendingMetadata: mapping.pendingMetadata.filter(row => row.operationId !== change.operationId) })
      }
      await tx.done
    },
    async cacheAccountListMetadata(accountId: string, rows: readonly {
      id: string; ownerId: string; name: string; kind: 'permanent' | 'oneoff'; position: number; revision?: number; updatedAt?: number; symbol?: string; sortMode?: ItemSort; sortRevision?: number
    }[], { partial = false } = {}): Promise<void> {
      if (rows.some(row => row.ownerId !== accountId)) throw new Error('Foreign list metadata')
      const byId = new Map(rows.map(row => [row.id, row]))
      const tx = (await database).transaction(['accountDeletions','accountListMappings','accountCompletionRequests'], 'readwrite')
      if(await tx.objectStore('accountDeletions').get(accountId)){await tx.done;return}
      const store=tx.objectStore('accountListMappings')
      const mappings=await store.index('byAccount').getAll(accountId)
      const blocked=new Set((await tx.objectStore('accountCompletionRequests').index('byAccount').getAll(accountId))
        .filter(row=>row.v2||row.reviewOnly).map(row=>row.remoteListId))
      for(const row of mappings)if(row.pendingMerge?.v2||row.pendingMerge?.reviewOnly){blocked.add(row.pendingMerge.source.remoteListId);blocked.add(row.pendingMerge.target.remoteListId)}
      for (const mapping of mappings) {
        if(blocked.has(mapping.remoteListId))continue
        const row = byId.get(mapping.remoteListId)
        if (row) {
          if (row.revision !== undefined && mapping.cloudRevision !== undefined && row.revision < mapping.cloudRevision) continue
          const { name, kind, position, updatedAt, symbol } = row
          await store.put({ ...mapping, metadata: { name, kind, position, ...(updatedAt !== undefined ? { updatedAt } : mapping.metadata?.updatedAt !== undefined ? { updatedAt: mapping.metadata.updatedAt } : {}),
            ...(symbol !== undefined ? {symbol} : mapping.metadata?.symbol !== undefined ? {symbol:mapping.metadata.symbol} : {}), ...mergeListSort(mapping.metadata, row) }, cloudRevision: row.revision ?? mapping.cloudRevision })
        } else if (!partial && mapping.metadata) {
          const { metadata: _metadata, ...withoutMetadata } = mapping
          await store.put(withoutMetadata)
        }
      }
      await tx.done
    },
    async setAccountListSymbol(accountId: string, localListId: string, remoteListId: string, symbol: string): Promise<void> {
      const key = accountKey(accountId, localListId)
      const tx = (await database).transaction('accountListMappings', 'readwrite')
      const row = await tx.store.get(key)
      if (!row || row.remoteListId !== remoteListId) {
        await tx.done
        throw new Error('Локальная копия списка ещё не готова.')
      }
      await tx.store.put({ ...row, symbol })
      await tx.done
    },
    async bindAccountList(accountId: string, localListId: string, remoteListId: string): Promise<void> {
      if (!localListId.trim() || !/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(remoteListId)) {
        throw new Error('Invalid list mapping')
      }
      const key = accountKey(accountId, localListId)
      const db = await database
      const tx = db.transaction(['accountDeletions', 'accountListMappings'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      const existing = await tx.objectStore('accountListMappings').get(key)
      if (existing && existing.remoteListId !== remoteListId) {
        await tx.done
        throw new Error('List mapping cannot be silently replaced')
      }
      if (!existing && (await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)).some(row => row.remoteListId === remoteListId)) {
        await tx.done
        throw new Error('Cloud list is already bound to another local ID')
      }
      if (!existing) await tx.objectStore('accountListMappings').add({ key, accountId, localListId, remoteListId })
      await tx.done
    },
    /** Persist an account edit and its cloud operation in one IndexedDB transaction. */
    async saveAccountItemsToSync(accountId: string, items: Item[], marksOnly = false, recovered?:AccountEditorDraft): Promise<void> {
      if(scMode)return this.saveScItemChanges(accountId,items,marksOnly,false,recovered)
      const listId = items[0]?.listId
      if (!listId || items.some(item => item.listId !== listId))
        throw new Error('Batch must belong to one list')
      const db = await database
      const tx = db.transaction(['accountDeletions', 'accountItems', 'accountOperations', 'accountListMappings', 'accountCompletions', 'accountCompletionRequests', 'accountDraftLists', 'accountItemVersions', 'localProfileRegistry','accountSyncEvents'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      try {
        const mapping = await tx.objectStore('accountListMappings').get(accountKey(accountId, listId))
        if ((await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId))
          .some(row => mergeTouches(row.pendingMerge, listId)))
          throw new Error('Объединение этих списков ожидает синхронизации.')
        const draft = !mapping && await tx.objectStore('accountDraftLists').get(accountKey(accountId, listId))
        if (!mapping && !draft) throw new Error('Missing verified list mapping')
        const remoteListId = mapping?.remoteListId ?? listId
        if(recovered){
          const states=tx.objectStore('accountSyncEvents'),state=await states.get(accountId)
          if(!state||!recovered.lost||marksOnly||items.length!==1||items[0].id===recovered.itemId||
            listId!==recovered.localListId||!mapping||!mapping.metadata||remoteListId!==recovered.listId||
            stableIntentJson(state.editorDraft)!==stableIntentJson(recovered)||
            await tx.objectStore('accountItems').get(accountKey(accountId,recovered.itemId)))
            throw new ItemSaveError('Исходный список недоступен или черновик уже изменился.')
          const {editorDraft:_draft,...rest}=state
          await states.put(rest)
        }
        const intents = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
        const request = await tx.objectStore('accountCompletionRequests').get(accountKey(accountId, remoteListId))
        if (request || intents.some(row => row.intent.remoteListId === remoteListId))
          throw new Error('Completion pending; list edits are temporarily locked')
        const itemStore = tx.objectStore('accountItems')
        if (!marksOnly) checkItemNames((await itemStore.index('byAccount').getAll(accountId)).map(row => row.item), items)
        if (draft) await tx.objectStore('accountDraftLists').put({ ...draft, updatedAt: Date.now() })
        const queuedItems: { operationId: string; itemId: string; claimed?: boolean }[] = []
        const operations = tx.objectStore('accountOperations')
        const pending = marksOnly ? await operations.index('byAccount').getAll(accountId) : []
        for (const item of items) {
          const key = accountKey(accountId, item.id)
          if (marksOnly) {
            const previous = (await itemStore.get(key))?.item
            if (!previous || previous.listId !== listId) throw new ItemSaveError('Список изменился. Повторите действие.')
            if (previous.purchased === item.purchased) continue
            const updated = { ...previous, purchased: item.purchased }
            if (mapping) {
              const rows = pending.filter(row => (row.operation.kind === 'upsert' ? row.operation.item.id : row.operation.itemId) === item.id)
              const row = rows.length === 1 ? rows[0] : undefined
              const version = await tx.objectStore('accountItemVersions').get(key)
              if (!version || version.remoteListId !== mapping.remoteListId)
                throw new ItemSaveError('Версия товара ещё не подтверждена. Дождитесь синхронизации.')
              if (rows.length) {
                if (!editableUpdate(row) || row.operation.remoteListId !== mapping.remoteListId ||
                    row.operation.localListId !== listId || row.operation.expectedVersion !== version.version ||
                    !sameItemSnapshot(previous, latestUpdate(row)))
                  throw new ItemSaveError('Изменение товара ещё синхронизируется. Дождитесь подтверждения или отмените его.')
                await operations.put(mergePendingUpdate(row, updated))
                queuedItems.push({ operationId: row.operation.operationId, itemId: item.id, claimed: !row.neverDispatched })
              } else {
                const operation: CloudPendingOperation = { kind: 'cloud-update', operationId: crypto.randomUUID(),
                  localListId: listId, remoteListId: mapping.remoteListId, itemId: item.id,
                  expectedVersion: version.version, item: updated, base: previous, editTimes: recordEditTimes(previous, updated) }
                await operations.add({ key: accountKey(accountId, operation.operationId), accountId, operation, queuedAt: Date.now(), neverDispatched: true })
                queuedItems.push({ operationId: operation.operationId, itemId: item.id })
              }
            }
            await itemStore.put({ key, accountId, item: updated })
            continue
          }
          await itemStore.add({ key, accountId, item })
          if (!mapping) continue
          const operation: CloudPendingOperation = {
            kind: 'cloud-add', operationId: crypto.randomUUID(), localListId: listId,
            remoteListId: mapping.remoteListId, itemId: item.id, item, preserveCreatedAt: true,
          }
          await tx.objectStore('accountOperations').add({ key: accountKey(accountId, operation.operationId), accountId, operation, queuedAt: Date.now(), neverDispatched: true })
          queuedItems.push({ operationId: operation.operationId, itemId: item.id })
        }
        await markListsChanged(tx.objectStore('localProfileRegistry'), { accountId })
        await tx.done
        for (const op of queuedItems) {
          if (op.claimed) listSyncLedger.changed()
          else listSyncLedger.queued(accountId, op.operationId, [listId], 'items', [op.itemId])
        }
      } catch (error) {
        try { tx.abort() } catch { /* closed */ }
        await tx.done.catch(() => {})
        throw error
      }
    },
    async saveAccountEdit(accountId: string, operation: CloudPendingOperation, editor?:AccountEditorDraft): Promise<void> {
      await writeAccountEdit(accountId, operation, false, editor)
    },
    async mergeUnsentAccountEdit(accountId: string, item: Item, remoteListId: string): Promise<boolean> {
      return writeAccountEdit(accountId, {
        kind: 'cloud-add', operationId: crypto.randomUUID(), itemId: item.id,
        localListId: item.listId, remoteListId, item,
      }, true)
    },
    async commitEquivalentAccountPurchase(accountId:string,operationId:string,receipt:EquivalentPurchaseReceipt,isActive:()=>boolean){
      const key=accountKey(accountId,operationId),itemKey=accountKey(accountId,receipt.itemId)
      const tx=(await database).transaction(['accountDeletions','accountOperations','accountItems','accountItemVersions',
        'accountListMappings','localProfileRegistry'],'readwrite')
      try{
        const queue=tx.objectStore('accountOperations'),items=tx.objectStore('accountItems')
        const [pending,current,version,deleted,others]=await Promise.all([
          queue.get(key),items.get(itemKey),tx.objectStore('accountItemVersions').get(itemKey),
          tx.objectStore('accountDeletions').get(accountId),queue.index('byAccount').getAll(accountId),
        ])
        const op=pending?.operation
        if (!isActive()||deleted||receipt.ownerId!==accountId||receipt.itemId===receipt.existingItemId||
          !pending||op?.kind!=='cloud-add'||!op.recoverEquivalent||pending.neverDispatched!==false||
          op.remoteListId!==receipt.listId||op.itemId!==receipt.itemId||pending.cancellationId||pending.conflict||
          pending.deferred||pending.following||version||!current||!sameItemSnapshot(current.item,op.item)||
          others.some(row=>row.key!==key&&(row.operation.kind==='upsert'?row.operation.item.id:row.operation.itemId)===receipt.itemId))
          throw new Error('Equivalent purchase does not match the claimed addition')
        const mapping=await tx.objectStore('accountListMappings').get(accountKey(accountId,op.localListId))
        if(mapping?.remoteListId!==receipt.listId)throw new Error('Equivalent purchase list mapping changed')

        // The change feed owns the other item. The historical receipt must
        // never overwrite a newer edit or resurrect a deleted item.
        await items.delete(itemKey)
        await queue.delete(key)
        await markListsChanged(tx.objectStore('localProfileRegistry'),{accountId})
        if(!isActive())throw new Error('Account changed during purchase reconciliation')
        await tx.done
        listSyncLedger.confirm(accountId,operationId,[op.localListId],Date.now(),'items',[op.itemId])
      }catch(error){try{tx.abort()}catch{}await tx.done.catch(()=>{});throw error}
    },
    /** Atomically record an acknowledged RPC receipt and remove its exact queued operation. */
    async commitAccountReceipt(accountId: string, operationId: string, remoteListId: string, itemId: string, version: number,listRevision?:number): Promise<void> {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(remoteListId) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(itemId) ||
          !Number.isSafeInteger(version) || version < 0) throw new Error('Invalid server receipt')
      const key = accountKey(accountId, operationId)
      const db = await database
      const tx = db.transaction(['accountDeletions', 'accountSyncEvents', 'accountOperations', 'accountItemVersions','accountListMappings'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      const pending = await tx.objectStore('accountOperations').get(key)
      if (!pending || pending.operation.kind === 'upsert' || pending.operation.kind === 'delete' ||
          pending.operation.itemId !== itemId || pending.operation.remoteListId !== remoteListId) {
        tx.abort()
        await tx.done.catch(() => {})
        throw new Error('Receipt does not match queued cloud operation')
      }
      const versions = tx.objectStore('accountItemVersions')
      const versionKey = accountKey(accountId, itemId)
      const previous = await versions.get(versionKey)
      if (previous && (previous.remoteListId !== remoteListId || version < previous.version)) {
        tx.abort()
        await tx.done.catch(() => {})
        throw new Error('Server version regression or list mismatch')
      }
      await versions.put({ key: versionKey, accountId, remoteListId, itemId, version })
      if (pending.cancellationId) {
        await tx.done
        listSyncLedger.queued(accountId, operationId, [pending.operation.localListId], 'items', [itemId])
        return
      }
      // Record the ordinary receipt before the queue head disappears.
      // An absent/inconsistent receipt or discontinuous chain invalidates
      // the unused origin rather than inventing evidence or rebasing it.
      const mappings=tx.objectStore('accountListMappings')
      const mapping=await mappings.get(accountKey(accountId,pending.operation.localListId))
      if(mapping?.origin&&mapping.remoteListId===remoteListId){
        const op=pending.operation
        const after=op.kind==='cloud-delete'?null:{version,name:op.item.name,purchased:op.item.purchased,
          quantity:op.item.quantity??null,unit:op.item.unit??null}
        const step:OriginItemStep={operationId,itemId,action:op.kind==='cloud-add'?'add':op.kind==='cloud-delete'?'delete':'update',
          beforeVersion:op.kind==='cloud-add'?null:op.expectedVersion,afterVersion:version,listRevision:listRevision??-1,after}
        try{
          if(pending.conflict||pending.deferred||pending.neverDispatched||
            mapping.origin.ownerId!==accountId||mapping.origin.listId!==remoteListId||
            (op.kind==='cloud-add'?previous!==undefined:previous?.version!==op.expectedVersion))throw new Error('Unconfirmed dependency')
          const steps=[...(mapping.originSteps??[]),step]
          projectOriginItems(mapping.origin,steps)
          await mappings.put({...mapping,originSteps:steps})
        }catch{
          const {origin:_origin,originSteps:_steps,...rest}=mapping
          await mappings.put(rest)
        }
      }
      if (pending.following) {
        const head = pending.operation
        if (head.kind !== 'cloud-update' || pending.following.item.id !== itemId ||
            pending.following.item.listId !== head.localListId || pending.neverDispatched)
          { tx.abort(); await tx.done.catch(() => {}); throw new Error('Invalid successor for receipt') }
        const next = pending.following
        const queue = tx.objectStore('accountOperations')
        if (!sameItemSnapshot(head.item, next.item)) {
          const operation: CloudPendingOperation = { ...head, operationId: next.operationId,
            expectedVersion: version, base: head.item, item: next.item, editTimes: next.editTimes }
          await queue.add({ key: accountKey(accountId, next.operationId), accountId, operation,
            queuedAt: Date.now(), neverDispatched: true })
          await queue.delete(key)
          await tx.done
          listSyncLedger.discard(accountId, operationId, [itemId])
          listSyncLedger.queued(accountId, next.operationId, [head.localListId], 'items', [itemId])
          return
        }
      }
      if (pending.operation.kind === 'cloud-delete') {
        const semantic = tx.objectStore('accountSyncEvents')
        await semantic.put(rememberOwnOperation(await semantic.get(accountId) ?? newSemanticState(accountId), operationId))
      }
      await tx.objectStore('accountOperations').delete(key)
      await tx.done
      listSyncLedger.confirm(accountId, operationId, [pending.operation.localListId], Date.now(), 'items', [itemId])
    },
    /** Import a server-only item and its confirmed version atomically; never overwrite local work. */
    async importRemoteOnlyItem(accountId: string, remoteListId: string, item: Item, version: number): Promise<void> {
      if (!Number.isSafeInteger(version) || version < 0 ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(remoteListId)) {
        throw new Error('Invalid remote item version or list')
      }
      const db = await database
      const tx = db.transaction(['accountDeletions', 'accountItems', 'accountItemVersions', 'accountOperations', 'accountListMappings','accountCompletionRequests'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      const mapping = await tx.objectStore('accountListMappings').get(accountKey(accountId, item.listId))
      const request=await tx.objectStore('accountCompletionRequests').get(accountKey(accountId,remoteListId))
      if(request?.v2||request?.reviewOnly||(await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId))
        .some(row=>(row.pendingMerge?.v2||row.pendingMerge?.reviewOnly)&&mergeTouches(row.pendingMerge,item.listId))){
        await tx.done;throw new Error('V2 list intent pending; import blocked')
      }
      const key = accountKey(accountId, item.id)
      const existing = await tx.objectStore('accountItems').get(key)
      const knownVersion = await tx.objectStore('accountItemVersions').get(key)
      const queued = await tx.objectStore('accountOperations').index('byAccount').getAll(accountId)
      if (!mapping || mapping.remoteListId !== remoteListId || existing || knownVersion ||
          queued.some(row => row.operation.kind === 'delete' ? row.operation.itemId === item.id :
            row.operation.kind === 'upsert' ? row.operation.item.id === item.id : row.operation.itemId === item.id)) {
        tx.abort()
        await tx.done.catch(() => {})
        throw new Error('Remote import conflicts with local state')
      }
      await tx.objectStore('accountItems').add({ key, accountId, item })
      await tx.objectStore('accountItemVersions').add({ key, accountId, itemId: item.id, remoteListId, version })
      await tx.done
    },
    /** All-or-nothing import of a reviewed remote-only batch. */
    async importRemoteOnlyBatch(accountId: string, remoteListId: string,
      entries: { item: Item; version: number }[]): Promise<void> {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(remoteListId)) {
        throw new Error('Invalid remote list ID')
      }
      if (!entries.length) return
      const ids = new Set(entries.map(entry => entry.item.id))
      if (ids.size !== entries.length || entries.some(entry =>
        !Number.isSafeInteger(entry.version) || entry.version < 0)) throw new Error('Invalid import batch')
      const db = await database
      const tx = db.transaction(['accountDeletions', 'accountItems', 'accountItemVersions', 'accountOperations', 'accountListMappings', 'accountCompletions','accountCompletionRequests'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      try {
        const inFlight = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
        if (inFlight.some(row => row.intent.remoteListId === remoteListId)||
          isCandidateListIntent(await tx.objectStore('accountCompletionRequests').get(accountKey(accountId,remoteListId))))
          throw new Error('Completion pending; import/review blocked')
        if ((await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId))
          .some(row => mergeTouches(row.pendingMerge, entries[0].item.listId)))
          throw new Error('Объединение этих списков ожидает синхронизации.')
        const mapping = await tx.objectStore('accountListMappings').get(accountKey(accountId, entries[0].item.listId))
        const queued = await tx.objectStore('accountOperations').index('byAccount').getAll(accountId)
        if (!mapping || mapping.remoteListId !== remoteListId ||
            entries.some(entry => entry.item.listId !== mapping.localListId) ||
            queued.some(row => {
              const op = row.operation
              const id = op.kind === 'upsert' ? op.item.id : op.kind === 'delete' ? op.itemId : op.itemId
              return ids.has(id)
            })) throw new Error('Remote import conflicts with local state')
        for (const entry of entries) {
          const key = accountKey(accountId, entry.item.id)
          if (await tx.objectStore('accountItems').get(key) ||
              await tx.objectStore('accountItemVersions').get(key)) {
            throw new Error('Remote import conflicts with local state')
          }
          await tx.objectStore('accountItems').add({ key, accountId, item: entry.item })
          await tx.objectStore('accountItemVersions').add({
            key, accountId, itemId: entry.item.id, remoteListId, version: entry.version,
          })
        }
        await tx.done
      } catch (error) {
        tx.abort()
        await tx.done.catch(() => {})
        throw error
      }
    },
    /** Apply newer cloud evidence if the local item and version are still current. */
    async applyVersionedItemChanges(accountId: string, localListId: string, remoteListId: string,
      entries: readonly VersionedItemChange[]): Promise<number> {
      if (!entries.length) return 0
      const db = await database
      const tx = db.transaction(['accountDeletions', 'accountItems', 'accountItemVersions', 'accountOperations',
        'accountListMappings', 'accountCompletions', 'accountCompletionRequests'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      const mappings = tx.objectStore('accountListMappings')
      if ((await mappings.index('byAccount').getAll(accountId)).some(row => mergeTouches(row.pendingMerge, localListId))) {
        await tx.done
        return 0
      }
      const mapping = await mappings.get(accountKey(accountId, localListId))
      const intents = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
      const request = await tx.objectStore('accountCompletionRequests').get(accountKey(accountId, remoteListId))
      if (mapping?.remoteListId !== remoteListId || request || intents.some(row => row.intent.remoteListId === remoteListId)) {
        await tx.done
        return 0
      }
      const operations = await tx.objectStore('accountOperations').index('byAccount').getAll(accountId)
      const pending = new Set(operations.map(({ operation }) =>
        operation.kind === 'upsert' ? operation.item.id : operation.itemId))
      const items = tx.objectStore('accountItems')
      const versions = tx.objectStore('accountItemVersions')
      const appliedIds: string[] = []
      for (const entry of entries) {
        const itemId = entry.before.id
        if (pending.has(itemId) || entry.before.listId !== localListId ||
            (entry.after && (entry.after.listId !== localListId || entry.after.id !== itemId)) ||
            !Number.isSafeInteger(entry.version) || entry.version <= entry.expectedVersion) continue
        const key = accountKey(accountId, itemId)
        const [current, known] = await Promise.all([items.get(key), versions.get(key)])
        if (!current || !sameItemSnapshot(current.item, entry.before) ||
            known?.remoteListId !== remoteListId || known.version !== entry.expectedVersion) continue
        if (entry.after) await items.put({ key, accountId, item: entry.after })
        else await items.delete(key)
        await versions.put({ ...known, version: entry.version })
        appliedIds.push(itemId)
      }
      await tx.done
      if (appliedIds.length) listSyncLedger.recordItemSuccesses(accountId,appliedIds)
      return appliedIds.length
    },
    /** Explicitly reviewed server deletions, committed atomically only if local evidence is unchanged. */
    async applyReviewedRemoteDeletions(accountId: string, remoteListId: string,
      entries: { item: Item; expectedLocalVersion: number; serverDeletedVersion: number }[]): Promise<void> {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(remoteListId)) {
        throw new Error('Invalid remote list ID')
      }
      if (!entries.length) return
      const ids = new Set(entries.map(row => row.item.id))
      if (ids.size !== entries.length || entries.some(row =>
        !Number.isSafeInteger(row.expectedLocalVersion) || row.expectedLocalVersion < 0 ||
        !Number.isSafeInteger(row.serverDeletedVersion) || row.serverDeletedVersion <= row.expectedLocalVersion)) {
        throw new Error('Invalid reviewed deletion batch')
      }
      const db = await database
      const tx = db.transaction(['accountDeletions', 'accountItems', 'accountItemVersions', 'accountOperations', 'accountListMappings', 'accountCompletions','accountCompletionRequests'], 'readwrite')
      if (await tx.objectStore('accountDeletions').get(accountId)) throw new Error('Account data was deleted')
      try {
        const inFlight = await tx.objectStore('accountCompletions').index('byAccount').getAll(accountId)
        if (inFlight.some(row => row.intent.remoteListId === remoteListId)||
          isCandidateListIntent(await tx.objectStore('accountCompletionRequests').get(accountKey(accountId,remoteListId))))
          throw new Error('Completion pending; import/review blocked')
        if((await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId))
          .some(row=>(row.pendingMerge?.v2||row.pendingMerge?.reviewOnly)&&(row.pendingMerge.source.remoteListId===remoteListId||
            row.pendingMerge.target.remoteListId===remoteListId)))throw new Error('Объединение этих списков ожидает синхронизации.')
        const mapping = await tx.objectStore('accountListMappings').get(accountKey(accountId, entries[0].item.listId))
        const queued = await tx.objectStore('accountOperations').index('byAccount').getAll(accountId)
        if (!mapping || mapping.remoteListId !== remoteListId ||
            entries.some(row => row.item.listId !== mapping.localListId) ||
            queued.some(row => ids.has(row.operation.kind === 'upsert' ?
              row.operation.item.id : row.operation.itemId))) {
          throw new Error('Reviewed deletion conflicts with local state')
        }
        for (const row of entries) {
          const key = accountKey(accountId, row.item.id)
          const stored = await tx.objectStore('accountItems').get(key)
          const version = await tx.objectStore('accountItemVersions').get(key)
          if (!stored || JSON.stringify(stored.item) !== JSON.stringify(row.item) ||
              !version || version.remoteListId !== remoteListId ||
              version.version !== row.expectedLocalVersion) {
            throw new Error('Reviewed deletion conflicts with local state')
          }
        }
        for (const row of entries) {
          const key = accountKey(accountId, row.item.id)
          await tx.objectStore('accountItems').delete(key)
          await tx.objectStore('accountItemVersions').put({
            key, accountId, itemId: row.item.id, remoteListId, version: row.serverDeletedVersion,
          })
        }
        await tx.done
      } catch (error) {
        tx.abort()
        await tx.done.catch(() => {})
        throw error
      }
    },
    /** Persist only server-confirmed versions; never infer a version from local edits. */
    async recordAccountItemVersion(accountId: string, remoteListId: string, itemId: string, version: number): Promise<void> {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(remoteListId) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(itemId) ||
          !Number.isSafeInteger(version) || version < 0) throw new Error('Invalid server item version')
      const key = accountKey(accountId, itemId)
      const db = await database
      const tx = db.transaction(['accountDeletions','accountItemVersions','accountCompletionRequests','accountListMappings'], 'readwrite')
      const store=tx.objectStore('accountItemVersions')
      if(await tx.objectStore('accountDeletions').get(accountId)){await tx.done;throw new Error('Account data was deleted')}
      if(isCandidateListIntent(await tx.objectStore('accountCompletionRequests').get(accountKey(accountId,remoteListId)))||
        (await tx.objectStore('accountListMappings').index('byAccount').getAll(accountId)).some(row=>
          (row.pendingMerge?.v2||row.pendingMerge?.reviewOnly)&&(row.pendingMerge.source.remoteListId===remoteListId||row.pendingMerge.target.remoteListId===remoteListId))){
        await tx.done;throw new Error('V2 list intent pending; version write blocked')
      }
      const existing = await store.get(key)
      if (existing && (existing.remoteListId !== remoteListId || version < existing.version)) {
        tx.abort()
        await tx.done.catch(() => {})
        throw new Error('Server version regression or list mismatch')
      }
      await store.put({ key, accountId, remoteListId, itemId, version })
      await tx.done
    },
    async readAccountItemVersions(accountId: string): Promise<ScopedVersion[]> {
      accountKey(accountId, 'check')
      return (await database).getAllFromIndex('accountItemVersions', 'byAccount', accountId)
    },
    async close() { (await database).close() },
  }
}
export type Storage = ReturnType<typeof createStorage>
