import type { SupabaseClient } from '@supabase/supabase-js'
import type { MergeChoice, ListMergeSnapshot } from '../domain/list-merge'
import { captureListOrigin, captureMergeOrigins } from './list-intent-origin'
import type { CloudCompletionRequest, Storage } from './storage'
import type { Item } from '../domain/shopping'

type Source = {client:Pick<SupabaseClient,'rpc'>;isActive:()=>boolean}

export async function primeListIntentOrigin(storage:Storage,accountId:string,localListId:string,server:Source){
  const mapping=(await storage.readAccountListMappings(accountId)).find(row=>row.localListId===localListId)
  if(!mapping?.metadata||mapping.origin||!server.isActive())return
  const origin=await captureListOrigin(server.client,accountId,mapping.remoteListId,server.isActive)
  if(server.isActive())await storage.cacheAccountListOrigins(accountId,[origin])
}

async function prepare(storage:Storage,accountId:string,localListId:string,operationId:string,
  mode:CloudCompletionRequest['mode']|'merge',pair?:{targetLocalListId:string;choices:ReadonlyMap<string,MergeChoice>},server?:Source){
  const initial=await storage.readAccountListMappings(accountId)
  const source=initial.find(row=>row.localListId===localListId)
  const target=pair&&initial.find(row=>row.localListId===pair.targetLocalListId)
  if(!source||pair&&!target)return 'review' as const
  if(server&&(!source.origin||pair&&!target?.origin)){
    if(!server.isActive())throw new Error('Аккаунт изменился.')
    try {
      const origins=target?Object.values(await captureMergeOrigins(server.client,accountId,source.remoteListId,target.remoteListId,server.isActive)):
        [await captureListOrigin(server.client,accountId,source.remoteListId,server.isActive)]
      if(!server.isActive())throw new Error('Аккаунт изменился.')
      if(!await storage.cacheAccountListOrigins(accountId,origins))return 'review' as const
    }catch(error){
      if(!server.isActive())throw error
      return 'review' as const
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
