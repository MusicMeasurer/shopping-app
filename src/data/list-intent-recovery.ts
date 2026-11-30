import type { AccountFeedChange } from './account-feed'
import type { ListIntentQueueState, OriginItemFields, RemovalEvidence, SavedListIntent } from './list-intent-origin'

type ExpectedList=Readonly<{name:string;kind:'permanent'|'oneoff';items:Readonly<Record<string,OriginItemFields>>}>
type FieldDiff=Readonly<{itemId:string;before:OriginItemFields|null;current:OriginItemFields|null}>
type ListComparison=Readonly<{
  listId:string
  before:Pick<ExpectedList,'name'|'kind'>
  current:{name:string;kind:ExpectedList['kind'];revision:number}|null
  items:readonly FieldDiff[]
}>

function sameItem(a:OriginItemFields|undefined,b:OriginItemFields|undefined):boolean{
  return !!a&&!!b&&a.version===b.version&&a.name===b.name&&a.purchased===b.purchased&&a.quantity===b.quantity&&a.unit===b.unit
}

/** A missing row means unavailable in the active snapshot. It says nothing
 * about deletion, movement, the archive, or the old operation's outcome. */
export function compareListIntent(saved:SavedListIntent,changes:readonly AccountFeedChange[]):ListComparison[]{
  const expected=saved.payload.expected as Record<string,ExpectedList>
  return (saved.payload.mode==='merge'?['source','target']:['source']).map(scope=>{
    const {list_id:listId}=saved.payload[scope] as {list_id:string}
    const before=expected[scope]
    const list=changes.find(change=>change.entity==='list'&&change.listId===listId)
    const metadata=list?.entity==='list'?list.metadata:null
    const current=metadata?{name:metadata.name,kind:metadata.kind,revision:metadata.revision}:null
    const items=new Map<string,OriginItemFields>()
    for(const change of changes){
      if(change.entity!=='item'||change.listId!==listId||!change.item)continue
      const {version,name,purchased,quantity,unit}=change.item
      items.set(change.itemId,{version,name,purchased,quantity:quantity??null,unit:unit??null})
    }
    const differences=[...new Set([...Object.keys(before.items),...items.keys()])].sort().flatMap(itemId=>{
      const old=before.items[itemId],now=items.get(itemId)
      return sameItem(old,now)?[]:[{itemId,before:old??null,current:now??null}]
    })
    return {listId,before:{name:before.name,kind:before.kind},current,items:differences}
  })
}

export function provenListRemoval(evidence:readonly RemovalEvidence[],listId:string){
  return evidence.find((row):row is Extract<RemovalEvidence,{status:'deleted'|'merged'}>=>
    row.listId===listId&&row.itemId===null&&(row.status==='deleted'||row.status==='merged'))
}

/** A missing active list can be reconciled only with independent removal
 * evidence for its original scope. Storage also checks retained results. */
export function canAcceptFencedSnapshot(state:ListIntentQueueState,comparison:readonly ListComparison[],removals:readonly RemovalEvidence[]=[]):boolean{
  const receipt=state.receipt
  return state.delivery==='claimed'&&state.fence?.operationId===state.saved.identity.operationId&&
    receipt?.state!=='done'&&receipt?.state!=='cancelled'&&comparison.every(scope=>scope.current!==null||!!provenListRemoval(removals,scope.listId))
}
