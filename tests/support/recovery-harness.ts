import { build } from 'vite'
import type { flushAccountBatch } from '../../src/data/account-batch'
import type { createStorage } from '../../src/data/storage'
import type { createListIntentWorker } from '../../src/data/list-intent-worker'
import type { mountListIntentWorkspace, mountArchivePriorityApp, makeRecoverySqlClient, mountNameConflictApp } from './list-intent-workspace'
import type { makeSavedListIntent, captureListOrigin, captureMergeOrigins } from '../../src/data/list-intent-origin'

import type { readSyncEventBatch } from '../../src/data/sync-event-feed'

declare global {
  interface Window {
    recovery: {
      createStorage: typeof createStorage
      flushAccountBatch: typeof flushAccountBatch
      createListIntentWorker: typeof createListIntentWorker
      makeSavedListIntent: typeof makeSavedListIntent
      captureListOrigin: typeof captureListOrigin
      captureMergeOrigins: typeof captureMergeOrigins
      readSyncEventBatch: typeof readSyncEventBatch
      makeRecoverySqlClient: typeof makeRecoverySqlClient
      mountNameConflictApp: typeof mountNameConflictApp
      mountListIntentWorkspace: typeof mountListIntentWorkspace
      mountArchivePriorityApp: typeof mountArchivePriorityApp
    }
    recoveryArchive(table:string,ids:string[],start:number,end:number):Promise<{data:unknown;error:null|string}>
    recoveryRpc(method:string,args:Record<string,unknown>):Promise<{data:unknown;error:null|string}>
  }
}

export async function buildRecoveryHarness(){
  const bundle=await build({
    configFile:false,logLevel:'error',esbuild:{jsx:'automatic'},define:{'process.env.NODE_ENV':'"production"','import.meta.env.VITE_SYNC_EVENTS':'"true"'},
    plugins:[{name:'list-intent-recovery-test',resolveId(id){if(id==='recovery-test'||id.endsWith('/recovery-test'))return '\0recovery-test'},
      load(id){if(id==='\0recovery-test')return `
        import {createStorage} from '/src/data/storage'
        import {flushAccountBatch} from '/src/data/account-batch'
        import {createListIntentWorker} from '/src/data/list-intent-worker'
        import {makeSavedListIntent,captureListOrigin,captureMergeOrigins} from '/src/data/list-intent-origin'
        import {mountListIntentWorkspace,mountArchivePriorityApp,makeRecoverySqlClient,mountNameConflictApp} from '/tests/support/list-intent-workspace'
        import {readSyncEventBatch} from '/src/data/sync-event-feed'
        window.recovery={readSyncEventBatch,createStorage,flushAccountBatch,createListIntentWorker,makeSavedListIntent,captureListOrigin,captureMergeOrigins,mountListIntentWorkspace,mountArchivePriorityApp,makeRecoverySqlClient,mountNameConflictApp}
      `}}],
    build:{write:false,lib:{entry:'recovery-test',name:'RecoveryTest',formats:['iife']}},
  })
  const output=(Array.isArray(bundle)?bundle:[bundle]).flatMap(result=>'output' in result?result.output:[])
  const chunk=output.find(row=>row.type==='chunk'&&row.isEntry)
  if(!chunk||chunk.type!=='chunk')throw new Error('Missing test bundle')
  return chunk.code
}
