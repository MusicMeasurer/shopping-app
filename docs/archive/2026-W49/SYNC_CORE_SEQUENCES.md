# SYNC-CORE — многодевайсная модель, первый срез
03.12.2026 (календарь проекта). Основа: [матрица](SYNC_CORE_INTERACTIONS.md), [модель v2](SYNC_CORE_MODEL.md#revision-2), [требования](../../01_REQUIREMENTS.md). Это абстрактная проверка согласованных правил, не испытание реализации.

## Границы модели
Два конкурирующих намерения A/B и независимое третье C. Серверный результат отдельно от локального получения квитанции. Перебираются обе очередности серверного исполнения, отложенные квитанции, повторные доставки, обмен после commit, независимое получение feed, потеря/возврат связи, смена активной области и перезапуск как сохранение состояния. C — абстрактное независимое намерение, всегда доступное; не модель трёх физических устройств. Серверный commit атомарен в эталоне, не доказано для приложения. Фактический результат исполнения запоминается; отсутствие ack не равно отказу. Rank A<B — заранее выбранные метки изменения, не очередность доставки. Scope означает допустимость текущего аккаунта, не удаление аккаунта. Для cancel моделируется только разрешённая отмена архивирования до эффекта/гонка с выполнением. Граф конечен, повторные события с неизменным состоянием считаются самопереходами. Cursor — монотонная абстрактная версия, не содержимое feed. Вариант «новый цикл» представляет новую позицию после подтверждённого архивирования как distinct other, не проверяет дедупликацию по имени в реализации.

## Результаты BFS
| Сценарий | Состояния | Переходы | Различные конечные наблюдения | Нарушения |
|---|---:|---:|---:|---:|
| field | 3400 | 27020 | 2 | 0 |
| fields | 2088 | 16484 | 1 | 0 |
| same-add | 3400 | 27020 | 2 | 0 |
| different-add | 3400 | 27020 | 2 | 0 |
| delete-edit | 3400 | 27020 | 2 | 0 |
| delete-delete | 3400 | 27020 | 2 | 0 |
| archive-delete | 3400 | 27020 | 2 | 0 |
| archive-archive | 3400 | 27020 | 2 | 0 |
| archive-edit | 3400 | 27020 | 2 | 0 |
| archive-then-add | 1736 | 13696 | 1 | 0 |
| complete-new | 2088 | 16484 | 1 | 0 |
| cancel-race | 5064 | 41486 | 3 | 0 |
| Сумма по независимым графам | 38176 | 304310 | — | 0 |

Проверяемые свойства: отсутствие повторного эффекта уже принятого ключа и повторной записи архива той же позиции, сохранность архива, монотонность курсора, отсутствие квитанции без серверного результата, защита от приёма квитанции чужого контекста, независимое третье действие, ожидаемые предметные результаты выбранных сценариев. Это свойства эталона; многие следуют из самой модели. Не считать число состояний показателем покрытия реального приложения. Конечный результат здесь означает все три серверных исхода, в том числе сохранённый конфликт, а не обязательное разрешение/локальную актуальность.

```json
[
  {
    "id": "field",
    "states": 3400,
    "edges": 27020,
    "outcomes": 2,
    "violations": [],
    "summary": [
      {
        "fate": "active",
        "qty": 3,
        "mark": false,
        "archive": 0,
        "other": 0,
        "result": [
          "applied",
          "applied"
        ]
      },
      {
        "fate": "active",
        "qty": 3,
        "mark": false,
        "archive": 0,
        "other": 0,
        "result": [
          "superseded",
          "applied"
        ]
      }
    ]
  },
  {
    "id": "fields",
    "states": 2088,
    "edges": 16484,
    "outcomes": 1,
    "violations": [],
    "summary": [
      {
        "fate": "active",
        "qty": 2,
        "mark": true,
        "archive": 0,
        "other": 0,
        "result": [
          "applied",
          "applied"
        ]
      }
    ]
  },
  {
    "id": "same-add",
    "states": 3400,
    "edges": 27020,
    "outcomes": 2,
    "violations": [],
    "summary": [
      {
        "fate": "active",
        "qty": 2,
        "mark": false,
        "archive": 0,
        "other": 0,
        "result": [
          "applied",
          "equivalent"
        ]
      },
      {
        "fate": "active",
        "qty": 2,
        "mark": false,
        "archive": 0,
        "other": 0,
        "result": [
          "equivalent",
          "applied"
        ]
      }
    ]
  },
  {
    "id": "different-add",
    "states": 3400,
    "edges": 27020,
    "outcomes": 2,
    "violations": [],
    "summary": [
      {
        "fate": "active",
        "qty": 2,
        "mark": false,
        "archive": 0,
        "other": 0,
        "result": [
          "applied",
          "conflict"
        ]
      },
      {
        "fate": "active",
        "qty": 3,
        "mark": false,
        "archive": 0,
        "other": 0,
        "result": [
          "conflict",
          "applied"
        ]
      }
    ]
  },
  {
    "id": "delete-edit",
    "states": 3400,
    "edges": 27020,
    "outcomes": 2,
    "violations": [],
    "summary": [
      {
        "fate": "deleted",
        "qty": 1,
        "mark": false,
        "archive": 0,
        "other": 0,
        "result": [
          "applied",
          "conflict"
        ]
      },
      {
        "fate": "active",
        "qty": 2,
        "mark": false,
        "archive": 0,
        "other": 0,
        "result": [
          "conflict",
          "applied"
        ]
      }
    ]
  },
  {
    "id": "delete-delete",
    "states": 3400,
    "edges": 27020,
    "outcomes": 2,
    "violations": [],
    "summary": [
      {
        "fate": "deleted",
        "qty": 1,
        "mark": false,
        "archive": 0,
        "other": 0,
        "result": [
          "applied",
          "equivalent"
        ]
      },
      {
        "fate": "deleted",
        "qty": 1,
        "mark": false,
        "archive": 0,
        "other": 0,
        "result": [
          "equivalent",
          "applied"
        ]
      }
    ]
  },
  {
    "id": "archive-delete",
    "states": 3400,
    "edges": 27020,
    "outcomes": 2,
    "violations": [],
    "summary": [
      {
        "fate": "archived",
        "qty": 1,
        "mark": false,
        "archive": 1,
        "other": 0,
        "result": [
          "applied",
          "archive-priority"
        ]
      },
      {
        "fate": "deleted",
        "qty": 1,
        "mark": false,
        "archive": 0,
        "other": 0,
        "result": [
          "conflict",
          "applied"
        ]
      }
    ]
  },
  {
    "id": "archive-archive",
    "states": 3400,
    "edges": 27020,
    "outcomes": 2,
    "violations": [],
    "summary": [
      {
        "fate": "archived",
        "qty": 1,
        "mark": false,
        "archive": 1,
        "other": 0,
        "result": [
          "applied",
          "equivalent"
        ]
      },
      {
        "fate": "archived",
        "qty": 1,
        "mark": false,
        "archive": 1,
        "other": 0,
        "result": [
          "equivalent",
          "applied"
        ]
      }
    ]
  },
  {
    "id": "archive-edit",
    "states": 3400,
    "edges": 27020,
    "outcomes": 2,
    "violations": [],
    "summary": [
      {
        "fate": "archived",
        "qty": 1,
        "mark": false,
        "archive": 1,
        "other": 0,
        "result": [
          "applied",
          "conflict"
        ]
      },
      {
        "fate": "active",
        "qty": 2,
        "mark": false,
        "archive": 0,
        "other": 0,
        "result": [
          "conflict",
          "applied"
        ]
      }
    ]
  },
  {
    "id": "archive-then-add",
    "states": 1736,
    "edges": 13696,
    "outcomes": 1,
    "violations": [],
    "summary": [
      {
        "fate": "archived",
        "qty": 1,
        "mark": false,
        "archive": 1,
        "other": 1,
        "result": [
          "applied",
          "applied"
        ]
      }
    ]
  },
  {
    "id": "complete-new",
    "states": 2088,
    "edges": 16484,
    "outcomes": 1,
    "violations": [],
    "summary": [
      {
        "fate": "archived",
        "qty": 1,
        "mark": false,
        "archive": 1,
        "other": 1,
        "result": [
          "applied",
          "applied"
        ]
      }
    ]
  },
  {
    "id": "cancel-race",
    "states": 5064,
    "edges": 41486,
    "outcomes": 3,
    "violations": [],
    "summary": [
      {
        "fate": "archived",
        "qty": 1,
        "mark": false,
        "archive": 1,
        "other": 0,
        "result": [
          "applied",
          "conflict"
        ]
      },
      {
        "fate": "active",
        "qty": 1,
        "mark": true,
        "archive": 0,
        "other": 0,
        "result": [
          "conflict",
          "applied"
        ]
      },
      {
        "fate": "active",
        "qty": 1,
        "mark": true,
        "archive": 0,
        "other": 0,
        "result": [
          "cancelled",
          "applied"
        ]
      }
    ]
  }
]
```

## Выводы
- Независимость, эквивалентность и LWW дают одинаковый пользовательский результат при разных порядках доставки, но квитанции операций могут отличаться.
- Не все согласованные исходы коммутативны: archive-first имеет приоритет подтверждённого архива; delete-first при позднем архивировании требует выбора. Не требовать искусственной независимости от порядка там, где это противоречит требованиям.
- Конфликт удаления и правки сохраняется независимо от порядка, хотя активное состояние к моменту обнаружения различается. Не превращать сохранённый конфликт в потерю намерения. В эталоне conflict обозначает требуемый статус, не содержит сохранённого payload/решения.
- Отмена после начала обмена зависит от подтверждённого результата, а не локального факта нажатия кнопки. Независимая C не зависит от спорной позиции A/B.
- Новая покупка/новый цикл после подтверждённого архива и независимая покупка вне снимка завершения не должны поглощаться старым намерением. Архив не дедуплицируется по одинаковому пользовательскому содержимому.

## Следующий срез / ограничения
Нужны: полная матрица конкретных имён (создание, rename, restore, удаление и повторное имя); конкретные дочерние эффекты составного намерения, partial и гонка отмены; зависимая операция create→children→completion; stale choice и обновление наблюдения; долговременная неопределённость/истечение доказательств, late reply против нового локального изменения и feed; account deletion и импорт архивной истории. Модель не покрывает эти случаи и не задаёт новый контракт. Не начинать реализацию. Состояние полигона не проверялось, код приложения и БД не изменялись.

## Воспроизводимая модель
```js
const scenarios=[
 {id:'field',a:'qty2',b:'qty3',expected:'qty3'},
 {id:'fields',a:'qty2',b:'mark',expected:'qty2+mark'},
 {id:'same-add',a:'add2',b:'add2',initial:'absent',expected:'one'},
 {id:'different-add',a:'add2',b:'add3',initial:'absent',expected:'conflict'},
 {id:'delete-edit',a:'delete',b:'qty2',expected:'conflict'},
 {id:'delete-delete',a:'delete',b:'delete',expected:'deleted'},
 {id:'archive-delete',a:'archive',b:'delete',expected:'order-sensitive'},
 {id:'archive-archive',a:'archive',b:'archive',expected:'one-archive'},
 {id:'archive-edit',a:'archive',b:'qty2',expected:'conflict'},
 {id:'archive-then-add',a:'archive',b:'new-add',expected:'new-cycle',depends:true},
 {id:'complete-new',a:'archive',b:'independent-add',expected:'archive+new'},
 {id:'cancel-race',a:'archive',b:'mark',expected:'race',cancel:true}
];
const copy=x=>JSON.parse(JSON.stringify(x));
function initial(c){return {d:{fate:c.initial||'active',qty:1,mark:false,archive:0,other:0,rank:0},server:[null,null,null],ack:[false,false,false],cursor:[0,0],rev:0,online:[true,true],scope:true,ind:0,cancel:false};}
function apply(d,op,rank){
 let r='applied';
 if(op==='third'){return 'applied'}
 if(op==='qty2'||op==='qty3'){
  if(d.fate!=='active')return 'conflict';
  let q=op==='qty2'?2:3;
  if(rank>=d.rank){d.qty=q;d.rank=rank}else r='superseded';
 }else if(op==='mark'){if(d.fate!=='active')return 'conflict';d.mark=true}
 else if(op==='add2'||op==='add3'){let q=op==='add2'?2:3;if(d.fate==='absent'){d.fate='active';d.qty=q;d.rank=0}else if(d.fate==='active'&&d.qty===q)r='equivalent';else r='conflict'}
 else if(op==='delete'){if(d.fate==='archived')r='archive-priority';else if(d.fate==='deleted')r='equivalent';else if(d.qty!==1||d.mark)r='conflict';else d.fate='deleted'}
 else if(op==='archive'){if(d.fate==='archived')r='equivalent';else if(d.fate==='deleted'||d.qty!==1||d.mark)r='conflict';else {d.fate='archived';d.archive++}}
 else if(op==='new-add'){if(d.fate!=='archived')return 'conflict';d.other=1}
 else if(op==='independent-add'){d.other=1}
 return r;
}
function explore(c){
 const states=[initial(c)],seen=new Set([JSON.stringify(states[0])]);let edges=0,violations=new Set(),ends=new Set(),witness={};
 function check(s,n,e){
  if(n.d.archive>1)violations.add('duplicate archive');
  if(n.ind>1)violations.add('duplicate independent');
  if(n.d.archive<s.d.archive)violations.add('archive mutated');
  if(n.cursor.some((v,i)=>v<s.cursor[i]))violations.add('cursor regressed');
  if(n.ack.some((v,i)=>v&&!n.server[i]))violations.add('false receipt');
  if(!s.scope&&e==='ack0'&&n.ack[0]!==s.ack[0])violations.add('foreign ack');
  if(e.startsWith('commit')&&s.server[Number(e.at(-1))]&&JSON.stringify(n.d)!==JSON.stringify(s.d))violations.add('replay effect');
 }
 const ev=['commit0','commit1','commit2','ack0','ack1','ack2','pull0','pull1','net0','net1','scope','restart','cancel'];
 for(let i=0;i<states.length;i++){const s=states[i];if(s.server.every(Boolean)){
  const end=JSON.stringify({d:s.d,result:s.server,ind:s.ind});ends.add(end);if(!witness[end])witness[end]=true;
 }
 for(const e of ev){
  const n=copy(s), j=Number(e.at(-1));let ok=true;
  if(e.startsWith('commit')){
   if(j<2&&(!s.online[j]||(j===0&&!s.scope)))ok=false;
   else if(j===1&&c.depends&&s.server[0]!=='applied')ok=false;
   else if(!s.server[j]){if(j===0&&s.cancel)n.server[0]='cancelled';else if(j===2){n.ind++;n.server[2]='applied'}else n.server[j]=apply(n.d,j===0?c.a:c.b,j+1);n.rev++;}
  }else if(e.startsWith('ack')){if(!s.server[j]||(j<2&&!s.online[j])||(j===0&&!s.scope))ok=false;else n.ack[j]=true;}
  else if(e.startsWith('pull')){if(!s.online[j]||(j===0&&!s.scope))ok=false;else n.cursor[j]=s.rev}
  else if(e.startsWith('net'))n.online[j]=!s.online[j];
  else if(e==='scope')n.scope=!s.scope;
  else if(e==='cancel'){if(!c.cancel||!s.scope||!s.online[0])ok=false;else if(!s.server[0]){n.cancel=true;n.server[0]='cancelled';n.rev++}}
  if(!ok)continue;edges++;check(s,n,e);const k=JSON.stringify(n);if(!seen.has(k)){seen.add(k);states.push(n)}
 }}
 const outcomes=[...ends].map(JSON.parse);
 for(const o of outcomes){const d=o.d,r=o.result;if(o.ind!==1)violations.add('independent incomplete');
  if(c.expected==='qty3'&&d.qty!==3)violations.add('LWW');
  if(c.expected==='qty2+mark'&&(d.qty!==2||!d.mark))violations.add('lost field');
  if(c.expected==='one'&&(d.fate!=='active'||d.qty!==2||!r.includes('equivalent')))violations.add('same add');
  if(c.expected==='conflict'&&!r.includes('conflict'))violations.add('lost conflict');
  if(c.expected==='deleted'&&(d.fate!=='deleted'||!r.includes('equivalent')))violations.add('delete');
  if(c.expected==='one-archive'&&(d.archive!==1||!r.includes('equivalent')))violations.add('archive');
  if(['new-cycle','archive+new'].includes(c.expected)&&(d.archive!==1||d.other!==1))violations.add('new position lost');
  if(c.expected==='order-sensitive'&&!((d.fate==='archived'&&r.includes('archive-priority'))||(d.fate==='deleted'&&r.includes('conflict'))))violations.add('archive/delete policy');
  if(c.expected==='race'&&r[0]==='cancelled'&&d.archive!==0)violations.add('cancel effect');
 }
 return {id:c.id,states:states.length,edges,outcomes:outcomes.length,violations:[...violations],summary:outcomes.map(o=>({fate:o.d.fate,qty:o.d.qty,mark:o.d.mark,archive:o.d.archive,other:o.d.other,result:o.result.slice(0,2)}))};
}

console.log(scenarios.map(explore));
```
