import type { SupabaseClient } from '@supabase/supabase-js'
import type { MergeChoice, ListMergeSnapshot } from '../domain/list-merge'
import { captureListOrigin, captureMergeOrigins } from './list-intent-origin'
import type { CloudCompletionRequest, Storage } from './storage'
import type { Item } from '../domain/shopping'

type Source = {client:Pick<SupabaseClient,'rpc'>;isActive:()=>boolean}

export async function primeListIntentOrigin(storage:Storage,accountId:string,localListId:string,server:Source){
  const mapping=(await storage.readAccountListMappings(accountId)).find(row=>row.localListId===localListId)
  if(!mapping?.metadata||!server.isActive())return
  const previous=mapping.origin
  // The prime path can run on every workspace refresh. Do not introduce
  // periodic RPCs for an unchanged snapshot. Retention is rechecked by
  // the server when a new online intention is actually confirmed.
  if(previous?.ownerId===accountId&&previous.listId===mapping.remoteListId&&
    previous.snapshot.name===mapping.metadata.name&&previous.snapshot.kind===mapping.metadata.kind&&
    (mapping.metadata.symbol===undefined||previous.snapshot.symbol===mapping.metadata.symbol)&&
    mapping.cloudRevision!==undefined&&mapping.cloudRevision<=(mapping.originSteps??[]).reduce(
      (latest,step)=>Math.max(latest,step.listRevision),previous.snapshot.revision))return
  if(!await storage.canRefreshAccountListOrigins(accountId,[localListId])||!server.isActive())return
  const origin=await captureListOrigin(server.client,accountId,mapping.remoteListId,server.isActive)
  if(server.isActive())await storage.cacheAccountListOrigins(accountId,[origin],server.isActive)
}

async function prepare(storage:Storage,accountId:string,localListId:string,operationId:string,
  mode:CloudCompletionRequest['mode']|'merge',pair?:{targetLocalListId:string;choices:ReadonlyMap<string,MergeChoice>},server?:Source){
  const initial=await storage.readAccountListMappings(accountId)
  const source=initial.find(row=>row.localListId===localListId)
  const target=pair&&initial.find(row=>row.localListId===pair.targetLocalListId)
  if(!source||pair&&!target)return 'review' as const
  if(server){
    if(!server.isActive())throw new Error('Аккаунт изменился.')
    try {
      // For a new, independent online confirmation let the server choose
      // a current marker even when a cached one exists. Its retention
      // boundary can move without any change to the list or device clock.
      // A dependent action retains its original ordinary receipt chain.
      if(await storage.canRefreshAccountListOrigins(accountId,target?[localListId,target.localListId]:[localListId])){
        const origins=target?Object.values(await captureMergeOrigins(server.client,accountId,source.remoteListId,target.remoteListId,server.isActive)):
          [await captureListOrigin(server.client,accountId,source.remoteListId,server.isActive)]
        if(!server.isActive())throw new Error('Аккаунт изменился.')
        if(!await storage.cacheAccountListOrigins(accountId,origins,server.isActive))return 'review' as const
      }
    }catch(error){
      if(!server.isActive())throw error
      // A server read failure does not invalidate a previously proven exact
      // local origin. The writer still checks retention on the original marker.
    }
  }
  if(server&&!server.isActive())throw new Error('Аккаунт изменился.')
  try{return await storage.prepareSavedListIntent(accountId,localListId,operationId,mode,pair)}
  catch{return 'review' as const}
}

export async function enqueueCandidateCompletion(storage:Storage,request:CloudCompletionRequest,
  local:boolean,confirmed:readonly Item[],server?:Source){
  const saved=await prepare(storage,request.accountId,request.localListId,request.operationId,request.mode,undefined,server)
  if(server&&!server.isActive())throw new Error('Аккаунт изменился.')
  await storage.queueAccountCompletion(request,local,saved,confirmed)
}

export async function enqueueCandidateMerge(storage:Storage,accountId:string,snapshot:ListMergeSnapshot,
  choices:ReadonlyMap<string,MergeChoice>,operationId:string,server?:Source){
  const saved=await prepare(storage,accountId,snapshot.source.id,operationId,'merge',
    {targetLocalListId:snapshot.target.id,choices},server)
  if(server&&!server.isActive())throw new Error('Аккаунт изменился.')
  await storage.queueLocalListMerge(accountId,snapshot,choices,operationId,saved)
}
