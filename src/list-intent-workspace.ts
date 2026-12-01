import { lateReviewCanAccept, lateReviewDestination, type LateReviewView } from './data/late-operation-review'
import type { ListIntentReviewView, LegacyListIntentReviewView } from './data/list-intent-integration'
import { cloudListEquivalenceEnabled, firstFreeListConflictName, sameListProperties } from './data/e4-list-equivalence'
import { parseListRestoreReview } from './data/list-intent-origin'
import type { AccountDraftList } from './data/storage'
import type { SyncRow } from './sync-workspace-model'
import type { SyncWork } from './data/list-sync-ledger'

const choiceLabels:Record<string,string>={preserve:'Сохранить',archive:'Переместить в архив',delete:'Удалить',
  accept_current:'Принять текущее состояние',restore_purchase:'Восстановить отдельную покупку',
  restore_list:'Восстановить отдельный список',replan_merge:'Пересмотреть объединение'}

const kindLabel=(kind:string)=>kind==='oneoff'?'разовый':'постоянный'

export function projectDraftCreationConflict(draft:AccountDraftList,existing:SyncRow|undefined,online:boolean,canReview:boolean):SyncRow {
  const base:SyncRow={id:draft.operationId,listIds:[draft.id],state:'conflict',counted:true,title:draft.name,description:'Совпадение названий списков',actions:[]}
  if(draft.creationDecision||draft.creationReceipt)return {...base,state:existing?.state==='error'?'error':existing?.state==='running'?'running':'waiting',
    description:draft.creationReceipt?'Решение подтверждено. Ожидается перенос покупок.':'Решение ожидает синхронизации.',
    actions:(existing?.actions??[]).filter(action=>action.id.startsWith('retry'))}
  if(!draft.creationConflict)return {...base,description:'В облаке уже есть список с таким названием.',actions:[{id:'rename-draft',label:'Переименовать локальный список'}]}
  const candidate=draft.creationConflict.candidate
  const actions:NonNullable<SyncRow['actions']>=[{id:'draft-review',label:'Сверить с облаком',disabled:!online||!canReview}]
  const choices=candidate?(sameListProperties(draft,candidate)?
    [{id:'draft-adopt_equivalent',label:'Использовать существующий список'}]:
    [{id:'draft-keep_existing',label:'Сохранить свойства существующего списка'},{id:'draft-apply_incoming',label:'Применить свойства нового списка'},{id:'draft-separate',label:'Сохранить оба списка'}]):
    [{id:'draft-create',label:'Создать отдельный список'}]
  return {...base,description:draft.creationConflict.notice==='occupied'?'Имя уже занято. Выберите другое.':draft.creationConflict.notice==='changed'?'Список изменился. Повторите сверку.':base.description,
    details:[{label:'Новый список',value:draft.symbol+' '+draft.name+' · '+kindLabel(draft.kind)},
      {label:'Существующий список',value:candidate?candidate.symbol+' '+candidate.name+' · '+kindLabel(candidate.kind):'Не найден'}],
    actions:[...actions,...choices.map(choice=>({...choice,disabled:!online}))]}
}

export function projectIntentReview(row:SyncRow,work:NonNullable<SyncWork['listIntent']>,view:ListIntentReviewView|undefined,online:boolean):SyncRow{
  const actions:NonNullable<SyncRow['actions']>[number][]=[]
  const {status}=work
  const receiptNotRecorded=view?.kind==='claimed'&&!view.review.fence&&view.review.receipt.state!=='unknown'&&
    (status==='unknown'||JSON.stringify(view.review.receipt)!==JSON.stringify(view.review.previousReceipt))
  if(!receiptNotRecorded&&(status==='done'||status==='claimed'||status==='unsent'||status==='conflict'&&work.canRetryCommand))
    actions.push({id:'intent-retry',label:status==='done'?'Согласовать результат':'Повторить синхронизацию',disabled:!online})
  if(!online&&(status==='review'||status==='unsent'))
    actions.push({id:'intent-discard-local',label:'Снять неотправленную операцию'})
  if(status!=='done')actions.push({id:'intent-review',label:'Сверить с облаком',disabled:!online})
  const details:NonNullable<SyncRow['details']>[number][]=[]
  if(view?.kind==='claimed'){
    const {review}=view
    details.push({label:'Исход операции',value:review.receipt.state==='unknown'?'Неизвестен':
      'Подтверждённых эффектов: '+review.receipt.effects})
    for(const scope of review.comparison){
      const evidence=review.origins.find(origin=>origin.listId===scope.listId)
      const absent=evidence?.status==='merged'?'Список объединён':evidence?.status==='deleted'?'Список удалён':'Список недоступен'
      details.push({label:'Сохранённое намерение',value:scope.before.name+' · '+kindLabel(scope.before.kind)},
        {label:'Сейчас в облаке',value:scope.current?scope.current.name+' · '+kindLabel(scope.current.kind):absent})
      for(const item of scope.items){
        const show=(value:typeof item.before)=>value?[
          value.name,value.quantity===null?'':[value.quantity,value.unit].filter(Boolean).join(' '),
          value.purchased?'куплено':'не куплено',
        ].filter(Boolean).join(' · '):'нет в списке'
        details.push({label:'Изменение товара',value:show(item.before)+' → '+show(item.current)})
      }
    }
    if(!receiptNotRecorded&&!review.fence&&review.receipt.state!=='unknown'&&review.receipt.state!=='done'&&
      review.receipt.state!=='cancelled'&&review.receipt.effects===0&&!work.canRetryCommand)
      actions.push({id:'intent-cancel',label:'Отменить операцию',disabled:!online})
    if(!receiptNotRecorded&&!review.fence&&review.receipt.state!=='unknown'&&!work.canRetryCommand)for(const conflict of review.receipt.conflicts){
      const label=conflict.subject_kind==='list'?'Список':'Товар'
      // SQL observations are scope-bound: ordinary item conflicts have
      // observed.item; list/merge conflicts have observed[list_id].
      // Never use a different item's name for a destructive choice.
      const object=(value:unknown):Record<string,unknown>|undefined=>
        value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined
      const snapshot=object(conflict.observed)
      const list=object(snapshot?.[String(conflict.list_id)])
      const observed=conflict.subject_kind==='item'?
        object(snapshot?.item)??object(object(list?.items)?.[String(conflict.subject_id)]):list
      const scope=review.comparison.find(row=>row.listId===conflict.list_id)
      const item=scope?.items.find(row=>row.itemId===conflict.subject_id)
      const fallback=conflict.subject_kind==='item'?(item?.current?.name??item?.before?.name):
        (scope?.current?.name??scope?.before.name)
      const title=[observed?.name,snapshot?.name,fallback].find((value):value is string=>
        typeof value==='string'&&value.trim().length>0)??label
      for(const choice of conflict.choices as string[]){
        if(!Object.hasOwn(choiceLabels,choice))continue
        if(choice==='restore_list'&&cloudListEquivalenceEnabled()){
          const prefix='intent-restore:'+String(conflict.conflict_id)+':'+String(conflict.revision)+':'
          const restored=parseListRestoreReview(conflict,review.local)
          if(!restored)actions.push({id:prefix+'start',label:title+' · Восстановить пустой список',disabled:!online})
          else{
            const candidate=restored.candidate
            const description=(row:{symbol:string;name:string;kind:string})=>row.symbol+' '+row.name+' · '+kindLabel(row.kind)
            details.push({label:'Восстанавливаемый список',value:description(restored.incoming)},
              {label:'Существующий список',value:candidate?description(candidate):'Не найден'})
            if(restored.reason==='occupied')details.push({label:'Новое имя',value:'Уже занято. Выберите другое.'})
            if(restored.reason==='changed')details.push({label:'Сверка',value:'Свойства или идентификатор изменились. Подтвердите новый выбор.'})
            if(!candidate)actions.push({id:prefix+'create',label:'Создать отдельный пустой список',disabled:!online})
            else if(sameListProperties(restored.incoming,candidate))
              actions.push({id:prefix+'adopt_equivalent',label:'Использовать существующий список',disabled:!online})
            else actions.push(
              {id:prefix+'keep_existing',label:'Сохранить свойства существующего списка',disabled:!online},
              {id:prefix+'apply_incoming',label:'Применить свойства восстанавливаемого списка',disabled:!online},
              {id:prefix+'separate',label:'Сохранить оба списка',disabled:!online,
                nameInput:{initial:firstFreeListConflictName(restored.incoming.name,review.activeListNames)}})
          }
          continue
        }
        // A 060 observation is never executed through the legacy RPC.
        if(choice==='restore_list'&&conflict.restore_review!==undefined)continue
        actions.push({id:'intent-choice:'+String(conflict.conflict_id)+':'+choice,label:title+' · '+choiceLabels[choice],disabled:!online})
      }
    }
    if(!receiptNotRecorded&&!review.fence&&(review.receipt.state==='unknown'||review.origins.some(origin=>origin.expired===true)))
      actions.push({id:'intent-fence',label:'Запретить исполнение прежней операции',disabled:!online})
    if(review.canAcceptCurrent)actions.push({id:'intent-accept',label:'Принять состояние из облака',disabled:!online})
  }
  if(view?.kind==='unsent'){
    if(view.review.local.reason==='draft')details.push({label:'Исходный список',value:'Неотправленный черновик'})
    for(const old of [view.review.local.source,view.review.local.target]){
      if(!old)continue
      const list=view.review.server.find(change=>change.entity==='list'&&change.listId===old.listId)
      details.push({label:'Сохранённое намерение',value:old.name+' · '+kindLabel(old.kind)+' · товаров: '+old.items.length},
        {label:'Сейчас в облаке',value:list?.entity==='list'&&list.metadata
          ?list.metadata.name+' · '+kindLabel(list.metadata.kind)+' · товаров: '+view.review.server.filter(change=>change.entity==='item'&&change.listId===old.listId&&change.item).length
          :'Список недоступен'})
    }
    actions.push({id:'intent-discard',label:'Снять неотправленную операцию'})
  }
  return {...row,state:status==='conflict'?'conflict':row.state,details,actions}
}

export function projectLegacyIntentReview(row:SyncRow,view:LegacyListIntentReviewView|undefined,online:boolean):SyncRow{
  const actions=[{id:'legacy-intent-review',label:'Сверить с облаком',disabled:!online}]
  const description='Исход прежней операции не подтверждён. Сверка показывает текущее состояние списка.'
  if(!view)return {...row,description,actions}
  const details:NonNullable<SyncRow['details']>[number][]=[{label:'Исход операции',value:'Неизвестен'}]
  for(const old of [view.local.source,view.local.target]){
    if(!old)continue
    const list=view.server.find(change=>change.entity==='list'&&change.listId===old.listId)
    const current=view.server.flatMap(change=>change.entity==='item'&&change.listId===old.listId&&change.item?[change.item]:[])
    const before=(old.name??'Прежний список')+(old.kind?' · '+kindLabel(old.kind):'')
    details.push({label:'Сохранённое намерение',value:before+' · версия '+old.revision+' · товаров: '+old.itemIds.length},
      {label:'Сейчас в облаке',value:list?.entity==='list'&&list.metadata
        ? list.metadata.name+' · версия '+list.metadata.revision+' · товаров: '+current.length
        : 'Список недоступен'})
    const show=(name:string,quantity:number|null|undefined,unit:string|null|undefined,purchased:boolean)=>
      [name,quantity==null?'':[quantity,unit].filter(value=>value!=null).join(' '),purchased?'куплено':'не куплено']
        .filter(Boolean).join(' · ')
    const byId=new Map(current.map(item=>[item.id,item]))
    const savedById=new Map(old.items.map(item=>[item[0],item]))
    for(const id of old.itemIds){
      const saved=savedById.get(id),item=byId.get(id)
      details.push({label:'Сохранённый товар → сейчас',value:
        (saved?show(saved[1],saved[3],saved[4],saved[2]):'Сохранённый товар '+id)+' → '+
        (item?show(item.name,item.quantity,item.unit,item.purchased):'не виден в списке')})
    }
  }
  return {...row,description,details,actions}
}

export function projectLateOperation(row:SyncRow,view:LateReviewView|undefined,online:boolean):SyncRow{
  const actions:NonNullable<SyncRow['actions']>[number][]=[{id:'late-review',label:'Сверить с облаком',disabled:!online}]
  if(!view)return {...row,description:'Требуется сверка судьбы исходного объекта.',actions}
  const {review}=view
  const labels={unknown:'Неизвестна',active:'На месте',archived:'В архиве',deleted:'Удалён',
    moved:'Товар перемещён',merged:'Список объединён'}
  const details=[{label:'Судьба исходного объекта',value:labels[review.evidence.status]}]
  if(review.destination?.list)details.push({label:'Список-получатель',value:review.destination.list.name})
  if(review.evidence.status==='moved')details.push({label:'Перемещённый товар в облаке',
    value:review.destination?.item?.name??'Сейчас недоступен'})
  if(view.kind==='item'){
    const op=view.review.original.operation
    if(op.kind==='cloud-add'||op.kind==='cloud-update')
      details.push({label:'Сохранённое намерение',value:(view.review.original.following??op.item).name})
  }else{
    const {change}=view.review.original.change
    if(change.action==='rename'||change.action==='kind'||change.action==='symbol')details.push({label:'Сохранённое намерение',
      value:change.action==='rename'?change.name:change.action==='symbol'?change.symbol:kindLabel(change.kind)})
  }
  if(lateReviewCanAccept(view)){
    actions.push({id:'late-accept',label:'Принять состояние из облака',disabled:!online})
    const list=lateReviewDestination(view)
    if(list)actions.push({id:'late-copy',label:'Восстановить отдельную покупку в «'+list.name+'»',disabled:!online})
    if(view.kind==='list'&&view.review.original.change.change.action!=='reorder')
      actions.push({id:'late-restore-list',label:cloudListEquivalenceEnabled()?'Восстановить пустой список':'Создать отдельный пустой список',disabled:!online})
  }
  return {...row,details,actions}
}
