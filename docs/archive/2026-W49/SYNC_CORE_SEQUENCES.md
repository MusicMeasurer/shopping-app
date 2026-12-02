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

## Дополнительные графы: частичный результат и поздние подтверждения

1. Составное архивирование двух позиций, A без противоречий, B с конкурентными изменениями (не более двух ревизий). Отдельно пользовательский выбор относительно актуальной версии B, последующая правка, применение выбора, отмена до первого эффекта, повторы, независимая операция, terminal ack. Результат: 70 состояний, 442 переходов, 2 конечных исхода, 0 нарушений шести проверяемых условий. Устаревший выбор не архивирует новую версию; частичный результат сохраняется; после первого эффекта отмена не допускается. Модель рассматривает один вариант разрешения (явное архивирование текущей версии), не весь UI и не все допустимые решения. Запись архива представлена счётчиком, не проверены реальные payload/атомарность.
2. Два последовательных локальных изменения одной группы, повтор первой команды, запоздалый ack и feed, scope/network/restart. Результат: 68 состояний, 277 переходов, 1 конечный исход, 0 нарушений четырёх проверяемых условий. Значение local представлено порядковым номером намерения, а не данными; monotonic max — абстракция требуемого результата, не предложение алгоритма слияния всех полей. Допуск второй команды после квитанции первой — ограничение этой модели (согласованная причинность отправленной цепочки), не новая глобальная блокировка.

```js
function explore(initial,events,step,check,terminal){
 const list=[initial],seen=new Set([JSON.stringify(initial)]),bad=new Set(),ends=new Set();let edges=0;
 for(let i=0;i<list.length;i++){const s=list[i];if(terminal(s))ends.add(JSON.stringify(terminal(s)));
  for(const e of events){const n=step(s,e);if(!n)continue;edges++;for(const b of check(s,n,e))bad.add(b);
   const k=JSON.stringify(n);if(!seen.has(k)){seen.add(k);list.push(n)}
  }
 }
 return {states:list.length,edges,terminalOutcomes:ends.size,violations:[...bad]};
}
const clone=s=>JSON.parse(JSON.stringify(s));
const p0={a:'pending',b:'pending',rev:0,choice:null,archiveA:0,archiveB:0,cancelled:false,ind:false,ack:false};
const pe=['applyA','applyB','editB','chooseArchive','resolve','cancel','third','ack','restart'];
function ps(s,e){
 const n=clone(s),end=s.cancelled||(s.a==='done'&&s.b==='done');
 if(e==='applyA'){if(end||s.a==='done')return n;n.a='done';n.archiveA++}
 else if(e==='applyB'){if(end||s.b==='done')return n;if(s.rev===0){n.b='done';n.archiveB++}else n.b='conflict'}
 else if(e==='editB'){if(s.b==='done'||s.rev>=2)return null;n.rev++}
 else if(e==='chooseArchive'){if(s.cancelled||s.b!=='conflict')return null;n.choice=s.rev}
 else if(e==='resolve'){if(s.cancelled||s.b!=='conflict'||s.choice===null)return null;if(s.choice!==s.rev){n.choice=null;return n}n.b='done';n.archiveB++;n.choice=null}
 else if(e==='cancel'){if(end||s.archiveA||s.archiveB)return n;n.cancelled=true;n.choice=null}
 else if(e==='third')n.ind=true;
 else if(e==='ack'){if(!end)return null;n.ack=true}
 return n;
}
function pc(s,n,e){const a=[];
 if(n.archiveA>1||n.archiveB>1)a.push('duplicate');
 if(n.archiveA<s.archiveA||n.archiveB<s.archiveB)a.push('lost archive');
 if(n.cancelled&&(n.archiveA||n.archiveB))a.push('cancel after effect');
 if(e==='resolve'&&s.choice!==s.rev&&n.archiveB!==s.archiveB)a.push('stale choice applied');
 if(n.ack&&!n.cancelled&&!(n.a==='done'&&n.b==='done'))a.push('false parent success');
 if(s.ind&&!n.ind)a.push('lost independent effect');
 return a;
}
const pEnd=s=>s.ack&&s.ind?{cancelled:s.cancelled,a:s.archiveA,b:s.archiveB}:null;
const q0={server:0,local:0,queue:0,ack:0,feed:0,scope:true,online:true};
const qe=['edit1','edit2','send1','send2','ack1','ack2','pull','scope','net','restart'];
function qs(s,e){const n=clone(s);
 if(e==='edit1'){if(s.queue!==0||!s.scope)return null;n.queue=1;n.local=1}
 else if(e==='edit2'){if(s.queue!==1||!s.scope)return null;n.queue=2;n.local=2}
 else if(e.startsWith('send')){let i=Number(e.at(-1));if(!s.scope||!s.online||s.queue<i||s.server<i-1||(i===2&&s.ack<1))return null;n.server=Math.max(s.server,i)}
 else if(e.startsWith('ack')){let i=Number(e.at(-1));if(!s.scope||!s.online||s.server<i)return null;n.ack=Math.max(s.ack,i);n.local=Math.max(s.local,i)}
 else if(e==='pull'){if(!s.scope||!s.online)return null;n.feed=s.server;n.local=Math.max(s.local,s.server)}
 else if(e==='scope')n.scope=!s.scope;
 else if(e==='net')n.online=!s.online;
 return n;
}
function qc(s,n,e){const a=[];if(n.local<n.queue)a.push('local newer edit lost');if(n.ack>n.server)a.push('false ack');if(n.server<s.server||n.feed<s.feed||n.ack<s.ack)a.push('regression');if(!s.scope&&(e.startsWith('ack')||e==='pull'||e.startsWith('send'))&&JSON.stringify(n)!==JSON.stringify(s))a.push('foreign context');return a}
const qEnd=s=>s.queue===2&&s.ack===2&&s.feed===2?{server:s.server,local:s.local}:null;

console.log(explore(p0,pe,ps,pc,pEnd),explore(q0,qe,qs,qc,qEnd));
```

## Сверка перехода импорта с исходниками
На точной ревизии [14fee1c](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/cloud/drafts/057_e4_cloud_list_symbol.sql#L245-L353) импорт 057 принимает collisionMode separate/merge, использует отдельный receipt e4_guest_imports (owner+operation, fingerprint), подбирает список по имени и вставляет покупки напрямую; архивные записи получают новый operation_id, исторические name/completedAt берутся из источника. Следовательно, активный импорт необходимо пересмотреть относительно нового add-only требования. Исторический архив нельзя дедуплицировать по названию/содержимому: одинаковые покупки разных циклов — самостоятельные записи. Exact replay текущего импортного пакета защищён прежней квитанцией; безопасность при разделении на новые намерения или повторном переносе с другим ключом пока не доказана. Не утверждать дефект прежнего согласованного контракта или новый способ миграции. Конкурентный rename при новом архивировании и правило занятости имени остаются открытыми: данный SQL подтверждает только сохранение исторического имени при импорте. Поиск исходников в default branch не дал совпадений; полной сверки writers v2 не было.

Контрольная точка: 12 основных графов + 2 дополнительных; суммарно по независимым графам 38 314 состояний, 305 029 переходов, 0 найденных нарушений проверяемых условий. Полная модель многодевайсной причинности не завершена. Далее: namespace и старые/новые экземпляры, create→children→completion, архивный импорт, истечение доказательств, удаление аккаунта, переход старых операций. Не начинать код до итогового анализа и согласований.
