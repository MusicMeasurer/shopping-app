import type { SupabaseClient } from '@supabase/supabase-js'

/** Immutable purchased-item snapshots; never infer a purchase from an active checkbox. */
export interface CloudArchiveCompletion {
  id: string
  operationId?: string
  pending?: boolean
  sourceListId: string
  sourceListName: string
  completedAt: string
  items: Array<{ name: string; quantity: number | null; unit: string | null; ordinal: number }>
}

/**
 * Read-only archive adapter for E4. The database enforces owner-scoped RLS.
 * An optional scoped read pins every request to the caller's verified session.
 * The owner filter is defense in depth; server RLS remains authoritative.
 */
export interface ArchiveReadScope {
  ownerId: string
  accessToken: string
  isCurrent: () => boolean
}
export async function fetchCloudArchive(client: SupabaseClient, paginate = true, scope?: ArchiveReadScope): Promise<CloudArchiveCompletion[]> {
  const active = () => { if (scope && !scope.isCurrent()) throw new Error('Аккаунт изменился') }
  const checkOwners = (rows: {owner_id?: unknown}[] | null) => {
    if (scope && (!Array.isArray(rows) || rows.some(row => row.owner_id !== scope.ownerId)))
      throw new Error('Владелец архива не подтверждён')
  }
  const readCompletions = () => {
    active()
    const query = client.from('e4_archive_completions')
      .select('id,owner_id,source_list_id,source_list_name,completed_at,operation_id')
    if (scope) query.eq('owner_id', scope.ownerId).setHeader('Authorization', 'Bearer ' + scope.accessToken)
    return query.order('completed_at', { ascending: false })
  }
  let { data: completions, error: completionError } = await (paginate ? readCompletions().order('id').range(0, 499) : readCompletions())
  active()
  if (!completionError) checkOwners(completions)
  if (paginate && !completionError && completions?.length === 500) {
    for (let from = 500; ; from += 500) {
      const page = await readCompletions().order('id').range(from, from + 499)
      active()
      if (page.error) { completionError = page.error; break }
      checkOwners(page.data)
      completions.push(...(page.data ?? []))
      if ((page.data?.length ?? 0) < 500) break
    }
  }
  if (completionError) throw new Error('Не удалось загрузить облачный архив', { cause: completionError })
  if (!completions?.length) return []
  const ids = completions.map(row => row.id as string)
  const readItems = (batch: string[]) => {
    active()
    const query = client.from('e4_archive_items')
      .select('completion_id,ordinal,name,quantity,unit').in('completion_id', batch)
    if (scope) query.setHeader('Authorization', 'Bearer ' + scope.accessToken)
    return query.order('ordinal', { ascending: true })
  }
  let { data: items, error: itemError } = paginate ? { data: [] as { completion_id: string; ordinal: number; name: string; quantity: number | null; unit: string | null }[], error: null as unknown } : await readItems(ids)
  if (paginate) {
    for (let offset = 0; offset < ids.length; offset += 100) {
      for (let from = 0; ; from += 500) {
        const page = await readItems(ids.slice(offset, offset + 100)).order('completion_id').range(from, from + 499)
        active()
        if (page.error) { itemError = page.error; break }
        if (scope && (!Array.isArray(page.data) || page.data.some(row => !ids.slice(offset, offset + 100).includes(row.completion_id))))
          throw new Error('Позиция не принадлежит запрошенному архиву')
        items!.push(...(page.data ?? []))
        if ((page.data?.length ?? 0) < 500) break
      }
      if (itemError) break
    }
  }
  active()
  if (itemError) throw new Error('Не удалось загрузить позиции облачного архива', { cause: itemError })
  if (scope && (!Array.isArray(items) || items.some(row => !ids.includes(row.completion_id))))
    throw new Error('Позиция не принадлежит запрошенному архиву')
  const byCompletion = new Map<string, CloudArchiveCompletion['items']>()
  for (const item of items ?? []) {
    const id = item.completion_id as string
    const rows = byCompletion.get(id) ?? []
    rows.push({
      name: item.name as string,
      quantity: item.quantity == null ? null : Number(item.quantity),
      unit: item.unit as string | null,
      ordinal: item.ordinal as number,
    })
    byCompletion.set(id, rows)
  }
  return completions.map(row => ({
    id: row.id as string,
    operationId: row.operation_id as string,
    sourceListId: row.source_list_id as string,
    sourceListName: row.source_list_name as string,
    completedAt: row.completed_at as string,
    items: byCompletion.get(row.id as string) ?? [],
  }))
}

/** A receipt points at immutable server archive positions. Fetch only the
 * referenced completions, never synthesize their contents from local input. */
export interface ReceiptArchiveProof {
  ownerId:string
  snapshot:CloudArchiveCompletion
  sources:readonly {ordinal:number;itemId:string|null}[]
}
const pgUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const invalidArchive=()=>new Error('Архивная квитанция не подтверждена')
const archiveId=(v:unknown):string=>{if(typeof v!=='string'||!pgUuid.test(v))throw invalidArchive();return v}
const archiveRecord=(v:unknown):Record<string,unknown>=>{if(!v||typeof v!=='object'||Array.isArray(v))throw invalidArchive();return v as Record<string,unknown>}
const ordinalOf=(v:unknown):number=>{if(typeof v!=='number'||!Number.isSafeInteger(v)||v<0)throw invalidArchive();return v}
const archiveName=(v:unknown):string=>{if(typeof v!=='string'||!v.trim()||v.trim().length>120)throw invalidArchive();return v}
const archiveQty=(v:unknown):number|null=>{
  if(v===null)return null
  if(typeof v!=='number'&&typeof v!=='string')throw invalidArchive()
  const n=Number(v);if(!Number.isFinite(n)||n<=0)throw invalidArchive();return n
}
const archiveUnit=(v:unknown):string|null=>{if(v===null)return null;if(typeof v!=='string'||v.length>32)throw invalidArchive();return v}
export interface ArchiveReceiptExpectation {
  state:string
  objects?:readonly Readonly<Record<string,unknown>>[]
  /** SC receipts certify the complete archive for one immutable operation. */
  exactOperationId?:string
}
const archivedResults=(receipt:ArchiveReceiptExpectation)=>receipt.state==='unknown'?[]:(receipt.objects??[]).filter(r=>r.outcome==='archived')

export function verifyReceiptArchives(receipt:ArchiveReceiptExpectation,ownerId:string,proof:readonly ReceiptArchiveProof[]):CloudArchiveCompletion[]{
  const results=archivedResults(receipt), ids=new Set(results.map(r=>archiveId(r.archive_id)))
  if(proof.length!==ids.size||new Set(proof.map(p=>p.snapshot.id)).size!==proof.length)throw invalidArchive()
  const snapshots=proof.map(p=>{
    const row=p.snapshot
    if(p.ownerId!==ownerId||!ids.has(archiveId(row.id))||row.pending||!row.operationId||
      !Number.isFinite(Date.parse(row.completedAt)))throw invalidArchive()
    archiveId(row.operationId);archiveId(row.sourceListId);archiveName(row.sourceListName)
    if(receipt.exactOperationId&&(row.operationId!==receipt.exactOperationId||row.items.length!==results.filter(r=>r.archive_id===row.id).length))throw invalidArchive()
    if(row.items.length!==p.sources.length||new Set(row.items.map(i=>i.ordinal)).size!==row.items.length||
      new Set(p.sources.map(i=>i.ordinal)).size!==p.sources.length)throw invalidArchive()
    for(const i of row.items){ordinalOf(i.ordinal);archiveName(i.name);archiveQty(i.quantity);archiveUnit(i.unit)}
    for(const source of p.sources){
      ordinalOf(source.ordinal)
      if(source.itemId!==null)archiveId(source.itemId)
      if(!row.items.some(i=>i.ordinal===source.ordinal))throw invalidArchive()
    }
    for(const result of results.filter(r=>r.archive_id===row.id)){
      const i=row.items.find(i=>i.ordinal===result.archive_ordinal)
      const source=p.sources.find(i=>i.ordinal===result.archive_ordinal)
      const final=archiveRecord(result.final_snapshot)
      if(row.sourceListId!==result.list_id||source?.itemId!==result.item_id||!i||
        i.name!==final.name||i.quantity!==final.quantity||i.unit!==final.unit)throw invalidArchive()
    }
    return structuredClone(row)
  })
  return snapshots
}

export async function fetchReceiptArchives(client:Pick<SupabaseClient,'from'>,receipt:ArchiveReceiptExpectation,
  ownerId:string,isActive:()=>boolean):Promise<ReceiptArchiveProof[]>{
  const ids=[...new Set(archivedResults(receipt).map(r=>archiveId(r.archive_id)))].sort()
  if(!ids.length)return []
  const active=()=>{if(!isActive())throw new Error('Аккаунт изменился')}
  active();archiveId(ownerId)
  const proof:ReceiptArchiveProof[]=[]
  for(let offset=0;offset<ids.length;offset+=100){
    const batch=ids.slice(offset,offset+100)
    const {data,error}=await client.from('e4_archive_completions')
      .select('id,owner_id,source_list_id,source_list_name,completed_at,operation_id').eq('owner_id',ownerId).in('id',batch)
      .order('id').range(0,99)
    active()
    if(error||!Array.isArray(data)||data.length!==batch.length)throw invalidArchive()
    const rows=data.map(raw=>{
      const r=archiveRecord(raw),id=archiveId(r.id)
      if(!batch.includes(id)||r.owner_id!==ownerId||typeof r.completed_at!=='string'||!Number.isFinite(Date.parse(r.completed_at)))throw invalidArchive()
      return {ownerId,snapshot:{id,operationId:archiveId(r.operation_id),sourceListId:archiveId(r.source_list_id),
        sourceListName:archiveName(r.source_list_name),completedAt:r.completed_at,items:[] as CloudArchiveCompletion['items']},
        sources:[] as {ordinal:number;itemId:string|null}[]}
    })
    if(new Set(rows.map(r=>r.snapshot.id)).size!==batch.length)throw invalidArchive()
    for(let from=0;;from+=500){
      const page=await client.from('e4_archive_items').select('completion_id,ordinal,source_item_id,name,quantity,unit')
        .in('completion_id',batch).order('completion_id').order('ordinal').range(from,from+499)
      active()
      if(page.error||!Array.isArray(page.data)||page.data.length>500)throw invalidArchive()
      for(const raw of page.data){
        const r=archiveRecord(raw),row=rows.find(p=>p.snapshot.id===r.completion_id)
        if(!row)throw invalidArchive()
        const ordinal=ordinalOf(r.ordinal)
        row.snapshot.items.push({ordinal,name:archiveName(r.name),quantity:archiveQty(r.quantity),unit:archiveUnit(r.unit)})
        row.sources.push({ordinal,itemId:r.source_item_id===null?null:archiveId(r.source_item_id)})
      }
      if(page.data.length<500)break
    }
    proof.push(...rows)
  }
  verifyReceiptArchives(receipt,ownerId,proof)
  return proof
}

/** Full reads can finish after a receipt-specific read. Never replace a
 * verified immutable position with an older incomplete archive response. */
export function mergeVerifiedArchive(previous:CloudArchiveCompletion,next:CloudArchiveCompletion):CloudArchiveCompletion{
  if(previous.id!==next.id||previous.sourceListId!==next.sourceListId||previous.sourceListName!==next.sourceListName||
    Date.parse(previous.completedAt)!==Date.parse(next.completedAt)||
    (previous.operationId!==undefined&&next.operationId!==previous.operationId)||next.pending)throw invalidArchive()
  const items=new Map(previous.items.map(i=>[i.ordinal,i]))
  for(const i of next.items){
    const old=items.get(i.ordinal)
    if(old&&(old.name!==i.name||old.quantity!==i.quantity||old.unit!==i.unit))throw invalidArchive()
    items.set(i.ordinal,i)
  }
  return {...next,items:[...items.values()].sort((a,b)=>a.ordinal-b.ordinal)}
}
