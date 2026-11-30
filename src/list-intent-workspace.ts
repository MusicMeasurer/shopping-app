import type { ListIntentReviewView } from './data/list-intent-integration'
import type { SyncRow } from './sync-workspace-model'
import type { SyncWork } from './data/list-sync-ledger'

const choiceLabels:Record<string,string>={preserve:'Сохранить',archive:'Переместить в архив',delete:'Удалить',
  accept_current:'Принять текущее состояние',restore_purchase:'Восстановить отдельную покупку',
  restore_list:'Восстановить отдельный список',replan_merge:'Пересмотреть объединение'}

const kindLabel=(kind:string)=>kind==='oneoff'?'разовый':'постоянный'

export function projectIntentReview(row:SyncRow,work:NonNullable<SyncWork['listIntent']>,view:ListIntentReviewView|undefined,online:boolean):SyncRow{
  const actions:NonNullable<SyncRow['actions']>[number][]=[]
  const {status}=work
  if(status==='done'||status==='claimed'||status==='unsent')
    actions.push({id:'intent-retry',label:status==='done'?'Согласовать результат':'Повторить синхронизацию',disabled:!online})
  if(status!=='done')actions.push({id:'intent-review',label:'Сверить с облаком',disabled:!online})
  const details:NonNullable<SyncRow['details']>[number][]=[]
  if(view?.kind==='claimed'){
    const {review}=view
    details.push({label:'Исход операции',value:review.receipt.state==='unknown'?'Неизвестен':
      'Подтверждённых эффектов: '+review.receipt.effects})
    for(const scope of review.comparison){
      details.push({label:'Сохранённое намерение',value:scope.before.name+' · '+kindLabel(scope.before.kind)},
        {label:'Сейчас в облаке',value:scope.current?scope.current.name+' · '+kindLabel(scope.current.kind):'Список недоступен'})
      for(const item of scope.items){
        const show=(value:typeof item.before)=>value?[
          value.name,value.quantity===null?'':[value.quantity,value.unit].filter(Boolean).join(' '),
          value.purchased?'куплено':'не куплено',
        ].filter(Boolean).join(' · '):'нет в списке'
        details.push({label:'Изменение товара',value:show(item.before)+' → '+show(item.current)})
      }
    }
    if(!review.fence&&review.receipt.state!=='unknown')for(const conflict of review.receipt.conflicts){
      const label=conflict.subject_kind==='list'?'Список':'Товар'
      const snapshot=conflict.observed as {name?:unknown}
      for(const choice of conflict.choices as string[]){
        if(!Object.hasOwn(choiceLabels,choice))continue
        const title=typeof snapshot.name==='string'?snapshot.name:label
        actions.push({id:'intent-choice:'+String(conflict.conflict_id)+':'+choice,label:title+' · '+choiceLabels[choice],disabled:!online})
      }
    }
    if(!review.fence&&(review.receipt.state==='unknown'||review.origins.some(origin=>origin.expired===true)))
      actions.push({id:'intent-fence',label:'Запретить исполнение прежней операции',disabled:!online})
    if(review.canAcceptCurrent)actions.push({id:'intent-accept',label:'Принять состояние из облака',disabled:!online})
  }
  if(view?.kind==='unsent'){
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
