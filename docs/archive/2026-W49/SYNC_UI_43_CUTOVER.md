# 01.12 · SYNC-UI 4.3 · Подготовка перехода и границы допуска

## Проверенная исходная точка

Вход: рабочая ветка feature/e4-accepted-reintegration, 63fb9b9. Документы 4335b12. Все пять push-проверок проверены на SHA. Прямой HTTP возвратил 49242d546006c4a1c00fb68e887aca772519d50c, опубликованная схема IndexedDB v21. Read-only запрос Supabase в проекте gmrqeubhotjpmtwokfeq подтвердил 20261130220219 / 052, legacy, ноль sync GC jobs, два штатных cron jobs, pg_cron 1.6.4, GMT, база postgres, use_background_workers=off. В read-only проверке оператор postgres совпал с session_user, имеет BYPASSRLS и EXECUTE для schedule/unschedule. Launcher и журнал запусков включены. Кандидат приложения — v22. 053 и 054 отсутствуют в истории полигона.

## 3.1 · Защищённый сборщик

Цель — непрерывность синхронизации, сохранение зависимостей и запрет запуска до активации. Критерии включают проверку оператора с полной видимостью каталога, точное тело 049, закрытые ACL, v2 и полный набор RPC, корректная граница 90 дней, исключение перекрывающихся запусков, откат watermark вместе с работой при конфликте блокировок. Основной риск — монопольная блокировка retention на время транзакции коллектора.

[da95d1e](https://github.com/MusicMeasurer/shopping-app/commit/da95d1e10f0e97988012ea4a6e4d09bca51b38ac) добавляет закрытую 055, private control row с начальным disabled и скрипты установки/отключения. Инсталлятор под advisory lock проверяет UTC, pg_cron 1.6.4 в режиме libpq, identity/права планировщика, отсутствие совпадающего имени и прямого collector/guard command. Собственный запуск берёт тот же advisory lock, проверяет фазу, ACL/определение collection, использует NOWAIT для protocol/retention. Команда cron задаёт lock timeout 250 ms и statement timeout 5 s. Расписание 03:31 UTC ежедневно. Отключение атомарно убирает своё задание и закрывает private control, включая запуск ранее поставленной команды после подтверждённого отключения. Если выполнение уже держит lock, отключение ждёт до 500 ms и безопасно откатывается, затем повторяется. Ручной вызов старого 048 schedule script исключить из процедуры. Чужие cron jobs не редактировать.

[Первый SQL прогон 46534298887](https://github.com/MusicMeasurer/shopping-app/actions/runs/46534298887) выявил ошибку фикстуры. Нагрузочная фикстура сначала ожидала сохранения искусственной даты до даты исходной установки. Попытка сдвинуть watermark назад подтвердила его монотонность, но не изменила границу. [5230ec5](https://github.com/MusicMeasurer/shopping-app/commit/5230ec5bc2a5d38d77b1fa9244323038b3d80e04) помещает свежую запись после фактического watermark. Семантика коллектора не менялась. Изолированная матрица включает взаимное исключение, занятую retention, пересечение с незавершённым каскадом удаления аккаунта, сохранение watermark при busy, терминальные и незавершённые намерения, архив, permanent receipts/fences и синтетические записи по обе стороны границы. Отдельная репетиция реального pg_cron libpq в одноразовой БД пройдена. Debian-пакет 1.6.5-1 публикует extversion=1.6. Точный операторский файл отклонил несовпадающую версию. В одноразовой копии файла заменён только ожидаемый extversion, чтобы пройти положительный сценарий. Далее проверены точное расписание 03:31 UTC, owner/database, отказ на дубле, реальный запуск с переносом тестового задания на интервал 1 s, запись succeeded в cron.job_run_details, удаление задания, ответ disabled после отключения и повторная установка. Скрипт отключения исполнен без правок. Приёмка версии Supabase 1.6.4 и эксплуатационной нагрузки остаётся после разрешения.

## 3.2 · Исполняемая Hosted-матрица

Цель — проверить настоящих reader/writer RPC, долговременной очереди и изоляции аккаунтов. Риски включают запуск на произвольном проекте, устаревшая ревизия, конкурентный старый тест, потерянные тестовые данные при сбое создания. Критерии включают allowlist URL, точный approved SHA и актуальный HEAD ветки, тот же concurrency group, только существующие Auth A/B, publishable key, закрывающий gate до первой fixture-вставки.

[c6f806b](https://github.com/MusicMeasurer/shopping-app/commit/c6f806b8c5fc6e474507ce3dd5184a23383dae36) добавляет отдельный workflow. Вариант запуска с ветки — tag e4-v2-hosted-<полный SHA> на текущий exact HEAD после отдельного разрешения, так как новый workflow отсутствует на default branch. Поддержано и workflow_dispatch, когда GitHub допустит его для этого workflow. В обоих случаях реальные записи начинаются после A/B проверки Auth и read-only v2 inspect, запрета anonymous, ответа 054 на неизвестный ключ. Тег создаётся только отдельным поручением. Контейнер runtime Node использует реальные PostgREST RPC, приложение worker и fake IndexedDB. Отдельная локальная WebKit-проверка использует настоящий браузерный IndexedDB. Полноценная браузерная проверка AuthenticatedApp против managed v2 и ФТ-17 остаются открытыми.

Сценарии: завершение oneoff с настоящим commit и отбрасыванием ответа, перезапуск, inspect и повтор. Единственный архив. Отмена и повтор исходного ключа. Merge двух scope и replay. Latest unknown fence и блокировка позднего apply. Partial после изменения и выбор с versioned receipt. Восстановление удалённой позиции. 051 equivalent/distinct/mismatch. A/B и anon. Expired и высокие квоты остаются isolated. Очистка проходит по подтверждённым ID только новых списков, сохраняет подтверждённые архивы/квитанции. Если потеряна квитанция создания fixture, её уникальный префикс печатается в evidence. Нужна сверка в том же тестовом аккаунте перед целевой очисткой. Тестовые аккаунты не удаляются. Локальный отрицательный запуск с посторонним URL отклонён до подключения. Managed v2 запуск не выполнялся.

## 3.3 · Legacy и последствия долгого офлайна

Надёжно различимы две серверные ситуации. Совпадающая историческая квитанция 054 возвращается под исходным ID. Completion дополнительно читает сохранённые tombstones, merge перечитывает свой target. Точный ответ 55000 при переходе означает запрет дальнейшего legacy исполнения. Сам по себе он ничего не доказывает о предшествующем результате, если история неполна. Реальные PostgreSQL тесты: выполнение до перехода, завершение in-flight legacy merge, точное получение двух типов квитанций после перехода, unknown/foreign/mismatch deny, неизменность активных данных, feed и архива, запрет downgrade.

Аудит точной v21 49242d5: completion очищает очередь по конкретным P0001, не по 55000. Прежний merge относит общие 40001/42501 к конфликту и active UI может снять соответствующую очередь. 054 исключает именно известный cutover-induced отказ, возвращая 55000. v22 различает общие ACL/serialization и конкретные доменные конфликты. Никакого изменения опубликованной v21. Общий отказ раннего gateway, устаревшая авторизация, несовместимая версия клиента или отсутствие оригинальной квитанции у давнего офлайн-устройства не покрываются гарантиями 054. Считать их отдельным риском, требующим допуска. Сохранены original ID/revisions/mode/choices и проекция. Новая операция автоматически не строится.

В локальной межверсионной проверке использованы исходные адаптеры из точной публикации 49242d5 и текущие v22 регрессии. Все 21 тест прошли, включая неизменный повтор exact request, известный replay, потерю ответа и различие между безопасным 55000 и прежним поведением v21 при общем ACL. SQL 054 выполнен в настоящей одноразовой PostgreSQL. Сквозная проверка физического v21/v22 устройства на managed 054 остаётся открытой.

Рекомендуемое решение при unknown legacy: обновить клиент с сохранением IndexedDB, использовать read-only сопоставление действующего состояния с сохранённым намерением и явно решить судьбу старой очереди только после подтверждения необратимого запрета старого исполнения. Точное matching proof подтверждает историческое исполнение. Отсутствие proof остаётся unknown. Для нового намерения требовать отдельное действие и свежий снимок. Утвердить источник серверного доказательства, допустимые действия и представление состояния пользователю. До согласования альтернатива — оставить очередь и отложить допуск устройств с неизвестным результатом. Автоматический rebind, reset и downgrade исключены.

## 3.4 · Процедура допуска к 4.3.4

1. **Перед закрытой установкой.** Отдельное разрешение на 053/054 и, при согласии, 055. Зафиксировать точный SHA, проект/фазу, history 052, точные тела текущих 049/051 и legacy wrappers, их права, закрытость всех десяти v2 RPC, private RLS и отсутствие sync GC job. Дождаться окончания действующих writers и Hosted в согласованное окно. Сверить SHA-256 исходников ниже.
2. **Закрытая установка.** Применять каждый точный файл целиком, в порядке 053 → 054 → 055 guard, с отдельной записью оператора в историю. 055 operator scripts не включать в установку. После 053 сверить trigger, ограничители и фактический счётчик. После 054 сверить тела replay и effective ACL (authenticated сохранился). После 055 доказать false у evidence_gc_control, отсутствие задания, доступность операторских проверок, точные collect и wrappers, фазу legacy и закрытые RPC. Сохранить read-only результаты и выполнить exact Hosted legacy после согласования окна. Если очередной файл не применился, оставить legacy и записать фактическую последнюю миграцию. Повторить только неприменённый файл после диагностики и сверки состояния.
3. **Устройства.** Зафиксировать разрешённые для участия устройства, фактические ревизии и состояние списка ожидающих операций каждого аккаунта. Для доступного v21 сначала дать очереди дойти до подтверждения в legacy, затем обновить с сохранением данных. Для давно офлайн-устройств получить подтверждённую очередь и безопасное открытие v22 либо согласовать удержание их старых операций до явной сверки. Глобальный SQL счётчик не доказывает отсутствие ещё не отправленных локальных намерений. Координировать выкладку v22 и окно v2, чтобы ни одна группа клиентов не получила неподдерживаемый режим без плана восстановления.
4. **Атомарный cutover, только по отдельной команде.** Проверенный postgres-оператор выполняет 055_e4_activate_v2.sql после предконтроля. Блокировка protocol ждёт текущий legacy writer, два точных replay endpoints сохраняют authenticated ACL, остальные десять reviewed RPC открываются только authenticated, phase и ACL фиксируются вместе. GC disabled. После commit повторить ACL, phase, immutable replay и read-only A/B smoke, дождаться schema cache, приостановить автоматический legacy Hosted на время v2 и запустить утверждённый Hosted v2 на exact SHA и проверить физические сценарии на iPhone. Legacy Hosted с нового момента не запускать.
5. **Аварийный путь.** До commit любая ошибка откатывает phase и grants. При потерянном ответе сначала прочитать фазу и ACL. Если v2 подтверждён, повторять switch нельзя. При defect после commit оставить phase v2, приостановить выпуск и новый трафик по согласованному плану, отключить GC отдельным скриптом, сохранить IDB, аккаунты, data и receipts, проверить состояние read-only и сделать forward fix с повторной приёмкой. Потребность в закрытии отдельных RPC или перепубликации требует отдельной команды. Возврат старой сборки v21 поверх v22 или восстановление старого снимка БД как обычный способ отката недопустимы.
6. **GC отдельным шагом.** После успешной проверки v2 и отдельной команды применить guarded schedule 055. Проверить ровно одну строку с ожидаемыми owner/database, UTC и телом, наблюдать первый запуск, длительность/lock wait/статус. Действительный pg_cron job и восстановление расписания проверить в согласованном окне. При отказе — disabled по 055, проверить отсутствие direct collector jobs и отсутствие изменения watermark после остановки, собрать evidence и возобновить только после диагностики.

Контроль после установки 055 и после разрешённого перехода выполнять одним read-only снимком. Ожидаемые значения: до cutover legacy / false / 0 authenticated / 0 anonymous / 0 service_role / 0 GC, после cutover v2 / false / 10 authenticated / 0 anonymous / 0 service_role / 0 GC. Хеш collect сверить с 049. Неожиданные строки или недоступный каталог блокируют следующий шаг.

```sql
BEGIN READ ONLY;
SELECT (SELECT phase FROM shoppingapp_sync.protocol WHERE singleton) AS phase,
       (SELECT enabled FROM shoppingapp_sync.evidence_gc_control WHERE singleton) AS gc_enabled,
       md5((SELECT prosrc FROM pg_proc WHERE oid='shoppingapp_sync.collect()'::regprocedure)) AS collect_md5,
       count(*) FILTER (WHERE has_function_privilege('authenticated', signature, 'execute')) AS authenticated,
       count(*) FILTER (WHERE has_function_privilege('anon', signature, 'execute')) AS anonymous,
       count(*) FILTER (WHERE has_function_privilege('service_role', signature, 'execute')) AS service_role,
       (SELECT count(*) FROM cron.job WHERE jobname='shoppingapp-sync-evidence-gc'
        OR command ILIKE '%shoppingapp_sync%') AS gc_jobs
FROM unnest(shoppingapp_sync.reviewed_v2_endpoints()) AS endpoints(signature);
COMMIT;
```

Каталог ожидаемых тел снят с disposable PostgreSQL 17 после 055 на 5230ec5. До cutover и после него результат должен быть пустым. Это сверка определения с проверенной версией. Отдельно проверяются владельцы, ACL и установленная миграция. Read-only сравнение с полигоном 052 дало 11 совпадений. В оставшихся четырёх строках два прежних legacy wrapper и отсутствующие функции 054/055, что соответствует закрытому состоянию 052.

```sql
BEGIN READ ONLY;
WITH expected(signature,digest) AS (VALUES
  ('public.add_e4_late_purchase_v2(uuid,uuid,uuid,text,boolean,numeric,text,timestamptz)','ba3f1f0478fa9f07baf0929e88e4a8e7'),
  ('public.apply_e4_list_intent_v2(uuid,uuid,jsonb)','f899d2c7dbc7c71d4203fc6612e08580'),
  ('public.cancel_e4_list_intent_v2(uuid,uuid,jsonb)','8d33d369d779a1b26c40debd0a8d16df'),
  ('public.capture_e4_list_origin_v2(uuid)','421783cca2b9b199eb5df38a3dc72129'),
  ('public.capture_e4_merge_origins_v2(uuid,uuid)','dbc19055c0a260ae3220b70004112198'),
  ('public.complete_e4_list(uuid,uuid,bigint,text)','f2e06ee79070346732a90dd5b8f243ac'),
  ('public.fence_e4_list_intent_v2(uuid,uuid,jsonb)','c7867dda85f32feaaba1e2a54efcb6b6'),
  ('public.inspect_e4_list_intent_v2(uuid,uuid,uuid)','dcac0c493198de515e15d14853c21d20'),
  ('public.inspect_e4_list_receipt_v2(uuid,uuid,uuid)','1de34697d47912812a6824f0bc4d6d26'),
  ('public.inspect_e4_removal_v2(uuid,uuid,uuid)','09a4b3bedeb2036df2f467c472bcdd50'),
  ('public.merge_e4_personal_lists(uuid,uuid,uuid,bigint,bigint,jsonb)','57f11fd58a5200855af01d311a7a6dad'),
  ('public.resolve_e4_list_conflict_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)','ada6f7658c98a2ad14dceb2a5da1e97f'),
  ('shoppingapp_sync.collect()','1c35de3b344dc0ced98948aadb1cae6b'),
  ('shoppingapp_sync.legacy_replay_phase()','fb1bee67dfe564ecd4a454b373bd57e4'),
  ('shoppingapp_sync.run_evidence_gc()','0a3cd1b4b2814aedf050c8bf7817c42c')
)
SELECT signature, expected.digest, md5(p.prosrc) AS actual
FROM expected LEFT JOIN pg_proc p ON p.oid=to_regprocedure(signature)
WHERE md5(p.prosrc) IS DISTINCT FROM expected.digest;
COMMIT;
```

| Файл в cloud/drafts | SHA‑256 |
| --- | --- |
| 053_e4_late_purchase_admission.sql | 292ca1dfe675404cb8433fb10650fe7298c73593854f006c541215f1e4235c64 |
| 054_e4_legacy_receipt_replay.sql | 8c9cb7300ac103791de1d2053c68e649543a215eabe07ad6edb03be99af055cc |
| 055_e4_guarded_evidence_gc.sql | 78d904ddc74b7c8a369e5b22236e71f23eda5c5822962c9fb6ea547c1dd511eb |
| 055_e4_activate_v2.sql | 9d9c7f0ec6728b14489777c3c26db5973a49420073da312b95c1133212cf3fb4 |
| 055_e4_install_gc_schedule.sql | c57adea08aa3316a583206ca15a1187c1657c7985537d83a93191e41f69f15de |
| 055_e4_disable_gc_schedule.sql | aa30da1573890ecbb81fd19313bb2f06dd9956738910f5887be350fab157f47f |

## 3.5 · Проверки кандидата и остаток

Проверка изменений отделила SQL guards от действующих writer и от штатных legacy workflows. Аудит рисков: сохранение времени и идентичности очередей, порядок protocol → retention → evidence, ACL схемы и RPC, независимые тестовые UUID, один cron, одно задание на exact SHA, использование того же collect и действующего writer вместо копирования. Допуски остаются для пользователя: решение об unknown legacy, окно и закрытая установка, фактический переход и запуск Hosted/ФТ-17, отдельно расписание и публикация. Приоритет — сначала утвердить unknown legacy и доказательство сохранности очередей, затем закрытая установка.

Локально: Vitest 567 passed / 5 skipped, сборка и WebKit 2/2 с живым локальным PostgreSQL. Изолированный PostgreSQL 17.12 прошёл матрицу 048–055. Для 1 000 истёкших origin защитная транзакция заняла 19,7 мс по стенному времени psql и записала 56 688 B WAL. NOWAIT пропускает занятый retention. Пересечение с каскадом удаления завершилось busy без сдвига watermark. Это стендовая оценка, без HTTP и с одним образцом, не предел managed нагрузки.

Финальная ревизия [5230ec5](https://github.com/MusicMeasurer/shopping-app/commit/5230ec5bc2a5d38d77b1fa9244323038b3d80e04). [CI 46534709754](https://github.com/MusicMeasurer/shopping-app/actions/runs/46534709754) 3/3, [SQL recovery 46534709784](https://github.com/MusicMeasurer/shopping-app/actions/runs/46534709784) и [inventory 46534709740](https://github.com/MusicMeasurer/shopping-app/actions/runs/46534709740) успешно. [Hosted legacy 46534298932](https://github.com/MusicMeasurer/shopping-app/actions/runs/46534298932) на 527c5c3. Полные деревья Git различаются только tests/recovery/test_e4_guarded_gc.py, который работает в disposable recovery и не используется Hosted. Runtime, схемы, workflow, данные полигона те же. Оба jobs полностью прошли. Hosted зачтён на 5230ec5 по согласованному правилу эквивалентности после успешного SQL повтора. Деревья Git 5a93086d7c08d1484fa99d09e03b9992d5ca6fc2 и 9f43db52550e2134e79be1b77201909110d1f065. [SQL lab](https://github.com/MusicMeasurer/shopping-app/actions/runs/46534298792) и [static](https://github.com/MusicMeasurer/shopping-app/actions/runs/46534298868) прошли на 527c5c3. Текущий единственный diff не входит в их команды.

## 01.12 · Закрытая установка 053–055 на полигоне

Пользователь подтвердил предложенный порядок и разрешил закрытую установку. Согласованный подход к unknown legacy — сверка сохранённого намерения с текущими данными в режиме чтения. При отсутствии совпадающей квитанции сохранить исходную очередь и статус unknown. Новое действие требует отдельного подтверждения после доказанного запрета старого исполнения. Проверка очередей устройств и реализация согласованной сверки остаются контрольными точками. Разрешение на v2, расписание GC и выкладку не запрашивалось в этой порции.

Предконтроль на shoppingapp-migration-lab, ref gmrqeubhotjpmtwokfeq, при исходных source 5230ec5 и docs 813716a подтвердил legacy, последнюю 052, ноль sync GC jobs, ноль открытых v2 grants и ноль других клиентских транзакций на момент снимка. Тела действующих legacy wrappers соответствовали 048. Из 15 ожидаемых итоговых определений 11 совпали с исходной БД, оставшиеся четыре соответствовали ожидаемому отсутствию 054/055. SHA-256 трёх миграций совпали с таблицей выше. CI 46534709754 и disposable SQL 46534709784 завершились успешно до установки.

| Миграция | Версия Supabase | Подтверждение после применения |
| --- | --- | --- |
| 053 late purchase admission | 20261201011428 | Два активных триггера. Счётчик 0 совпал с фактическим числом записей. Лимиты 8000 / 500 / 100. |
| 054 legacy receipt replay | 20261201011445 | Точные тела обоих wrappers и helper. EXECUTE сохранён для authenticated и закрыт для anon и service_role. |
| 055 guarded evidence GC | 20261201011454 | Точное совпадение всех 15 определений. 20 private tables с RLS. Все десять v2 RPC закрыты. GC disabled, заданий GC 0. Два штатных cron jobs остались активны. |

Исполнены только утверждённые migration files 053, 054 и guard 055 из 5230ec5. HTTP readback опубликованной интеграционной PWA подтвердил 49242d546006c4a1c00fb68e887aca772519d50c, IndexedDB v21. Source HEAD 5230ec5/v22. Полигон остаётся в legacy. [Hosted legacy, попытка 2](https://github.com/MusicMeasurer/shopping-app/actions/runs/46534298932/attempts/2) запущена после установки, результат ожидается. Прогон использует 527c5c3 согласно правилу эквивалентности, поскольку единственный diff до 5230ec5 — disposable Python-фикстура.

На следующей контрольной точке зафиксировать по доступным устройствам ревизию, наличие ожидающих операций и возможность подтвердить её в legacy при обычной синхронизации. На давно офлайн-устройстве сначала сохранить очередь и установить её состояние в обновляемом контуре. Пустую серверную статистику не считать подтверждением пустой очереди устройства. При unknown сохранять ID, параметры, намерение, проекции и исходные свидетельства. Без совпадающей квитанции не отмечать успех, не синтезировать отмену и не ставить новый запрос автоматически. Активация требует отдельного разрешения после проверки готовности.
