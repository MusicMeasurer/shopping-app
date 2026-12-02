import type { SupabaseClient } from '@supabase/supabase-js'
import { captureListOrigin } from './list-intent-origin'
import { createCloudList } from './e4-cloud-list-create'
import { cloudListEquivalenceEnabled, createEquivalentCloudList, inspectCloudListCreation, ListCreationRejectedError, readListCreationTarget, resolveCloudListCreation, sameListProperties } from './e4-list-equivalence'
import type { CloudListMetadata } from './e4-cloud-list-metadata'
import type { Storage } from './storage'
import { isRetryableSyncFailure } from './sync-recovery'

export async function syncAccountDrafts(storage: Storage, client: Pick<SupabaseClient, 'rpc'> & Partial<Pick<SupabaseClient,'from'>>, accountId: string,
  isActive: () => boolean, attempted = new Set<string>(), onlyListId?: string) {
  const promoted: { draftId: string; localListId: string; remote: CloudListMetadata }[] = []
  let failed = false
  let retryable = false
  let nameConflict = false
  for (const candidate of await storage.readAccountDraftLists(accountId)) {
    if (!isActive()) break
    if ((onlyListId && candidate.id !== onlyListId) || (candidate.nameConflict && !candidate.creationDecision && !candidate.creationReceipt) || attempted.has(candidate.operationId)) continue
    // Claim and persist before transport; a concurrent edit replaces the
    // operation ID, so a stale snapshot cannot be sent.
    const draft = await storage.claimAccountDraft(candidate,cloudListEquivalenceEnabled())
    if (!draft || !isActive()) continue
    attempted.add(draft.operationId)
    try {
      storage.listSyncLedger?.begin(accountId, draft.operationId, [draft.id], 'lists')
      let receipt=draft.creationReceipt
      if(draft.equivalenceProtocol&&!receipt){
        receipt=draft.creationDecision?await resolveCloudListCreation(client,draft,draft.creationDecision):
          await createEquivalentCloudList(client,draft)
        if(!isActive())break
        const recorded=await storage.recordAccountDraftCreationReceipt(draft,receipt,isActive)
        if(!recorded){storage.listSyncLedger?.cancel(accountId,draft.operationId);continue}
        if(receipt.outcome==='conflict'){
          nameConflict=true
          storage.listSyncLedger?.cancel(accountId,draft.operationId)
          storage.listSyncLedger?.changed()
          continue
        }
      }
      if(!isActive())break
      if(receipt&&!client.from)throw new Error('List target read unavailable')
      const remote=receipt?await readListCreationTarget(client as Pick<SupabaseClient,'from'>,draft,receipt):
        await createCloudList(client, accountId, draft.operationId, draft.name, draft.kind, draft.symbolProtocol ? draft.symbol : undefined)
      if (!isActive()) break
      const needsOrigin=receipt?.outcome==='created'&&remote.revision===0&&
        (await storage.readAccountCompletionRequests(accountId)).some(row=>row.reviewOnly&&row.draftSourceId===draft.id)
      if(!isActive())break
      const origin=needsOrigin?await captureListOrigin(client,accountId,remote.id,isActive):undefined
      const localListId = await storage.promoteAccountDraft(draft, remote,receipt,isActive,origin)
      if (localListId) {
        storage.listSyncLedger?.confirm(accountId, draft.operationId, [localListId])
        promoted.push({ draftId: draft.id, localListId, remote })
      } else storage.listSyncLedger?.cancel(accountId, draft.operationId)
    } catch (error) {
      if (!isActive()) break
      if(error instanceof ListCreationRejectedError){
        try{
          nameConflict=await storage.recordAccountDraftCreationRejection(draft,error.rejection,isActive)||nameConflict
          storage.listSyncLedger?.cancel(accountId,draft.operationId)
          storage.listSyncLedger?.changed()
        }catch(cause){failed=true;retryable ||= isRetryableSyncFailure(cause);storage.listSyncLedger?.fail(accountId,draft.operationId)}
      }else if (!draft.equivalenceProtocol&&(error as { code?: string })?.code === '23505') {
        nameConflict = await storage.markAccountDraftNameConflict(draft) || nameConflict
        storage.listSyncLedger?.cancel(accountId, draft.operationId)
        storage.listSyncLedger?.changed()
      } else {
        // Preserve the attempt ID and payload. A network error may hide a receipt.
        failed = true
        retryable ||= isRetryableSyncFailure(error)
        storage.listSyncLedger?.fail(accountId, draft.operationId)
      }
    } finally { if (!isActive()) storage.listSyncLedger?.cancel(accountId, draft.operationId) }
  }
  return { promoted, failed, nameConflict, retryable }
}

/** An explicit review refreshes only an unresolved conflict, not a pending
 * decision. A final receipt requires replay of the exact durable choice. */
export async function reviewAccountDraftCreation(storage:Storage,client:Pick<SupabaseClient,'rpc'>,
  accountId:string,operationId:string,isActive:()=>boolean){
  if(!isActive())throw new Error('Аккаунт изменился.')
  const draft=(await storage.readAccountDraftLists(accountId)).find(row=>row.operationId===operationId)
  if(!draft?.creationConflict||draft.creationDecision||draft.creationReceipt||!isActive())
    throw new Error('Конфликт списков изменился. Повторите синхронизацию.')
  const review=await inspectCloudListCreation(client,draft)
  if(!isActive()||review.kind!=='open'||!await storage.refreshAccountDraftCreationConflict(draft,review.candidate,isActive))
    throw new Error('Конфликт списков изменился. Повторите сверку.')
}


/** Recheck an open choice when the account feed advances. Only the original
 * create/equivalent semantics may proceed without a new choice. */
export async function reconsiderAccountDraftCreation(storage:Storage,client:Pick<SupabaseClient,'rpc'>,
  draft:Awaited<ReturnType<Storage['readAccountDraftLists']>>[number],isActive:()=>boolean):Promise<void>{
  if(!draft.creationConflict||draft.creationDecision||draft.creationReceipt||!isActive())return
  const review=await inspectCloudListCreation(client,draft)
  if(!isActive()||review.kind!=='open')return
  if(!await storage.refreshAccountDraftCreationConflict(draft,review.candidate,isActive)||!isActive())return
  const candidate=review.candidate
  if(candidate&&!sameListProperties(candidate,draft))return
  if(candidate&&(await storage.readAccountCompletionRequests(draft.accountId)).some(row=>row.localListId===draft.id))return
  if(!isActive())return
  await storage.queueAccountDraftCreationDecision(draft.accountId,draft.id,draft.operationId,candidate,
    candidate?'adopt_equivalent':'create')
}
