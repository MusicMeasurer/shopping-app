# SYNC-CORE · Имена и причинно зависимые операции
03.12.2026 (календарь проекта). Продолжение [матрицы](SYNC_CORE_INTERACTIONS.md), [последовательностей](SYNC_CORE_SEQUENCES.md) и [модели v2](SYNC_CORE_MODEL.md#revision-2). Не технический проект, не разрешение на изменение протокола, не испытание приложения.

## 1. Сверка точной ревизии
Кандидат 14fee1c4eb0d735faf07ae98c837432dd30c8f0c.
- [item-names.ts](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/src/domain/item-names.ts): itemNameKey = trim, collapse whitespace, lowercase ru; sameItemSnapshot проверяет ID/поля для точного решения, не равнозначен пользовательской эквивалентности. Локально filterNewItemNames пропускает повтор имени, не суммирует.
- [storage.ts:27–45](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/src/data/storage.ts#L27-L45): listNameKey = trim/lowercase, локальные rename/add с занятым именем другого объекта запрещены. Не смешивать нормализацию списка и покупки. Полная SQL/client Unicode-эквивалентность не проверялась.
- [e4-list-equivalence.ts](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/src/data/e4-list-equivalence.ts): отдельные create/equivalent/conflict/adopted; выбор keep_existing/apply_incoming/separate; current target read по ID и owner после receipt; при изменении кандидата/занятом альтернативном имени отказ с повторной сверкой. Флаг эквивалентности сейчас зависит от cloudListSortEnabled(), что противоречит будущей независимости от облачной сортировки; зависимость потребуется убрать при реализации, не сейчас.
- [sync-account-drafts.ts](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/src/data/sync-account-drafts.ts): claim до отправки, сохранение receipt, read target, promotion; при открытом конфликте повторная сверка по feed, но при наличии completion автоматическое adoption запрещено.
- [storage.ts:2182–2283](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/src/data/storage.ts#L2182-L2283): promotion под транзакцией, проверка конфликтов/очередей, adoption блокируется при completion черновика или операции цели; fresh draft proof требует created, revision 0, пустой origin; дети получают устойчивые операции добавления. [account-batch.ts](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/src/data/account-batch.ts): recoverEquivalent обрабатывается отдельно от обычного batch, не обобщённая модель. Это точки будущего анализа унификации, не вывод о дефекте.
- [e4-cloud-list-operations.ts](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/src/data/e4-cloud-list-operations.ts): metadataIntentOutcome сравнивает поле, rename RPC использует expected_revision; полный SQL metadata writer не прочитан. Правило LWW для имён списков не утверждать по аналогии с покупкой.

## 2. Системное разделение наименований
Сравниваем в пределах владельца и логической области списка; имя — первый предметный признак, свойства — критерий эквивалентности результата. Техническая история и доказательства определяют допустимость применения конкретного старого намерения. Отдельные измерения: исходное имя, целевое имя, текущее имя, наличие другого экземпляра с целевым именем, фактическое состояние исходника, свойства кандидата, причинные связи и достоверность.
- Независимое создание/явное новое восстановление: свободно → новое; одноимённый с эквивалентными свойствами → подтверждение существующего результата; различия → прежний конфликт свойств. Удалённый исторический экземпляр не является активным кандидатом; повтор старой команды требует прежнего доказательства.
- Переименование уже существующего объекта не является созданием. Если другое имя занято другим активным объектом, не применять автоматическую эквивалентность независимого создания и не объединять. Действующий локальный запрет установлен; конкурентная синхронизация требует сохранения намерения и сверки, конкретный пользовательский выбор ещё не определён общим правилом.
- Сценарии: два независимых rename в свободное C; rename→create и create→rename; swap A↔B; rename цепочка A→B→C; delete→новое одноимённое создание→запоздалый edit/delete; изменение/удаление кандидата после просмотра конфликта; rename освобождает имя ранее заблокированного добавления; новый цикл покупок после архивирования. Последовательное осознанное «Новый список» с постфиксом отличается от независимого офлайн-create. Не вводить автопереименование/перестановку или массовую смену имён из частного сценария.
- Если название освободилось или свойства стали эквивалентны, автоматическое продолжение допустимо лишь при доказанно неизменном смысле намерения; не перепривязывать уже отправленные операции на новый одноимённый экземпляр.

### Перебор условных классов
Абстрактный декартов перебор: 2 вида сущности × 3 вида намерения × 4 состояния исходника × 4 состояния кандидата × 3 отношения свойств × 2 области доступа × 3 состояния доказательств. Структурно исключены несовместимые роли (например, rename нового субъекта). При free/unknown нет сравнения свойств. Упрощённая классификация не включает фактические последовательности rename, уникальность локальных имён, исторический archive, revision/clock, точные квитанции и динамику зависимости; fresh для нового добавления означает достаточность доказательства применимости, не обязательный исторический marker. Expired/missing в этом срезе означает отсутствие достаточного доказательства, а не запрет читать историческую квитанцию. Категории ordinary-edit/occupied-rename/missing-origin — открытые ветви для дальнейшей детализации.
Результаты: {
  "total": 336,
  "excluded": 1392,
  "counts": {
    "new": 4,
    "review": 134,
    "deny": 168,
    "equivalent": 4,
    "property-conflict": 4,
    "ordinary-edit": 8,
    "occupied-rename": 6,
    "missing-origin": 8
  },
  "violations": 0,
  "normalization": [
    {
      "a": "Молоко  сухое",
      "b": "Молоко сухое",
      "list": false,
      "item": true
    },
    {
      "a": "Молоко  сухое",
      "b": "Молоко сухое",
      "list": false,
      "item": true
    },
    {
      "a": "Молоко сухое",
      "b": "Молоко сухое",
      "list": false,
      "item": true
    }
  ]
}.
Это не исчерпывающий перебор достижимых состояний: 336 структурно допустимых строк классификации, 1392 исключено, 0 нарушений четырёх заданных условий. Normalization — сравнение JS-функций на выбранных строках, не тест SQL. Разница внутренних пробелов уже существует; не менять автоматически.

## 3. Цепочки create→children→completion
Составное намерение относится к зафиксированному составу, а не к текущему полному списку. Предметно независимое добавление C остаётся доступным. Для нового списка: подтверждение создания, добавления детей, доказательство результата, исполнение только исходного состава. При совпадении списка со старым облачным: доказать согласованный результат создания; добавления по общим правилам; чужие позиции вне исходного состава не затрагивать. Не переносить уже отправленное намерение на новый ID. При исчезновении цели сохранять незавершённое намерение, не воскрешать по имени. Техническая ошибка или неготовность предшественника — ожидание, не конфликт. Для импорта нет исходного намерения завершить/удалить; активные данные — только добавления.
 
Особый вопрос: если один ребёнок черновика признан эквивалентным существующей активной покупке и на черновике ранее подтверждено завершение, распространяется ли это старое намерение на эквивалентную позицию? Согласованное правило защищает независимые покупки, но требует уточнения границы «эквивалентная» vs «независимая» для причинно зависимого завершения. Прежняя реализация целиком блокирует adoption при queued completion; не утверждать, что это уже решено автоматически. Ни расширение scope, ни обязательное ручное подтверждение пока не утверждаем.

Графы моделируют 2 ребёнка (архив A, удаление B), третью независимую операцию, недоступность цели, срок, сеть, scope, повтор и отмену до эффекта. Различие веток:
- fresh: создан новый список;
- existing: принят эквивалентный список с независимой X, оба ребёнка новые;
- property-conflict: свойства списка различны, выбор ещё не смоделирован, дети не отправляются;
- equiv-item: A признана эквивалентной существующей Y, X вне состава; два исследуемых варианта review и allow (ни один не утверждён). review блокирует только спорный архив A, а не подтверждённое исполнение B; allow архивирует Y при совпадении. Отсутствие proof/исчезновение/истечение блокирует новые эффекты. Граф допускает только заранее доказанные наблюдения, не моделирует конкретный RPC и stale read. Состояние live=false не удаляет X в абстракции; X — контроль отсутствия эффекта старого намерения, а не модель фактического удаления списка. Нет отмены родительских add, только отмена completion; состояние ожидания выбора не следует трактовать как терминальный конфликт. Для property-conflict дополнительно надо моделировать все три разрешения; для equiv-item — актуальность исходного снимка и пользовательский выбор. 
Результаты:
| Цель | Вариант | Состояния | Переходы | Конечные наблюдения | Нарушения |
|---|---|---:|---:|---:|---:|
| fresh | review | 560 | 2670 | 2 | 0 |
| existing | review | 560 | 2670 | 2 | 0 |
| property-conflict | review | 96 | 438 | 1 | 0 |
| equiv-item | review | 464 | 2216 | 1 | 0 |
| equiv-item | allow | 560 | 2670 | 2 | 0 |
```json
[
  {
    "target": "fresh",
    "policy": "review",
    "states": 560,
    "edges": 2670,
    "outcomes": [
      [
        true,
        0,
        false,
        0
      ],
      [
        false,
        1,
        true,
        0
      ]
    ],
    "violations": [],
    "unresolved": 0
  },
  {
    "target": "existing",
    "policy": "review",
    "states": 560,
    "edges": 2670,
    "outcomes": [
      [
        true,
        0,
        false,
        0
      ],
      [
        false,
        1,
        true,
        0
      ]
    ],
    "violations": [],
    "unresolved": 0
  },
  {
    "target": "property-conflict",
    "policy": "review",
    "states": 96,
    "edges": 438,
    "outcomes": [
      [
        true,
        0,
        false,
        0
      ]
    ],
    "violations": [],
    "unresolved": 48
  },
  {
    "target": "equiv-item",
    "policy": "review",
    "states": 464,
    "edges": 2216,
    "outcomes": [
      [
        true,
        0,
        false,
        1
      ]
    ],
    "violations": [],
    "unresolved": 96
  },
  {
    "target": "equiv-item",
    "policy": "allow",
    "states": 560,
    "edges": 2670,
    "outcomes": [
      [
        true,
        0,
        false,
        1
      ],
      [
        false,
        1,
        true,
        0
      ]
    ],
    "violations": [],
    "unresolved": 0
  }
]
```
Вариант allow показывает возможность изменения судьбы существующей Y, чего нет в review; это различие предметного результата, а не доказательство корректности одного из вариантов. В обоих X не затронута. Графы искусственно не допускают повторный эффект и не доказывают атомарность или корректность приложения. Ограничения: scope не полное удаление аккаунта, нет реального feed и payload, нет stale decisions в этом графе (отдельный граф ранее), нет полных промежуточных предметных состояний.

## 4. Следующий шаг
Сопоставить весь класс занятых имён с правилами 01.12, LWW для товаров и отказом от ручного объединения; проанализировать полные варианты conflict resolution, причинные связи equivalent child и completion, архивный импорт, истечение исходного доказательства, удаление аккаунта, переход. Пока не менять требования без согласования. Два предметных вопроса для итогового согласования: коллизия rename с уже занятым именем при синхронизации, и судьба эквивалентного ребёнка в ранее подтверждённом завершении локального черновика. Для отличающейся пиктограммы в add-only переносе действующий общий выбор свойств уже согласован, если пользователь явно выбирает incoming, это не неявная правка; специальное правило не нужно. Историческое имя при конкурентном rename остаётся открытым, полный архивный writer не проверен. Не менять приложение/БД, GC, публикацию.

## Воспроизводимый код
```js
function modelNames(){
 const listKey=s=>s.trim().toLowerCase(),itemKey=s=>s.trim().replace(/\s+/gu,' ').toLocaleLowerCase('ru');
 const names=['Молоко',' молоко ','МОЛОКО','Молоко  сухое','Молоко сухое','Молоко\u00a0сухое','Молоко (2)','Кефир'];
 const normalization=names.flatMap((a,i)=>names.slice(i+1).map(b=>({a,b,list:listKey(a)===listKey(b),item:itemKey(a)===itemKey(b)})));
 const kinds=['list','item'],actions=['create','rename','restore'],origins=['new','live','deleted','unknown'],targets=['free','same','different','unknown'],props=['equal','different','unknown'],scope=['same','foreign'],evidence=['fresh','missing','expired'];
 const rows=[];let excluded=0;
 for(const k of kinds)for(const a of actions)for(const o of origins)for(const t of targets)for(const p of props)for(const s of scope)for(const e of evidence){
  // Origin denotes current evidence about the subject of this intent, not the name candidate.
  // Create is new; explicit restore uses proven deleted origin; rename can face disappearance.
  if((a==='create'&&o!=='new')||(a==='rename'&&o==='new')||(a==='restore'&&o!=='deleted')||(t==='same'&&(o!=='live'||a!=='rename'))||(t==='free'&&p!=='unknown')||(t==='unknown'&&p!=='unknown')){excluded++;continue}
  let result;
  if(s==='foreign')result='deny';
  else if(e!=='fresh'||o==='unknown'||t==='unknown')result='review';
  else if(a==='rename'&&o==='deleted')result='missing-origin';
  else if(a==='rename'&&t==='different')result='occupied-rename';
  else if(a==='rename')result='ordinary-edit';
  else if(t==='free')result='new';
  else if(p==='unknown')result='review';
  else if(p==='equal')result='equivalent';
  else result='property-conflict';
  rows.push({k,a,o,t,p,s,e,result});
 }
 const counts={};for(const r of rows)counts[r.result]=(counts[r.result]||0)+1;
 const violations=rows.filter(r=>(r.s==='foreign'&&r.result!=='deny')||(r.e!=='fresh'&&r.s==='same'&&r.result!=='review')||(r.a==='rename'&&r.t==='different'&&['new','equivalent'].includes(r.result))||(r.result==='equivalent'&&(r.t!=='different'||r.p!=='equal'||r.a==='rename')));
 return {total:rows.length,excluded,counts,violations:violations.length,normalization:normalization.filter(r=>r.list!==r.item)};
}
function dependencyGraph(target,policy){
 // target: fresh empty list vs existing (one independent purchase plus optional same-name matching purchase).
 // A/B are source children; completion requests archive A and delete B. Existing X must not be touched.
 // "review" is a retained unresolved product/contract boundary, not a chosen outcome.
 const init={list:'pending',a:'pending',b:'pending',doneA:false,doneB:false,archiveA:0,independentX:target==='fresh'?0:1,existingY:target==='equiv-item'?1:0,cancel:false,receipt:false,ind:false,net:true,scope:true,live:true,expired:false};
 const events=['list','a','b','completeA','completeB','cancel','receipt','third','net','scope','deleteTarget','expire','restart'];
 const states=[init],seen=new Set([JSON.stringify(init)]),bad=new Set(),ends=new Set();let edges=0;
 function step(s,e){
  const n={...s},ok=s.net&&s.scope,finished=s.cancel||(s.doneA&&s.doneB);
  if(e==='net')n.net=!s.net;
  else if(e==='scope')n.scope=!s.scope;
  else if(e==='restart'){}
  else if(e==='third'){if(!ok)return null;n.ind=true}
  else if(e==='expire'){n.expired=true}
  else if(e==='deleteTarget'){if(!ok||s.list!=='bound')return null;n.live=false}
  else if(e==='list'){
   if(!ok||s.expired||s.list!=='pending')return null;
   // If the properties differ, require a choice before any child can be attached.
   if(target==='property-conflict')n.list='conflict';else n.list='bound';
  } else if(e==='a'||e==='b'){
   if(!ok||s.expired||!s.live||s.list!=='bound'||s[e]!=='pending')return null;
   n[e]=e==='a'&&target==='equiv-item'?'equivalent':'added';
  } else if(e==='completeA'||e==='completeB'){
   const k=e==='completeA'?'a':'b',done=k==='a'?'doneA':'doneB';
   if(!ok||s.expired||!s.live||s.list!=='bound'||finished||s[done]||!['added','equivalent'].includes(s.a)||!['added','equivalent'].includes(s.b))return null;
   // Compare variants for the one disputed semantic case. Neither is adopted.
   if(s[k]==='equivalent'&&policy==='review')return null;
   n[done]=true;
   if(k==='a'){n.archiveA++;if(s.a==='equivalent')n.existingY=0;}
  } else if(e==='cancel'){if(!ok||finished||s.doneA||s.doneB)return null;n.cancel=true}
  else if(e==='receipt'){if(!ok||!finished)return null;n.receipt=true}
  return n;
 }
 for(let i=0;i<states.length;i++){
  const s=states[i];if(s.receipt&&s.ind)ends.add(JSON.stringify([s.cancel,s.archiveA,s.doneB,s.existingY]));
  for(const e of events){const n=step(s,e);if(!n)continue;edges++;
   if(n.archiveA>1||n.archiveA<s.archiveA)bad.add('archive duplicate/regression');
   if(n.independentX!==init.independentX)bad.add('outside scope');
   if(n.cancel&&(n.doneA||n.doneB))bad.add('cancel after effect');
   if(n.receipt&&!n.cancel&&!(n.doneA&&n.doneB))bad.add('false terminal');
   if((e==='a'||e==='b')&&(!s.live||s.list!=='bound'))bad.add('unbound child');
   if(e.startsWith('complete')&&(!s.live||s.expired||!s.scope||!s.net))bad.add('unsafe completion');
   if(e.startsWith('complete')&&s.a==='equivalent'&&policy==='review'&&n.existingY!==s.existingY)bad.add('unapproved equivalent effect');
   const k=JSON.stringify(n);if(!seen.has(k)){seen.add(k);states.push(n)}
  }
 }
 return {target,policy,states:states.length,edges,outcomes:[...ends].map(JSON.parse),violations:[...bad],unresolved:states.filter(s=>s.list==='conflict'||s.a==='equivalent'&&!s.doneA&&!s.cancel&&policy==='review').length};
}
console.log(modelNames(), [['fresh','review'],['existing','review'],['property-conflict','review'],['equiv-item','review'],['equiv-item','allow']].map(([t,p])=>dependencyGraph(t,p)));
```

## 5. Конкретные последовательности пространства имён
Дополнительный перебор 7 конечных сценариев и 16 допустимых порядков доставки с ограничением delete→recreate для повторного имени. Условные свойства create считаются равными, names уже нормализованы; metadata LWW, exact replay, конфликты свойств, принятие решения и rebind не моделируются. occupied-review и missing-origin-review — классификация незавершённых ситуаций, не утверждение нового UX. Delete — доказанное удаление конкретного исходного объекта; поздняя операция не уничтожает вновь созданный экземпляр по имени. В сценарии name-freed повторное наблюдение только фиксирует готовность к продолжению, не выбирает контракт. Нет нарушения уникальности имён/потери нового одноимённого экземпляра в данном эталоне. При swap оба целевых имени заняты, прежние требования не задают атомарную перестановку; не вводить специальный механизм без решения. При двух независимых rename в свободное C один занимает имя, второй сохраняет незавершённое намерение; результат выбора не утверждён. Rename→create и create→rename различаются по предметной семантике: независимое новое добавление может признать эквивалентный результат, переименование существующего объекта не должно незаметно поглотить его. Существующее требование автоматической сверки позволяет продолжить при освобождении имени только если исходная цель и доказательства остаются применимы.

```json
[
  {
    "id": "rename-collision",
    "histories": [
      {
        "order": [
          1,
          2
        ],
        "outcomes": [
          "renamed",
          "occupied-review"
        ],
        "live": [
          [
            "A",
            "c"
          ],
          [
            "B",
            "b"
          ]
        ],
        "ready": []
      },
      {
        "order": [
          2,
          1
        ],
        "outcomes": [
          "occupied-review",
          "renamed"
        ],
        "live": [
          [
            "A",
            "a"
          ],
          [
            "B",
            "c"
          ]
        ],
        "ready": []
      }
    ],
    "bad": 0
  },
  {
    "id": "rename-swap",
    "histories": [
      {
        "order": [
          1,
          2
        ],
        "outcomes": [
          "occupied-review",
          "occupied-review"
        ],
        "live": [
          [
            "A",
            "a"
          ],
          [
            "B",
            "b"
          ]
        ],
        "ready": []
      },
      {
        "order": [
          2,
          1
        ],
        "outcomes": [
          "occupied-review",
          "occupied-review"
        ],
        "live": [
          [
            "A",
            "a"
          ],
          [
            "B",
            "b"
          ]
        ],
        "ready": []
      }
    ],
    "bad": 0
  },
  {
    "id": "rename-create",
    "histories": [
      {
        "order": [
          1,
          2
        ],
        "outcomes": [
          "renamed",
          "equivalent-name-and-assumed-equal-properties"
        ],
        "live": [
          [
            "A",
            "c"
          ]
        ],
        "ready": []
      },
      {
        "order": [
          2,
          1
        ],
        "outcomes": [
          "occupied-review",
          "created"
        ],
        "live": [
          [
            "A",
            "a"
          ],
          [
            "C",
            "c"
          ]
        ],
        "ready": []
      }
    ],
    "bad": 0
  },
  {
    "id": "name-freed",
    "histories": [
      {
        "order": [
          1,
          2
        ],
        "outcomes": [
          "occupied-review",
          "renamed"
        ],
        "live": [
          [
            "A",
            "a"
          ],
          [
            "B",
            "c"
          ]
        ],
        "ready": [
          0
        ]
      },
      {
        "order": [
          2,
          1
        ],
        "outcomes": [
          "renamed",
          "renamed"
        ],
        "live": [
          [
            "A",
            "b"
          ],
          [
            "B",
            "c"
          ]
        ],
        "ready": []
      }
    ],
    "bad": 0
  },
  {
    "id": "same-new",
    "histories": [
      {
        "order": [
          1,
          2
        ],
        "outcomes": [
          "created",
          "equivalent-name-and-assumed-equal-properties"
        ],
        "live": [
          [
            "A",
            "a"
          ]
        ],
        "ready": []
      },
      {
        "order": [
          2,
          1
        ],
        "outcomes": [
          "equivalent-name-and-assumed-equal-properties",
          "created"
        ],
        "live": [
          [
            "B",
            "a"
          ]
        ],
        "ready": []
      }
    ],
    "bad": 0
  },
  {
    "id": "delete-recreate-old-rename",
    "histories": [
      {
        "order": [
          1,
          2,
          3
        ],
        "outcomes": [
          "deleted",
          "created",
          "missing-origin-review"
        ],
        "live": [
          [
            "B",
            "a"
          ]
        ],
        "ready": []
      },
      {
        "order": [
          1,
          3,
          2
        ],
        "outcomes": [
          "deleted",
          "created",
          "missing-origin-review"
        ],
        "live": [
          [
            "B",
            "a"
          ]
        ],
        "ready": []
      },
      {
        "order": [
          3,
          1,
          2
        ],
        "outcomes": [
          "deleted",
          "created",
          "renamed"
        ],
        "live": [
          [
            "B",
            "a"
          ]
        ],
        "ready": []
      }
    ],
    "bad": 0
  },
  {
    "id": "delete-recreate-old-delete",
    "histories": [
      {
        "order": [
          1,
          2,
          3
        ],
        "outcomes": [
          "deleted",
          "created",
          "already-deleted"
        ],
        "live": [
          [
            "B",
            "a"
          ]
        ],
        "ready": []
      },
      {
        "order": [
          1,
          3,
          2
        ],
        "outcomes": [
          "deleted",
          "created",
          "already-deleted"
        ],
        "live": [
          [
            "B",
            "a"
          ]
        ],
        "ready": []
      },
      {
        "order": [
          3,
          1,
          2
        ],
        "outcomes": [
          "already-deleted",
          "created",
          "deleted"
        ],
        "live": [
          [
            "B",
            "a"
          ]
        ],
        "ready": []
      }
    ],
    "bad": 0
  }
]
```

```js
function nameSequences(){
 const cases=[
 {id:'rename-collision',initial:[['A','a'],['B','b']],ops:[['rename','A','c'],['rename','B','c']]},
 {id:'rename-swap',initial:[['A','a'],['B','b']],ops:[['rename','A','b'],['rename','B','a']]},
 {id:'rename-create',initial:[['A','a']],ops:[['rename','A','c'],['create','C','c']]},
 {id:'name-freed',initial:[['A','a'],['B','b']],ops:[['rename','A','b'],['rename','B','c']]},
 {id:'same-new',initial:[],ops:[['create','A','a'],['create','B','a']]},
 {id:'delete-recreate-old-rename',initial:[['A','a']],ops:[['delete','A'],['create','B','a'],['rename','A','b']],deps:[[0,1]]},
 {id:'delete-recreate-old-delete',initial:[['A','a']],ops:[['delete','A'],['create','B','a'],['delete','A']],deps:[[0,1]]}
 ];
 function perm(xs){return xs.length===0?[[]]:xs.flatMap(x=>perm(xs.filter(y=>y!==x)).map(p=>[x,...p]))}
 const results=[];
 for(const c of cases){const histories=[];let bad=0;
 for(const p of perm(c.ops.map((_,i)=>i)).filter(p=>(c.deps||[]).every(([a,b])=>p.indexOf(a)<p.indexOf(b)))){
 const live=new Map(c.initial),dead=new Set(),out=[];
 function apply(i){const [op,id,name]=c.ops[i];const occupied=[...live].find(([k,n])=>n===name&&k!==id);
 if(op==='create'){if(occupied)return 'equivalent-name-and-assumed-equal-properties';live.set(id,name);return 'created'}
 if(op==='delete'){if(dead.has(id))return 'already-deleted';if(!live.has(id))return 'review';live.delete(id);dead.add(id);return 'deleted'}
 if(!live.has(id))return 'missing-origin-review';
 if(occupied)return 'occupied-review';
 if(live.get(id)===name)return 'satisfied';live.set(id,name);return 'renamed'}
 for(const i of p)out[i]=apply(i);
 // A second observation of a blocked rename can establish that the desired
 // name is free; record readiness only, without selecting execution policy.
 const ready=out.map((x,i)=>x==='occupied-review'&&live.has(c.ops[i][1])&&![...live].some(([k,n])=>k!==c.ops[i][1]&&n===c.ops[i][2])?i:null).filter(x=>x!==null);
 if(new Set(live.values()).size!==live.size)bad++;
 if(c.id.startsWith('delete-recreate')&&live.get('B')!=='a')bad++;
 histories.push({order:p.map(i=>i+1),outcomes:out,live:[...live].sort(),ready});
 }
 results.push({id:c.id,histories,bad});
 }
 return results;
}
console.log(nameSequences());
```

**Ограничение конкретного перебора:** delete в nameSequences — уже допустимый и доказанный эффект удаления, а не классификатор конкурентного удаления против правки. Если предшествующее rename затрагивает значимые свойства исходника, применяются общие правила сравнения результата/конфликта, которые этот срез не проверяет. Следовательно, истории с rename до delete нельзя считать доказательством допустимости автоматического удаления после переименования. Также исходы equivalent для create предполагают совпадение всех пользовательских свойств, а не только имени. Итог среза: 336 условных строк, 16 конкретных порядков в 7 сценариях, 5 графов зависимых операций (2 240 состояний, 10 664 перехода; без нарушений заданных условий). Не суммировать эти неоднородные показатели с прежней картой 267 ячеек как показатель общей полноты. Открытые семантические ветви сохранены, реализация не начата.
