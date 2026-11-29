# 2026-W49 · Испытания ShoppingApp

[Архив](../INDEX.md) · [Основной журнал](../../05_DEV_LOG.md)

<a name="sync-ui-task-3-targeted-acceptance"></a>

## 30.11 · SYNC-UI — завершение автоматической приёмки, контрольная точка

- Пользователь поручил сверить реорганизацию и закончить задачу 3 по инструкции 1. В main b075316a независимо восстановлены и побайтно сравнены с исходным c6c28ee все 328 разделов журнала, преамбула и старый START_HERE по MIGRATION_MAP (330 записей всего, без пропусков и расхождений). Compare c6c28ee..b075316a — 30 изменённых файлов только docs/, требования/архитектура/план/физическая приёмка неизменны. Прежняя W48 завершена итогом реорганизации; текущая запись W49 по календарю проекта Asia/Vladivostok.
- Рабочая ветка feature/e4-accepted-reintegration, исходный [16fe1dc](https://github.com/MusicMeasurer/shopping-app/commit/16fe1dc075e5ee6940ee1723f484774553192c1f) — CI/Hosted success, [предыдущие доказательства](../2026-W48/TEST_RESULTS.md#log-328-h1). Код проверен против плана 3–5 и правил 16:10/22:48. Единый экран, три входа, группы и счётчик, видимость, сохранение контекста, доступ к операциям, оба режима конфликтов/уведомлений подтверждены прежними проверками и кодом. Существующий контракт не заменять серверной моделью 4.1–4.3.
- Остаток: прерывание 3 s успеха новой работой, общий экран в обоих стилях и дополнительные проверки барьера обычных действий при частичном архивировании, независимость другого списка. [3e84a45](https://github.com/MusicMeasurer/shopping-app/commit/3e84a45da7cf0a0acf130f2176ae006b9d57e0fb) содержит только tests/account-email.spec.ts и tests/e4.spec.ts. Новый тест имитирует поздний callback отправки формы (не физический клик сквозь modal), фактическая очередь/ledger и удержанный mock RPC должны показать незавершённую операцию и сохранение экрана за прежним дедлайном. Проверка обоих стилей и возврата; расширена существующая проверка блокировок и restart.
- Полные рекурсивные деревья Git обоих SHA (440 записей каждое, не truncated) сравнены: ровно два изменённых файла тестов, нет добавленных/удалённых путей. Прежние hosted workflows и команды не используют эти два файла; сборка, продуктовый код, зависимости, конфигурация, общие helpers и hosted тесты не изменены. [CI 46300581709](https://github.com/MusicMeasurer/shopping-app/actions/runs/46300581709) на exact 3e84a45 запущен, unit/build success на момент контрольной записи; браузерные jobs ожидаются. Зачёт Hosted возможен только после успеха всех обязательных проверок нового SHA и сверки условий по инструкции 1.
- Отдельный локальный прогон недоступен: окружение не разрешает DNS GitHub; код и тесты проверяются GitHub Actions. Не закрывать задачу 3 до окончательных результатов. Код приложения, БД, production, публикация не менялись; физические ФТ открыты, 4.1 не начата.

<a name="sync-ui-task-3-final-acceptance"></a>

### 30.11 · Итог инструкции 1 — задача 3 принята

- [Итоговый SHA 3e84a45da7cf0a0acf130f2176ae006b9d57e0fb](https://github.com/MusicMeasurer/shopping-app/commit/3e84a45da7cf0a0acf130f2176ae006b9d57e0fb), HEAD рабочей ветки подтверждён. [CI 46300581709](https://github.com/MusicMeasurer/shopping-app/actions/runs/46300581709) push completed/success (29.11 19:24:56 UTC); checkout exact SHA в каждом из трёх jobs. Unit-and-build 141464300253 — 472 passed / 4 skipped, 73 test files passed / 2 skipped, build success; E4 141464300191 — 41/41 WebKit; account-email 141464299971 — 22/22. Все jobs и обязательные шаги success. Отдельный локальный прогон не проводился (DNS недоступен).
- Hosted [46240147510](https://github.com/MusicMeasurer/shopping-app/actions/runs/46240147510) push completed/success на 16fe1dc075e5ee6940ee1723f484774553192c1f, оба jobs 141274879031 и 141275758622 и все шаги success. Точные прежние доказательства в [W48](../2026-W48/TEST_RESULTS.md#log-328-h1), 3+1+9+15+1 = 29 успешных тестов, ACL/RPC gates success. Зачтён, не запускался на новом SHA. Суммарно 472+41+22+29 = 564 успешных выполнения тестов, без удвоения предыдущего основного CI.
- Эквивалентность по инструкции 1: [diff](https://github.com/MusicMeasurer/shopping-app/compare/16fe1dc075e5ee6940ee1723f484774553192c1f...3e84a45da7cf0a0acf130f2176ae006b9d57e0fb), полные деревья обоих SHA (440 записей, not truncated) сравнены по path/type/mode/blob SHA; только tests/account-email.spec.ts (+57) и tests/e4.spec.ts (+13), ни одного удалённого/добавленного пути. Product/src, SQL, зависимости, build, workflows, scripts, fixtures/helpers неизменны. Проверены команды local-profiles-hosted-ab/e3-e4-cloud-browser: Vitest real integration/feed, реальные WebKit A/B/real-cloud-offline-restart/profile-transfer, cloud-oneoff/cloud-conflict/cloud-permanent, session/RPC probes, не используют изменённые spec; прямые imports шести hosted browser spec также сверены. Новый основной CI success, изменённые spec пройдены. Известных изменений значимых предусловий lab нет (реорганизация только docs, новых hosted runs на ветке между кандидатами нет); живую схему повторно не читали и отдельный эксперимент не заявляем. Зачёт фактического Hosted предыдущего SHA разрешён, не путать с прогоном нового SHA.

| Критерий задачи 3 | Доказательство |
|---|---|
| Один экран, три входа, группы и приоритет без фильтра, счётчик | sync-workspace-model.test.ts: projection, unique parents, priority, first/next target; e4.spec.ts: профиль, карточка/открытый список и товарный конфликт, возврат; account-email/hosted: доступ к waiting/error и retry. |
| Скрытие OFF, ON и сохранение, скрытые операции доступны | e4.spec.ts и account-email: default OFF, ON, restart, скрытый список/товар через профиль, отмена и доступный переход. Hosted conflict/notice в обоих режимах, INC-A1 четыре трассы, INC-A2 regression. |
| Подтверждённый пустой успех 3 s, отсутствие ложного успеха offline/ошибка/неподтверждённость, новая работа | SyncWorkspace effect и model unit; account-email existing empty/offline test; новый test «SYNC-UI: new durable work interrupts confirmed success and remains accessible in both styles»: после видимого успеха имитация позднего callback через форму, реальная локальная очередь/ledger, mock RPC удержан, новая операция видима, прежний 3 s дедлайн проходит без закрытия. Оба размера UI, отсутствие горизонтального переполнения, возврат, счётчик 1. Не физический пользовательский tap сквозь modal. |
| Барьер обычных действий/независимость/восстановление | listActionLocksItems unit (delete/complete/archive_purchased/merge vs metadata), storage/ledger: оба merge ID, durable intent/receipt, isolation, независимость, metadata, restart; e4.spec.ts усилен для archive_purchased: оставшийся товар блокирует отметку/редактирование/удаление, add/form/completion disabled, другой список доступен, после restart барьер сохранён, существующая отмена возвращает возможность работы. |
| Допустимые действия по прежнему контракту; сохранение контекста и изоляции | account-email offline cancellation/receipt, E4 conflict and selection, Hosted A/B + cloud regression, INC-A1/A2, стабильная прокрутка/черновик и независимость. Новые серверные действия не подключены до 4. |

Граница: существующая защита совпадений имён при pending merge/completion оставлена: в старом fb67450 уже был UI-guard, storage.applyVersionedItemChanges возвращает 0 при request/intent/merge. В нынешнем общем экране совпадение имён может быть доступно для просмотра, но разрешение по старому контракту не обходится через защиту списка. Учесть взаимодействие при проектировании 4.1/4.3; не выдавать прежний контракт за новый безопасный resolution/fence. Точные контракты, частичные исходы, unknown/zero-effect, GC, все десять сценариев, итоговая интеграция и физические ФТ остаются задачами 4.1–5. UI-задача 3 закрыта в утверждённой границе проекции существующих операций и автоматических испытаний. Продуктовый код, БД, полигон/production и CI/CD в этой сессии не менялись; публикация не проводилась. 4.1 не начата.

<a name="sync-ui-048-foundation"></a>

## 30.11 · Подготовительная часть SYNC-UI 4.1

Основа приложения 3e84a45, документации 771e1ca. [Проект контракта](SYNC_UI_4_CONTRACT.md). Миграция 048 и отдельный файл расписания подготовлены в рабочей ветке. Полигон по последней подтверждённой контрольной точке — 047/fb67450.

| Ревизия | Изменение | Изолированный PostgreSQL |
|---|---|---|
| 79409f4 | Закрытые таблицы намерений, конфликтов, квитанций, зависимостей и отмены. Привязка UUID к серверному маркеру. | [46302346412](https://github.com/MusicMeasurer/shopping-app/actions/runs/46302346412) |
| f78a117 | Снимок фактического содержимого своего списка под блокировкой, повторное чтение возвращает тот же исходный маркер. | [46302453098](https://github.com/MusicMeasurer/shopping-app/actions/runs/46302453098) |
| 2e273e5 | Монотонная граница при изменении горизонта между двумя запусками GC. Проверка уровня изоляции. | [46302563649](https://github.com/MusicMeasurer/shopping-app/actions/runs/46302563649) |
| [b3df7f3](https://github.com/MusicMeasurer/shopping-app/commit/b3df7f37d001380057fe49b38250b424c58ba252) | Регрессия смены горизонта и зависимостей, каскадное удаление аккаунта. | [46302642272](https://github.com/MusicMeasurer/shopping-app/actions/runs/46302642272) |

На b3df7f3 изолированная сборка схемы и проверка 048 успешны. Целевыми сценариями подтверждены повторное получение неизменившегося снимка, отмена до первого эффекта, распознавание позднего запроса, отказ при изменении payload, сохранение требуемого старого доказательства, его удаление после освобождения зависимости и очистка служебного состояния при удалении пользователя.

Открыто до контрольной точки 4.1: точные публичные контракты, передача клиенту серверного маркера вместе с исходным состоянием, доказательства зависимых локальных действий, сериализация нескольких писателей и проверенный атомарный переход со старого протокола. Прежний merge вызывает complete_e4_list внутри SECURITY DEFINER; при проверке перехода учитывать оба RPC. Для 4.2 открыты десять конфликтных сценариев, для 4.3 — фактическая интеграция с очередью, перезапуском и разрешением имён при блокировке. Итоговая автоматическая приёмка всего контура ещё открыта. Схему и расписание на полигоне не применяли.

<a name="sync-ui-048-protocol-fence"></a>

## 30.11 · SYNC-UI 4.1 — защищённые контракты и барьер переключения

Вход: main bc2458a, рабочий b3df7f3, проект контракта и [подготовительная часть](#sync-ui-048-foundation).

| SHA | Изменение / итог |
|---|---|
| c8858a9 | Capture/inspect, ACL, гонки. [Изолированный SQL](https://github.com/MusicMeasurer/shopping-app/actions/runs/46303373153) failure: подстановка JS исказила 6 разделителей dollar quoting. |
| 6fd01c8 | Исправлены разделители, read-back точный. [Isolated PostgreSQL](https://github.com/MusicMeasurer/shopping-app/actions/runs/46303482299) success; все 5 workflows success. |
| 9a10c92 | Gate legacy/v2, повтор прежних delete/merge и конкурентная активация. [Isolated PostgreSQL](https://github.com/MusicMeasurer/shopping-app/actions/runs/46303946193) failure: CASE без скобок в условии PL/pgSQL. |
| [e8e857e](https://github.com/MusicMeasurer/shopping-app/commit/e8e857ed6235d6cb0c5a4d83278d65cece73e848) | CASE заключён в скобки, read-back подтверждён. Итоговый точный SHA ниже. |

| Итоговый workflow e8e857e | Результат |
|---|---|
| [E4 isolated PostgreSQL recovery rehearsal](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304049924) | success, job 141475256421, шаг Verify private list intent foundation and retention after 047 success |
| [SQL PostgreSQL disposable lab](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304049883) | success |
| [SQL static guardrails](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304049847) | success |
| [E4 recovery inventory](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304049845) | success |
| [E3 E4 integration checks](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304049859) | success: exact SHA, 472 unit/4 skipped, build, 41 WebKit, 22 account-email; jobs 141475256512/141475256690/141475256758 |

В isolated job exact checkout e8e857e, старые delete/merge повторно пройдены после 048, временная активация и grants откачены. Подтверждены закрытые RPC, отсутствие ложных нулевых эффектов при unknown, owner/marker и cross-account, legacy до переключения, отклонение обоих старых RPC после него даже с оставленным execute, отсутствие побочных эффектов в domain/receipt/archive, запрет downgrade. Логи конкурентных испытаний:

- `cancel first: concurrent contender serialized; cancelled|0`.
- `effect first: concurrent contender serialized; partial|1`.
- `Activation drained a real legacy writer before acquiring exclusive protocol lock`.

Первые две — модель эффекта в служебной таблице под lock, не новая реальная архивация. Последняя — реальный старый complete, переключение в тесте rollback. Подробный контракт и инвентаризация писателей: [SYNC_UI_4_CONTRACT](SYNC_UI_4_CONTRACT.md#sync-ui-048-guard-contract). Каталог полигона читался read-only; тела двух legacy RPC совпали с 041. Схема 048 и расписание не применялись. Локального прогона нет (DNS GitHub недоступен, psql отсутствует); Hosted новой схемы не запускался и не зачтён. На e8e857e только draft SQL, тесты и добавленные команды в isolated workflow; продуктовый TS, production, полигон и публикация не менялись.

При фиксации ветка продвинулась до [3827322](https://github.com/MusicMeasurer/shopping-app/commit/3827322a2fc84a1d9d7e07d7e2a16a32d9c7233c) (adapter/test, [CI](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304379063) success; [Hosted 047](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304379062) на момент последней проверки выполнялся), затем [f8ed1b3](https://github.com/MusicMeasurer/shopping-app/commit/f8ed1b3edda36eefebfcf6da97cd1a30b81acd90) (scope пары списков, created_at, тесты; [CI](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304692666) и [isolated PG](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304692658) ещё не приняты данной сверкой). Повторная правка этих коммитов не выполнялась. Последний наблюдавшийся HEAD при начале записи: f8ed1b3edda36eefebfcf6da97cd1a30b81acd90. Схема полигона 047, штатный Hosted не является испытанием 048. 4.1 открыта, 4.2–4.3 не начаты. При продолжении проверить HEAD, незавершённые jobs, затем остаток в контракте.

<a name="sync-ui-048-protocol-origin"></a>

## 30.11 · SYNC-UI 4.1 — проверка клиентского контракта и пары снимков

Продолжение после [барьера переключения](#sync-ui-048-protocol-fence). Рабочий HEAD [f8ed1b3](https://github.com/MusicMeasurer/shopping-app/commit/f8ed1b3edda36eefebfcf6da97cd1a30b81acd90). Контроль выхода этого промежуточного блока: изолированный SQL и основной CI, новые RPC закрыты. Полигон и production без изменений.

- 3827322: [CI 46304379063](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304379063) success, точный checkout, 478 unit (6 новых), build. Клиент проверяет owner/list/marker, неизменяемость снимка, receipt, поздний ответ после смены аккаунта. PostgreSQL raw UUID из первых 128 бит SHA-256 не обязательно имеет RFC version/variant. Контрольная строка shoppingapp-list-v2:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:cccccccc-cccc-4ccc-8ccc-cccccccccccc даёт 3082b2de-bc66-e161-e506-5b3f1658a783 (проверено отдельным read-only вычислением PostgreSQL и Vitest). Не применять к такому ключу regex обычных UUID. Inspect отсутствующего результата возвращает unknown без effects.
- f8ed1b3: атомарный capture пары личных списков в порядке UUID, created_at в снимке, private require_fresh_origin для каждого scope. Чужой/одинаковый список, подстановка маркера другого списка и устаревший target отклоняются. Клиент отклоняет неполную, переставленную или чужую пару, не подключён к worker 047.
- [Изолированный PostgreSQL 46304692658](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304692658) success, job 141477241183, шаг Verify private list intent foundation and retention after 047 success; [CI 46304692666](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304692666) completed/success, exact SHA, unit/build job 141477241390: 480 passed / 4 hosted-only skipped, 8 тестов нового модуля; остальные CI jobs success. [SQL lab 46304692725](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304692725), [static 46304692674](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304692674), [inventory 46304692720](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304692720) success.
- Hosted [46304692706](https://github.com/MusicMeasurer/shopping-app/actions/runs/46304692706) pending на момент контрольной записи, автоматический триггер. Схема 048 на lab не установлена, даже успешный Hosted 047 не подтверждает 048. Отдельный локальный прогон не проводился. SHA и записи GitHub сверены; параллельные изменения не перезаписывались.

**Остаток 4.1:** явная доказательная цепочка локальных item mutations после исходного snapshot (operation/list/item/version/полный серверный снимок эффекта), устойчивые зависимости GC, точный immutable payload для обеих областей, объектные и списочные результаты и resolve/cancel/recovery. Фактические писатели обычной batch-очереди — apply_item_change, apply_e4_item_change, add_e4_ordered_item. Прежняя квитанция содержит operation_id/list_revision/item_version, но не полный снимок; legacy list_changes может не содержать quantity/unit. Новый proof должен формироваться в транзакции реального писателя, не на replay и не угадываться из исторических данных. Доказательства должны удерживаться от GC зависимостями незакрытых намерений. До завершения 4.1 не закрывать её и не активировать v2. 4.2/4.3 и аудит нового полного контура открыты.
