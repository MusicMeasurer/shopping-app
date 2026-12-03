import { build } from 'vite'
import type { syncScGuestImports } from '../../src/data/guest-import'
import type { flushScOrdinary } from '../../src/data/sc-ordinary-sync'
import type { flushAccountBatch } from '../../src/data/account-batch'
import type { createStorage } from '../../src/data/storage'
import type { createListIntentWorker } from '../../src/data/list-intent-worker'
import type { mountListIntentWorkspace, mountArchivePriorityApp, makeRecoverySqlClient, mountNameConflictApp } from './list-intent-workspace'
import type { makeSavedListIntent, captureListOrigin, captureMergeOrigins } from '../../src/data/list-intent-origin'

import type { pullSemanticAccountFeed } from '../../src/data/sync-event-runtime'
import type { readSyncEventBatch } from '../../src/data/sync-event-feed'
import type { syncAccountDrafts } from '../../src/data/sync-account-drafts'
import type { syncAccountListSorts } from '../../src/data/cloud-list-sort'
import type { sendCloudListChange } from '../../src/data/e4-cloud-list-operations'
import type { mountFeatureListApp } from './list-intent-workspace'

declare global {
  interface Window {
    recovery: {
      syncAccountDrafts: typeof syncAccountDrafts
      syncAccountListSorts: typeof syncAccountListSorts
      sendCloudListChange: typeof sendCloudListChange
      mountFeatureListApp: typeof mountFeatureListApp
      createStorage: typeof createStorage
      flushAccountBatch: typeof flushAccountBatch
      flushScOrdinary: typeof flushScOrdinary
      syncScGuestImports: typeof syncScGuestImports
      createListIntentWorker: typeof createListIntentWorker
      makeSavedListIntent: typeof makeSavedListIntent
      captureListOrigin: typeof captureListOrigin
      captureMergeOrigins: typeof captureMergeOrigins
      readSyncEventBatch: typeof readSyncEventBatch
      pullSemanticAccountFeed: typeof pullSemanticAccountFeed
      makeRecoverySqlClient: typeof makeRecoverySqlClient
      mountNameConflictApp: typeof mountNameConflictApp
      mountListIntentWorkspace: typeof mountListIntentWorkspace
      mountArchivePriorityApp: typeof mountArchivePriorityApp
    }
    recoveryList(id:string):Promise<{data:unknown;error:null|string}>
    recoveryArchive(table:string,ids:string[],start:number,end:number):Promise<{data:unknown;error:null|string}>
    recoveryRpc(method:string,args:Record<string,unknown>):Promise<{data:unknown;error:null|string}>
  }
}

export async function buildRecoveryHarness(){
  const featureOn=process.env.SYNC_UI_FEATURES==='1'
  const featureFlags=featureOn?Object.fromEntries(['VITE_CLOUD_LIST_SYMBOLS','VITE_CLOUD_LIST_SORT','VITE_CLOUD_LIST_EQUIVALENCE','VITE_LIST_INTENTS_V2']
    .map(flag=>['import.meta.env.'+flag,'"true"'])):{}
  const bundle=await build({
    configFile:false,logLevel:'error',esbuild:{jsx:'automatic'},define:{'process.env.NODE_ENV':'"production"','import.meta.env.VITE_SYNC_EVENTS':'"true"',...featureFlags},
    plugins:[{name:'list-intent-recovery-test',resolveId(id){if(id==='recovery-test'||id.endsWith('/recovery-test'))return '\0recovery-test'},
      load(id){if(id==='\0recovery-test')return `
        import {createStorage} from '/src/data/storage'
        import {syncAccountDrafts} from '/src/data/sync-account-drafts'
        import {syncAccountListSorts} from '/src/data/cloud-list-sort'
        import {sendCloudListChange} from '/src/data/e4-cloud-list-operations'
        import {mountFeatureListApp} from '/tests/support/list-intent-workspace'
        import {syncScGuestImports} from '/src/data/guest-import'
        import {flushScOrdinary} from '/src/data/sc-ordinary-sync'
        import {flushAccountBatch} from '/src/data/account-batch'
        import {createListIntentWorker} from '/src/data/list-intent-worker'
        import {makeSavedListIntent,captureListOrigin,captureMergeOrigins} from '/src/data/list-intent-origin'
        import {mountListIntentWorkspace,mountArchivePriorityApp,makeRecoverySqlClient,mountNameConflictApp} from '/tests/support/list-intent-workspace'
        import {readSyncEventBatch} from '/src/data/sync-event-feed'
        import {pullSemanticAccountFeed} from '/src/data/sync-event-runtime'
        window.recovery={syncScGuestImports,flushScOrdinary,pullSemanticAccountFeed,syncAccountDrafts,syncAccountListSorts,sendCloudListChange,mountFeatureListApp,readSyncEventBatch,createStorage,flushAccountBatch,createListIntentWorker,makeSavedListIntent,captureListOrigin,captureMergeOrigins,mountListIntentWorkspace,mountArchivePriorityApp,makeRecoverySqlClient,mountNameConflictApp}
      `}}],
    build:{write:false,lib:{entry:'recovery-test',name:'RecoveryTest',formats:['iife']}},
  })
  const output=(Array.isArray(bundle)?bundle:[bundle]).flatMap(result=>'output' in result?result.output:[])
  const chunk=output.find(row=>row.type==='chunk'&&row.isEntry)
  if(!chunk||chunk.type!=='chunk')throw new Error('Missing test bundle')
  return chunk.code
}
