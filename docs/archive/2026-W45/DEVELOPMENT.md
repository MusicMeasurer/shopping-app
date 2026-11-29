# 2026-W45 · Разработка и решения

[Оглавление архива](../INDEX.md) · [Актуальная точка входа](../../START_HERE.md)

<a name="log-037"></a>


<a name="log-037-h1"></a>

## 2026-11-04 · E1 — публикация с обязательными тестами
- PR #2 (`feature/e1-release-gate`) объединён в `main`, squash commit `7e84d15b233ddc903baa64b16d93bb11709e3058`: в `.github/workflows/deploy.yml` добавлен `npm test` перед `npm run build`; deploy зависит от успешного build.
- Пользователь подтвердил статус **Success** последнего запуска workflow `Deploy ShoppingApp to GitHub Pages` после объединения PR #2. Это пользовательское подтверждение; независимое чтение шагов run не выполнялось.
- E1 принят как завершённый по критерию дорожной карты: изменение → автоматическая проверка → публикация, без ручной сборки. Не утверждается, что протестированы все возможные ошибки деплоя.
- Далее E2: закрыть только обязательные зависимости базовой облачной интеграции E3; миграция 017 относится к E8 и остаётся вне текущего объёма.



<a name="log-038"></a>


<a name="log-038-h1"></a>

## 2026-11-04 · E2 — фиксация границы завершения
- В `02_ARCHITECTURE.md` добавлен раздел 8: подтверждённое наличие облачной схемы/RPC в изолированной лаборатории, открытые решения об авторизации Siri и локально-облачной границе, требование воспроизводимости базовых миграций/ACL и проверки бесплатных ограничений. Не считать наличие SQL-функций доказательством работоспособности E3.
- В `03_ROADMAP.md` E1 отмечен завершённым на основании пользовательского подтверждения Success GitHub Pages после PR #2; E2 ограничен необходимыми зависимостями E3.
- Изменены только документы GitHub. Supabase и пользовательские данные не изменялись. E2 пока **не закрыт**; 017 остаётся задачей E8.



<a name="log-039"></a>


<a name="log-039-h1"></a>

## 2026-11-05 · E2 — поиск исходников и проверка ACL лаборатории
- Исходники 001–016 найдены в `feature/cloud-schema-draft:cloud/drafts/`, включая `TEST_MIGRATIONS_ATOMIC_001_016.sql`, `018_acl_normalization_REVIEW_ONLY.sql`, `tests/sql/` и workflow `.github/workflows/sql-postgres-lab.yml`. Предыдущий поиск по `supabase/migrations` был слишком узким; файлы не потеряны.
- Read-only запрос в `shoppingapp-migration-lab` (`gmrqeubhotjpmtwokfeq`): все 8 таблиц `public` с RLS=true; у роли `anon` нет эффективного SELECT; `authenticated` имеет SELECT на `shopping_lists`, `shopping_items`, `list_members`, `user_notifications`, INSERT только на `shopping_lists`; UPDATE/DELETE на таблицах отсутствуют. Проверка охватывает только указанные табличные привилегии, не RPC, RLS-поведение и HTTP.
- Workflow для одноразового PostgreSQL содержит bootstrap Auth shim, atomic 001–016, REVIEW_ONLY ACL и негативную проверку небезопасного anon SELECT. Результат **текущего** запуска workflow в этом сеансе не получен; воспроизводимость на чистой базе пока не подтверждена независимо.
- Ни SQL-схема, ни тестовые данные не менялись. Следующее действие — проверить фактический успешный прогон isolated-postgres для точного коммита и закрепить воспроизводимую базовую последовательность без REVIEW_ONLY статуса. Не включать 017 в обязательный E2.



<a name="log-040"></a>


<a name="log-040-h1"></a>

## 2026-11-05 · E2 — сверка полного комплекта миграций
- По GitHub API прочитаны все 16 отдельных файлов `feature/cloud-schema-draft:cloud/drafts/001_*.sql` … `016_*.sql`. Все доступны.
- Прочитан `TEST_MIGRATIONS_ATOMIC_001_016.sql`: присутствуют секции Migration 001–016, и нормализованное полное содержимое каждого отдельного SQL-файла найдено в объединённом сценарии (16/16). Это **текстовая сверка**, а не исполнение SQL и не проверка правильного порядка зависимостей при установке.
- Результат конкретного GitHub Actions прогона `sql-postgres-lab.yml` пока не получен: доступный интерфейс получения запусков ограничен PR-associated runs и не вернул запуск для имени ветки. Не писать, что CI прошёл, без фактического результата.
- Следующий gate: фактический успешный disposable PostgreSQL/Supabase прогон и HTTP/RLS проверки; статус E2 воспроизводимости остаётся **частично подтверждён**.



<a name="log-042"></a>


<a name="log-042-h1"></a>

## 2026-11-05 · E2 — итоговый ACL/RLS аудит и закрытие этапа
- В Supabase lab `shoppingapp-migration-lab` включён Data API для hosted HTTP испытаний. PostgreSQL/Auth работали; до включения Data API REST возвращал HTTP 503. После включения HTTP GET вернул 200.
- Реальные JWT двух разных тестовых пользователей A/B: владелец читает свой список и товары, посторонний B и анонимный клиент не читают. RPC `can_access_list` и `is_list_owner` корректно разделяют роли A/B; анонимный вызов `can_access_list` запрещён.
- SQL-инвентаризация: RLS включён на 8/8 public-таблицах; `anon` не имеет прямых прав на таблицы, `authenticated` имеет SELECT для `shopping_lists`, `shopping_items`, `list_members`, `user_notifications` и INSERT для `shopping_lists`; прямых UPDATE/DELETE нет.
- Обнаружены пять внутренних функций с лишним EXECUTE для `anon`/`authenticated`: `guard_item_identity`, `guard_new_list_metadata`, `reject_item_list_change`, `set_updated_at`, `rls_auto_enable`. Миграция `019_internal_function_acl_REVIEW_ONLY.sql` применена **только в лаборатории**; повторный SQL-запрос подтвердил EXECUTE=false для обеих ролей на всех пяти функциях.
- Коммит `4b9ca6012e339cb0cf68a0d6d722fb15e5487329`: четыре GitHub Actions success — SQL static guardrails, disposable PostgreSQL lab, internal function ACL gate, hosted JWT A/B HTTP gate. Hosted run: https://github.com/MusicMeasurer/shopping-app/actions/runs/42029761288 .
- PR #3 https://github.com/MusicMeasurer/shopping-app/pull/3 оформлен с результатами аудита, переведён в Ready for review и **по явному разрешению пользователя** squash-merged в `feature/cloud-schema-draft`, merge SHA `e56a2108be19c84ee7c14dae3d4d31f4b2f949b6`.
- **Решение:** E2 закрыт в согласованном объёме безопасности и архитектуры; следующий этап E3 (облачная основа + Siri). Не проверены end-to-end записи через RPC, приглашения E8, конфликтная синхронизация и Siri. `main` приложения и production Supabase не развёртывались; Data API lab оставлен включённым.




<a name="log-043"></a>


<a name="log-043-h1"></a>

## 2026-11-07 · Единая документация и E3 checkpoint

- По явному решению пользователя пять основных документов хранятся и обновляются только в `main/docs/` как `.md`; PDF — производные копии для проекта ChatGPT. Рабочие ветки и временные дополнения не являются источниками истины.
- E3 CI #370 и E2 CI #211 успешно прошли на `89835568310ba552b629b0238be5544d34d302dd`; автоматическая часть матрицы 1–18 закрыта на уровне CI.
- Реальный hosted disposable Supabase E3 integration #5 успешно завершился (21 сек., ветка `feature/e3-cloud-auth`): очередь, повтор после потери подтверждения, конфликт версий, серверный tombstone и подтверждённое локальное удаление. Матрица 19–20 закрыта на уровне лаборатории, не физического iPhone.
- Исправление `items_read` в disposable lab `gmrqeubhotjpmtwokfeq` с `deleted_at IS NULL` на `USING (can_access_list(list_id))` применено по разрешению пользователя, прочитано обратно, затем интеграция прошла. SQL для контролируемого будущего переноса: `E3_TOMBSTONE_RLS_PATCH.sql` в рабочей ветке. Production не затронут.
- Открыты E3 21–22: iPhone offline/restart/online и Siri direct add при блокировке. Предупреждения security advisors по privileged functions требуют анализа перед выпуском. Никаких новых необязательных тестовых сценариев до E3 acceptance.
- Согласованная каноническая документация в `main` обновлена с сохранением прежних требований и этапов; PDF создаются как снимки этой редакции.




<a name="log-044"></a>


<a name="log-044-h1"></a>

## 2026-11-07 · Инвентаризация средств разработки и доказательств E3 (по запросу пользователя)

**Цель записи:** не повторять уже выполненные проверки и не путать доступность инструмента с подтверждённым результатом. Основа: полный настоящий журнал выше, текущие workflow и результаты GitHub Actions. Исторические записи остаются неизменными.

**Доступные средства и где их искать:**
- GitHub repository `MusicMeasurer/shopping-app`: feature-ветки для кода, `main/docs/` для пяти канонических документов; GitHub Actions для CI, проверки журналов запусков через GitHub API, Draft PR для CI без merge. `main` и production не менять без отдельного разрешения.
- Уже настроенная GitHub Actions environment `e3-lab` с секретами `E3_LAB_URL`, `E3_LAB_PUBLISHABLE_KEY`, `E3_USER_A_EMAIL`, `E3_USER_A_PASSWORD`, `E3_USER_B_EMAIL`, `E3_USER_B_PASSWORD`. Имеются также старые `SHOPPINGAPP_TEST_*` secrets для HTTP A/B. Значения секретов не читать, не печатать и не коммитить. **До попыток создать пользователя проверять существующие workflows и secrets.**
- Disposable hosted Supabase `shoppingapp-migration-lab` (`gmrqeubhotjpmtwokfeq`) для реальных Auth/JWT, RLS, RPC, Data API, Edge Functions, SQL и миграций. Отдельный `shoppingapp-security-lab` не затрагивать. Supabase connector умеет SQL, миграции, функции и публичные ключи, но не административное создание Auth-пользователя. SQL-симуляция JWT не равна реальному браузерному входу.
- Локальный/CI PostgreSQL 16 с Auth shim для воспроизводимых SQL/RLS/ACL и гонок, `ROLLBACK` для тестовых записей. Python unittest — статические SQL guardrails. Vitest + fake-indexeddb — JS/TS логика, синхронизация и локальное сохранение. Playwright Chromium/WebKit с мобильными профилями — поведение UI. curl/GitHub Actions — реальный HTTP endpoint. Supabase SQL `pg_net` использовался для положительного HTTP Siri-теста в disposable lab без выдачи секретного токена наружу.
- Для запуска/наблюдения: push в `feature/e3-cloud-auth` запускает `.github/workflows/e3-verify.yml`; другие существующие workflow — `e3-real-session-gate.yml`, `e3-disposable-cloud-lab.yml`, `e3-rpc-write-probe.yml`, `e2-hosted-jwt-gate.yml`, `sql-postgres-lab.yml`, `sql-static-guardrails.yml`, `e2-function-acl-gate.yml`. Проверять их конфигурацию и результат **конкретного run**, не предполагать успешность по наличию файла.

**Подтверждённые типы проверок и границы:**
- E0: пользовательская iPhone-проверка PWA/офлайн/локального сохранения (29.10); Siri Shortcut ранее открывал URL, но не добавлял товар.
- E2: статический SQL, PostgreSQL/Auth shim ACL/RLS/A/B, mutation-test, hosted Supabase JWT A/B HTTP чтение и запрет прямой записи, RPC add/update/delete/idempotency, отдельные invitation 017 SQL/race/expiry/upgrade испытания; 017 остаётся вне готового семейного режима. E2 security gate принят 05.11.
- E3: hosted disposable Supabase очередь, повтор операции, конфликт версий, tombstone и локальная квитанция; тесты Vitest/fake-indexeddb на импорт Siri-элемента, идемпотентность, конфликт и смену аккаунта; SQL transactional Siri add (права, expiry, revoke, лимит, idempotency); настоящий Siri Edge Function HTTP 200 с временным scoped token и подтверждённой записью в `shopping_items`; негативные HTTP 400/401/403/405/415; RLS A/B чтение и блокировка чужих INSERT/UPDATE/DELETE; мобильный Playwright guest smoke. Эти доказательства не заменяют физическую проверку Siri на iPhone.
- **Новый существенный результат:** GitHub Actions `E3 Typecheck, build and unit tests` run `42349194228` (commit `40695f2b6e96f4904964bd91623f6aff884f4dda`) — все четыре jobs SUCCESS, включая `real-auth-existing-user-lab` (Playwright реальный браузерный вход пользователя A с уже имеющимися secrets `e3-lab`, загрузка облачных списков, перезагрузка, выход), `verify`, `mobile-browser-smoke`, `siri-http-lab`. URL: https://github.com/MusicMeasurer/shopping-app/actions/runs/42349194228 . Успех теста не раскрывает пароль и не доказывает, что A — конкретный `auth.users.id` без отдельного безопасного сопоставления.
- Отдельные ранее выполненные SQL/HTTP и симулированные Auth-тесты **не выдавать** за проверку сквозного поведения iPhone Siri. E3 остаётся открытым до подтверждения товара в целевом списке, iPhone offline/restart/online и Siri при блокировке; production не затронут.

**Ошибки процесса и профилактика:**
1. Перед блокирующим шагом искать уже созданные учётные данные, fixtures, workflow, журнальные доказательства; не создавать новых пользователей/сценарии по инерции. В этом цикле из-за пропуска `E3_USER_A_*` были безуспешные попытки регистрации случайного email (invalid address / email rate limit); signup-job удалён из E3 CI, заменён существующими secrets.
2. Сначала формулировать конкретный следующий приёмочный результат и недостающую проверку, а не накапливать вспомогательные тесты. Одна проверка — одно чёткое доказательство с границами. Не повторять успешные тесты без причины.
3. Если препятствие не решено, сообщать прямо; не выдавать дополнительную активность за прогресс. Внутри активной сессии проводить согласованные проверки без уведомления о каждом успехе, докладывать на значимых контрольных точках.
4. Не путать guest browser smoke, mock Auth, SQL JWT simulation, реальный hosted HTTP JWT, реальный Playwright Auth и физический Siri/iPhone acceptance.
5. Следующая практическая цель E3: показать через автоматизированный интеграционный сценарий, что добавленный Siri endpoint товар появляется после облачного обновления в UI пользователя A, затем провести недоступную CI физическую проверку на iPhone с согласованием публикации. Не менять `main` приложение или production без разрешения.




<a name="log-045"></a>


<a name="log-045-h1"></a>

## 2026-11-07 · E3 — реальный мобильный Auth/Siri fixture: сквозной браузерный gate

- В disposable Supabase lab реальный Auth API подтвердил, что существующий тестовый пользователь A владеет ранее созданным Siri HTTP fixture-списком; браузерный Playwright-тест использует секреты GitHub Actions environment `e3-lab`, не печатает JWT/пароль и не создаёт новых товаров.
- Добавлен сквозной сценарий: вход A → загрузка облачного списка `SHOPPINGAPP_HTTP_TEST_A` → явная привязка к локальному `Продукты` → отображение товара `E3 HTTP verified fixture`, ранее добавленного реальным Siri HTTP endpoint → перезагрузка → подтверждение входа и наличия товара. Проверяется в мобильных Chromium и WebKit.
- Первые прогоны были нестабильны: падения на облачном списке и восстановлении UI после reload менялись между Chromium и WebKit. Диагностика в run `42359080722` показала наличие persisted auth key в обоих браузерах сразу после reload и промежуточный UI `Проверяем аккаунт…`; это **не** доказывает успешную серверную верификацию сессии. Run завершился 3/4 тестами из-за отсутствия option облачного списка в Chromium.
- Выявлено, что два live-сценария параллельно используют одного hosted Auth-пользователя A. Для устранения конкурирующей тестовой нагрузки в `.github/workflows/e3-verify.yml` включён `--workers=1` (commit `8ea3484c94c860e8b29974d548c25acb412f9e68`). GitHub Actions run `42359235928` завершился **SUCCESS по всем четырём jobs**: verify, siri-http-lab, mobile-browser-smoke, real-auth-existing-user-lab; отдельно успешны SQL static, PostgreSQL disposable и E2 ACL. https://github.com/MusicMeasurer/shopping-app/actions/runs/42359235928 .
- **Граница доказательства:** один успешный последовательный прогон подтверждает сквозной браузерный сценарий в тестовой среде, но не доказывает причину предыдущих сбоев или отсутствие флаки без повторов. Физический iPhone, Siri Shortcut, голос при заблокированном экране и offline/restart/online ещё не проверены.
- Следующий gate: подготовить точную инструкцию для физической Siri Shortcut-проверки и отдельно согласовать безопасную публикацию тестовой сборки. `main` приложения и production Supabase не изменялись.




<a name="log-046"></a>


<a name="log-046-h1"></a>

## 2026-11-07 · E3 — физический iPhone: первый успешный вход и импорт облачного списка

- Отдельный публичный репозиторий `MusicMeasurer/shopping-app-preview` создан и подключён к GitHub App. GitHub Pages workflow собирает `feature/e3-cloud-auth` из исходного репозитория, подменяет base/PWA scope на `/shopping-app-preview/`, использует **только disposable Supabase lab** `gmrqeubhotjpmtwokfeq`. Workflow run `42363286809` завершился успешно (build + deploy). Основной сайт `shopping-app` не изменялся.
- Пользователь подтвердил с **физического iPhone в Safari** успешный вход в существующий лабораторный Auth-аккаунт A (UI «Вы вошли в аккаунт»), затем загрузку облачного списка и отображение удалённых товаров. Это ручная проверка устройства, отличная от Playwright-симуляции. Полная Siri Shortcut voice chain ещё не проверена.
- SQL-проверка лабораторной базы подтвердила сохранность `E3 HTTP verified fixture` в `SHOPPINGAPP_HTTP_TEST_A`; всего в тестовом списке на момент проверки **146 записей**, преимущественно от автоматических тестов.
- **ОБЯЗАТЕЛЬНО ПОСЛЕ ЗАВЕРШЕНИЯ ЭТАПА:** согласовать с пользователем очистку накопленных автоматическими испытаниями записей из лабораторного списка, сохранив специально нужные фикстуры до завершения Siri-проверок. До согласования ничего не удалять. В дальнейшем изменить тесты так, чтобы они убирали собственные записи или использовали изолированные одноразовые списки; не допускать бесконтрольного накопления тестовых товаров. Не затрагивать production.



<a name="log-047"></a>


<a name="log-047-h1"></a>

## 2026-11-08 · Утверждена стратегия первого релиза PWA и перенос Siri

**Решение пользователя:** доступа к Mac/Xcode нет; сначала выпускаем PWA с максимальной согласованной функциональностью и проверяем продукт на практике. Возможность нативной версии высока, но её разработка, платные инструменты и расходы сейчас не утверждены. **Siri не блокирует первый релиз PWA.** Критерий Siri остаётся прежним: подключение одной кнопкой, без ручного редактирования команды, копирования кодов, токенов и заголовков; допустимо системное подтверждение iOS. Проверенного механизма для PWA не найдено; это не доказательство абсолютной невозможности. При отсутствии подтверждённого решения Siri переносится в нативный этап.

**Подтверждённые результаты:** вручную созданный Shortcut успешно добавил товар в облачный список лаборатории; отдельный HTTP-тест одноразового кода вернул один успех (200) и отказ повтору (403), тестовый ключ отозван, секретные ответы очищены; лимит 5 кодов/час проверен. Эти испытания **не доказывают** one-button onboarding, Siri при блокировке или готовность к выпуску. Лабораторные артефакты сохранены; рабочая PWA не менялась этим документальным решением.

**Изменение управления:** E3 ограничен безопасной облачной основой PWA, E4/E6/E7 продолжаются, E5/Siri отложен; историческая матрица E3 и её открытые пункты не переписываются. Источник утверждённых решений — эти пять документов в `main/docs/`. Исследовательские материалы `design/siri-onboarding-platform-decision.md` и `docs/06_IOS_SHORTCUTS_RU_REFERENCE.md` в рабочей ветке остаются вспомогательными, не заменяют канонические документы. Публикация приложения/production по-прежнему требует отдельного согласия.

**Разработка E4:** в `feature/e3-cloud-auth` реализован, но **не принят** редактор названия товара (FR-003-03), написаны тесты; сборка, автоматические тесты и iPhone-приёмка пока не подтверждены. Не менять статус FR-003-03 на «Проверено».




<a name="log-060"></a>


<a name="log-060-h1"></a>

## 2026-11-06 · E3: verified cloud list binding and account item queue (working branch)

- Branch `feature/e3-cloud-auth`; published GitHub Pages and production data untouched. E3 is **in progress**, not accepted; Siri direct add and automatic end-to-end sync remain incomplete.
- Existing foundations (do not duplicate): remote snapshot, conservative reconciliation, versioned RPC mutation and idempotent retry, account-scoped durable IndexedDB queue, atomic edit+queue, atomic receipt+version acknowledgement, real Supabase disposable-lab RPC/isolation probes, and local-cloud integration tests. Real-lab probes do not certify the UI workflow or Siri.
- `e236399`: read-only owned-list discovery. `67f0e2c`: explicit ownership-checked binding helper. `e11c7b3`: UI for manual list selection/binding. E2/E3 CI for `e11c7b3` green.
- `7986f03`: documentation-only control write after transient tool-call security blocking; `f1fe7e5`: manual flush button for previously queued versioned account changes. E2/E3 CI for `f1fe7e5` green.
- `db60255`, `9942cdd`, `58348f6`: cloud-aware account item store and UI routing. For a bound list, add/update/delete are persisted with a versioned queued operation; unbound lists remain local-only; unconfirmed existing items fail closed. E2/E3 CI for `58348f6` green.
- `776441d`: five additional unit tests for the new cloud-aware store. E3 CI run 42210390446: 106 passed, 1 failed because an assertion expected different error text; E2 gate passed. `30d7846`: corrected the assertion; CI result pending at journal update.
- Distinction: existing queue/retry/integration tests already covered underlying mechanisms; new tests cover UI-facing store integration, not a newly invented sync architecture. Avoid repeating completed work.
- **Open:** verify latest CI; implement automatic queue flush after user edits with safe account/session lifecycle; server-to-local reconciliation and clear offline/conflict UX; complete Siri add-to-target-list and locked-screen device test. No automatic guest import or list-name mapping. No production deployment without explicit approval.

- Follow-up 2026-11-06: corrected test assertion `30d7846` passed E2 #131 and E3 #210. `4d91667`, `9aee648`, `46d236a` wire best-effort automatic flush after a bound account edit has been durably queued. The flush verifies current account and keeps unconfirmed operations on failure; manual retry remains. New CI pending. Limitations: no background/offline retry scheduler, concurrent edit notifications while a flush is running may await another trigger, no remote-to-local import, no Siri acceptance. Do not mark E3 complete.

- Follow-up: E2 #135 and E3 #218 passed on `46d236a`. `e93fb1c` adds durable-notification regression test; `04239da` coalesces queue notifications received during an active automatic flush and performs another pass. CI for these commits pending. No background network-resume trigger yet.

- Follow-up 2026-11-06: E3 #224 and E2 #138 passed on `04239da`. `5ec808e` registers an account-scoped browser `online` listener to retry durable cloud queue after connectivity returns; `b5b8429` corrects misleading UI text. `online` signals connectivity only, not guaranteed server reachability; failed operations remain queued and manual retry is available. No background service worker sync, no guest upload, no production release. CI pending.



<a name="log-061"></a>


<a name="log-061-h1"></a>

## 2026-11-06 · End-of-day checkpoint

- Verified latest CI: E3 run #232 and E2 run #142 both succeeded on `9801569`; earlier E3 #230 and E2 #141 also succeeded on `b5b8429`.
- E0/E1/E2 complete; E3 in progress, not accepted. Account-bound edits queue atomically, auto-flush on edit, coalesce concurrent notifications and retry on browser `online`. Unbound/guest data remain local. Manual retry retained.
- Attempted read-only reconciliation preview in `AuthenticatedApp.tsx`, but GitHub writes were blocked; **no preview implementation committed**. Existing headless reconciliation logic is read-only and unintegrated in UI.
- Next: read-only remote/local preview, safe explicit reconciliation with conflict/version handling, actual Siri direct add to chosen list and iPhone acceptance, then release gate. No production deployment approved.
- Estimate for next E3-gated release: roughly 70% implementation progress (subjective, not a test metric). Core cloud security/storage/queue done; cross-device read path and Siri end-to-end acceptance remain significant. Roadmap does not explicitly promise a release immediately after E3; release requires separate verification and approval.



<a name="log-062"></a>


<a name="log-062-h1"></a>

## 2026-11-07 · E3 read-only cloud comparison UI

- Verified preceding checkpoint CI E3 #234 and E2 #143 both successful.
- `c9c8281`, `2f426ba`, `9728aef`, `c5f4506`: account-scoped, verified-session read-only comparison button wired to existing `createAccountSync.preview()`. Displays remote-only count, conflict count and pending queue count. Clears preview on account/list change. No automatic merge or local writes.
- CI for latest UI changes pending. Remaining: explicit safe reconciliation/import with version handling, end-to-end cross-device acceptance, Siri direct add and iPhone tests. Production untouched.

- 2026-11-07 follow-up: E3 #242 and E2 #147 passed for read-only comparison UI. `1e71859` adds account-scoped atomic IndexedDB primitive to import only server-only items with confirmed version, rejecting existing items, versions, queued edits, and wrong mappings; `1c098aa` adds two regression tests. This is a guarded persistence primitive, **not yet wired to UI or an automatic merge**. New CI pending. Do not count cross-device reconciliation as accepted.

- 2026-11-07: E3 #248 and E2 #150 green for guarded import primitive. `9a47df4` adds account-sync explicit remote-only import with fresh remote snapshot, conservative conflict gate, version-preserving atomic local writes; `1091e56` and `a64f37e` wire confirmation button and workspace refresh. Import is opt-in; no overwrite or automatic merge. **Limitations:** partial import possible if later item fails; server may change between fetch and local commit; cross-device acceptance and CI for UI integration pending. No production release.

- 2026-11-07 verification: E3 #256 failed TypeScript build (account-sync mock omitted newly required import dependency), while 110 unit tests and E2 #154 passed. Fixed test mock (`fbdc5a5`); replaced per-item import loop with atomic IndexedDB batch (`add5ba0`, `06f1591`, `6b1ac71`), with success/rollback regressions (`b78c8c1`). CI pending. Batch eliminates local partial import on IndexedDB conflict; server snapshot can still change after fetch and before commit, and cross-device acceptance remains pending.

- 2026-11-07: E3 #268 and E2 #160 passed on atomic import tests. `ae35794` re-fetches and compares complete remote item snapshots (including versions) before local batch commit; `ff04e7b`/`6e1bd2b` add changed/stable snapshot tests. Optimistic double-read reduces stale imports but cannot eliminate server changes between final read and IndexedDB commit; no server transaction or live multi-device acceptance yet. CI pending, production untouched.

- 2026-11-07: E3 #276 and E2 #164 passed on snapshot double-read guard. `d4d16e1`/`b74b5fd` add account-invalidation-mid-import and pending-local-conflict regression tests. CI pending. These are tests of existing fail-closed behavior; no production deployment. Remaining: server-side revision handshake/tombstones and actual cross-device iPhone acceptance, Siri direct add.

- 2026-11-07: E3 #282 and E2 #167 green. Added read-only tombstone fetch/validation (`676ea3b`) and conservative local/pending deletion-review planner (`ecdd95b`) with four tests (`c333bda`). No automatic local deletion, no UI integration yet. Need test with RLS and actual server schema, version-aware deletion reconciliation, and CI. Production untouched.

- 2026-11-07: E3 #290 and E2 #171 green. Added version-aware read-only tombstone classification (`e151a33`) with five tests (`816bda1`), account-scoped preview (`b3a5df6`) and UI button (`dc75d64`). Deletions are never applied automatically; known versions are evidence for review, not proof of unchanged local data. CI for new changes pending, no production release.

- 2026-11-07: E3 #302 and E2 #177 green. Added `applyReviewedRemoteDeletions` transactional IndexedDB primitive (`38224ab`) and three regression tests (`2c8bad1`). Checks mapping, exact item snapshot, expected confirmed version and pending queue; all-or-nothing. Not exposed in UI or called by sync yet: needs fresh server tombstone revalidation, explicit user review/confirmation and CI before enabling. No production changes.

- 2026-11-07: E3 #308 and E2 #180 green. Added `applyConfirmedDeletions(reviewedIds)` orchestration (`03d91c3`): requires explicit IDs, classifies with known versions, re-fetches and compares tombstones, then uses atomic local guarded deletion. Two fail-closed tests (`1ab577c`). This API is not wired to the UI; user confirmation and item-level review remain necessary. CI pending; no production changes.

- 2026-11-07: E3 #314 failed during test transform due to a missing parenthesis in tombstone signature; E2 #183 passed. Corrected expression (`959d800`) and supplied tombstone `.not()` mock (`e0d4e2a`). Await CI before enabling reviewed deletions in UI. Production unchanged.

- 2026-11-07: E3 #320 and E2 #186 green. Deletion preview now includes local item names (`f41e625`); UI displays exact candidate names and requires a second explicit confirmation (`9d11302`) before calling guarded coordinator. Fixed equal-version tombstone eligibility (`6859e46`) and added regression assertion (`1eba552`). New CI must pass before any acceptance. No production deployment.

- 2026-11-07: E3 #330 and E2 #191 green. Added three coordinator regression tests (`6223565`) for stable deletion confirmation, changed server tombstone between reads, and account invalidation during recheck. These are simulated two-device/race tests, not physical iPhone tests. Await CI and disposable-lab validation. Production unchanged.

- 2026-11-07: E3 #334: 133 unit tests passed, TypeScript build failed because mocked `readAccountItemVersions` inferred `never[]`; E2 #193 passed. Corrected test mock return type (`daa9b6e`). Await fresh CI. No lab tests or production changes performed.

- 2026-11-07: E3 #338 and E2 #195 green. Added disposable Supabase lab integration scenario (`bdf939f`) for server add → local import → server tombstone → read-only review → explicit local deletion → version persistence. Lab is strictly gated by E3_LAB_URL and a fixed disposable project hostname; ordinary unit CI skips it without credentials. Await build and separate lab execution; no production changes.

- 2026-11-07: E3 #342 and E2 #197 green. Added offline-edit-vs-server-tombstone coordinator regression (`5546cf2`): pending local edits classify as conflicts and block confirmed deletion. Disposable real-cloud integration scenario exists but has not been executed with lab credentials; do not claim end-to-end validation. Production unchanged.

- 2026-11-07: E3 #346 and E2 #199 green. Added IndexedDB regression tests (`9a35509`) for repeated reviewed tombstone confirmation and stale expected version after a newer recorded server version. Await CI. No production deployment.




<a name="log-063"></a>


<a name="log-063-h1"></a>

## 2026-11-07 · E3 consolidated acceptance checkpoint

- Agreed a **fixed 22-case E3 acceptance matrix** in `docs/E3_FINAL_TEST_MATRIX.md`. After this package, new hypothetical scenarios go to post-E3 backlog; exceptions are real defects, security violations and mandatory acceptance blockers.
- Automated suite: **E3 #370 and E2 #211 passed** on commit `89835568310ba552b629b0238be5544d34d302dd`. These validate the automated portion (matrix 1–18), not physical iPhone or Siri.
- Hosted Supabase integration: **manual E3 disposable cloud integration #5 SUCCESS** on `feature/e3-cloud-auth`, commit `7d39d596625bde679ea46a59572a108be57e6e85`, 21 seconds. Covers queued add, idempotent retry, version conflict and explicit tombstone review/deletion (matrix 19–20). Previous attempts exposed a trailing slash in the E3_LAB_URL secret and a genuine lab RLS issue.
- Confirmed root cause of tombstone failure: lab policy `items_read` excluded `deleted_at IS NOT NULL`. With explicit user authorization, modified **only disposable lab** `gmrqeubhotjpmtwokfeq` to `TO authenticated USING (can_access_list(list_id))`; verified policy via read-only query, rerun passed. Reviewed SQL patch stored in `docs/E3_TOMBSTONE_RLS_PATCH.sql`; **not deployed to production**.
- Security advisors in disposable lab reported existing privileged-function warnings; review required before release. Green integration tests are not blanket security certification.
- **E3 remains IN PROGRESS**: matrix 21–22 (iPhone offline/restart and Siri direct add to synchronized list, including lock-screen behavior) unverified; Siri receiver not yet implemented. No published PWA deployment, production schema change, or final E3 acceptance.
- Source-of-truth progress references: `docs/E3_FINAL_TEST_MATRIX.md`, `docs/E3_DISPOSABLE_LAB_RUNBOOK.md`, `docs/E3_TOMBSTONE_RLS_PATCH.sql`. Functional requirements, architecture and roadmap are updated by dated 2026-11-07 supplements, retaining earlier baselines.



<a name="log-064"></a>


<a name="log-064-h1"></a>

## 2026-11-08 · Siri Shortcut import questions: physical iPhone inspection

- User inspected the existing manual Shortcut on Russian-language iOS. Tapping the shortcut name opens rename/icon/duplicate/move/home-screen menu, **not** import setup. Bottom information (ⓘ) opens **«Подробнее»**, which contains **«Вопросы импорта»**.
- «Вопросы импорта» explains that questions are asked when importing this Shortcut on another device and their answers are inserted into the Shortcut. «Добавить новый вопрос…» opens **«Выбор параметра»**: available action parameters include **«Запрос»**, **«Тип данных»**, **«Ответ по умолчанию»**, **«Перенос по строкам»** under input prompt, and **«URL-адрес»**, **«Метод»**, **«Заголовки»**, **«Тело запроса»**, **«Значения JSON»** under «Получить содержимое URL».
- **Confirmed:** Apple Shortcuts import questions can target concrete action parameters without manually editing actions after import. **Not confirmed:** a fully automatic secure account/token pairing, one-tap installation, token rotation, or voice invocation; import questions alone do not obtain credentials from the PWA.
- **Security:** Do not share the existing manual Shortcut; it contains a live personal scoped bearer token. Build a separate secret-free template and verify its import/pairing behavior before publishing any iCloud link. No keys were revealed in shared screenshots.
- **Next:** design and test a secret-free template + safe one-time account pairing in disposable lab, with cross-account isolation, revocation, expiry and replay checks. The user should not have to configure HTTP/JSON/token fields. Real iPhone publication of the safe template requires user participation. Production unchanged.
- Companion design: `design/siri-one-tap-onboarding.md` (commits `5a2f8a8`, `5aa8973`).



<a name="log-065"></a>


<a name="log-065-h1"></a>

## 2026-11-08 · Physical iPhone Shortcuts persistence experiment

- User created separate **«Тест хранения»** Shortcut using only harmless literal `TEST-12345`, no credentials. Native Russian actions: **«Текст»**, **«Сохранить»** (file) and **«Получить файл из папки»**.
- In **«Сохранить»**: disabled **«Спросить о месте сохранения»**, selected `Shortcuts` folder, entered path `test-storage.txt`, enabled **«Перезаписать, если файл существует»**. First execution showed `TEST-12345` with no folder prompt.
- In **«Получить файл из папки»**: explicitly selected `Shortcuts` folder rather than auto-bound **«Сохраненный файл»**, set path `test-storage.txt`. Read returned `TEST-12345`.
- User then **deleted both the «Текст» and «Сохранить» actions** and ran the remaining read-only action again. Screenshot shows `TEST-12345`. **Confirmed: native Shortcuts can read a file persisted across separate executions without manual selection.**
- **Not confirmed:** safe storage of bearer secrets, device-only isolation, iCloud backup/sync behavior, keychain protection, pairing-code exchange, import of a neutral template, and voice invocation. A normal file in the Shortcuts folder is not a secure credential vault; do not put live tokens there without threat review. No production changes.
- Next: evaluate safer credential architecture and whether file-based storage is acceptable for narrowly scoped, short-lived revocable credentials; investigate app-side authorization alternatives. User's test file may be deleted later as part of test cleanup.



<a name="log-066"></a>


<a name="log-066-h1"></a>

## 2026-11-08 · Siri credential and compromise-recovery decision

- User approved **non-expiring, revocable, add-only Siri credentials** instead of 90-day expiration/automatic rotation. Each credential is scoped to one authorized cloud list; enrollment requires a signed-in user. Local-only lists remain usable without an account, but are not eligible for the current cloud Siri integration.
- Siri adds must work independently of an active PWA session; do **not** require account login for every voice command. Changing the account password currently does **not** invalidate a separate Siri bearer credential. Product recovery should offer a clear **«Это добавил не я»** path that revokes Siri access (including all Siri keys when appropriate), without deleting lists, and optionally handles account-session security separately.
- Proposed UI: **«Настройки → Устройства и Siri»**, readable Siri activity (time and device name only if trustworthy), clear disconnect/reconnect, explicit recovery action. No requirement that user understand tokens or know to revoke a key. Consider server-enforced rate limits, quotas, abuse detection and response minimization; do not expose list contents or revisions to bearer callers. No automatic expansion of credential privileges if other Siri functions are introduced.
- **Status:** architecture/product decision only, **not implemented**. Existing disposable lab still uses 90-day credential expiry and returns technical receipt; one-tap pairing and recovery UI are pending. See `design/siri-pairing-protocol-v0.md` commit `5caa1ca`. Production unchanged.
- Next implementation: audit existing lab Siri SQL/RPC and tests, prepare minimal reviewed migration in isolated lab, verify authorization/revocation/quotas with A/B accounts before any UI changes.



<a name="log-067"></a>


<a name="log-067-h1"></a>

## 2026-11-08 · Read-only lab audit before Siri pairing implementation

- Inspected actual disposable Supabase project `gmrqeubhotjpmtwokfeq` RPC definitions; **no schema/data writes**.
- `enroll_siri_shortcut` requires `auth.uid()` and ownership of a nondeleted cloud list, issues a 64-character random hex token, stores SHA-256 hash and **90-day** expiry. `revoke_siri_shortcut` only revokes credentials owned by the authenticated actor. `list_siri_shortcuts` checks owner and list.
- `siri_add_item` checks hashed token, nonrevocation, expiry and exact list ID, then writes an item; uses explicit operation UUID for idempotent retry. **Already has a per-token cap of 60 new operations per rolling hour**; do not claim rate limiting is entirely absent. It currently returns `operation_id`, `list_revision`, `item_version` in receipt; public response minimization remains outstanding. Rate limit is per-token only, not per-list/account/global.
- Edge Function currently auto-generates `operationId` when missing, which permits duplicate adds after retry without stable ID. Credential may be replayed from any device that has its bearer token; no device attestation. No pairing-code flow exists yet.
- Next safe changes: review DDL and migrations for non-expiring credential semantics; plan pairing endpoint and user-facing recovery; write lab-only tests for cross-account, revoke-all, spam limits, receipt minimization and retry. Do not modify production.



<a name="log-068"></a>


<a name="log-068-h1"></a>

## 2026-11-08 · Siri implementation batch 1 (disposable lab only)

**Applied** migration `siri_indefinite_credentials_revoke_all_minimal_receipt` to Supabase lab `gmrqeubhotjpmtwokfeq` (NOT production). Changes:
- `siri_shortcut_credentials.expires_at` now nullable; `enroll_siri_shortcut` issues non-expiring tokens (`expires_at = NULL`) and no longer returns `expires_in_days`. Existing 90-day credentials retain their existing expiry.
- `siri_add_item` accepts NULL expiry while rejecting revoked/expired tokens; preserves per-token 60/hour cap, owner/list checks and item operation idempotency. Success/retry response reduced to `operation_id` only; internally saved operation receipt still includes revision/version for synchronization.
- Added authenticated-only `revoke_all_siri_shortcuts()` RPC that revokes all currently active Siri credentials for the signed-in owner; no account/list deletion. `EXECUTE` revoked from `PUBLIC` and `anon`, granted to `authenticated`.

**Automated DB tests executed:** transaction-subblock rollback test checked A enrollment creates NULL-expiry credential, B cannot enroll for A's list, and A's revoke-all marks credential revoked. All assertions passed; intentionally rolled back all test writes. Postcheck active indefinite credentials = 0. No production changes. Note: this is a database-level test, **not yet** an end-to-end Edge Function/iPhone test.

**Security advisor:** read-only scan run. It reports existing `rls_enabled_no_policy` informational findings for six internal tables and `authenticated_security_definer_function_executable` warnings for intentional RPCs, including Siri. Each must be reviewed for correct privilege and auth checks before release; no blanket dismissal. Remediation: https://supabase.com/docs/guides/database/database-linter?lint=0029_authenticated_security_definer_function_executable .

**Outstanding:** one-time pairing flow, client recovery UI, recent Siri activity, account/list/global quotas, retry stable operation ID in Shortcut, end-to-end tests and review of existing RPC grants. Existing PWA still displays 90-day messaging and must be updated before user-facing test. Do not claim feature complete.



<a name="log-069"></a>


<a name="log-069-h1"></a>

## 2026-11-08 · Siri implementation batch 2: one-time pairing RPCs

**Lab-only DB migrations** on disposable project `gmrqeubhotjpmtwokfeq`:
- `siri_single_use_pairing_requests`: RLS-enabled `public.siri_pairing_requests` with no direct anon/authenticated table access, code SHA-256 hash (never plaintext at rest), owner/list FK, 10-minute expiry and consumed timestamp. Authenticated owner RPC `create_siri_pairing(p_list)` checks ownership/nondeleted list and limits to 5 requests per owner per rolling hour; issues 64-hex-character high-entropy one-time code. Service-role-only `exchange_siri_pairing(p_code)` locks pairing row, validates unconsumed/unexpired state and list ownership, atomically consumes code and creates a separate non-expiring add-only Siri credential. No production changes.
- `siri_pairing_exchange_service_role_grant_fix`: first implementation mistakenly checked `current_user='service_role'` **inside a SECURITY DEFINER function**, where current_user resolves to function owner, so exchange failed. Removed invalid check; retained `REVOKE ALL ... FROM public,anon,authenticated` and `GRANT EXECUTE ... TO service_role`. Must verify effective grants and service-role-only RPC access before release.

**Tests:** transactional rollback test created pairing as user A, exchanged as service_role, asserted 64-char credential, attempted replay and asserted rejection; **passed**. Earlier failure was diagnosed and corrected, not counted as passing. All test writes rolled back. Not yet tested: concurrent double redemption, expiry, cross-account denial for pairing, issuance cap, full HTTP endpoint, UI, Siri on iPhone. No user secrets printed or shared.

**Important UX limitation:** 64-character code is deliberately strong but unsuitable for manual entry. Pairing UI/Shortcut transfer must be designed and verified before user-facing release; never present this as one-tap setup. Storing redeemed bearer key in plain Shortcuts/iCloud file is still an unresolved security tradeoff. Do not use real credential in file until review.



<a name="log-070"></a>


<a name="log-070-h1"></a>

## 2026-11-08 · Siri pairing test batch 3 and strict one-button UX

**Reaffirmed mandatory acceptance:** the user performs only the clear **«Подключить Siri»** action (plus unavoidable native Apple confirmation if required). No typing/copying pairing codes, no manual editing Shortcuts HTTP/JSON/headers, no token handling. The 64-hex pairing code is internal server material, not a user step. The current code-based RPC **does not yet fulfill this UX**. Need validate an Apple-supported secure handoff before claiming the feature complete; if PWA + Shortcuts cannot accomplish it, stop and propose a native App Intents approach rather than degrade acceptance silently.

**Lab verification:** effective routine privileges checked: `create_siri_pairing` and `revoke_all_siri_shortcuts` executable by `authenticated` (and postgres); `exchange_siri_pairing` only by `service_role` (and postgres), not anon/authenticated. In a rolled-back transaction, A created pairing; B attempted to create for A's list and was denied; expired pairing was denied on exchange. **Passed.** First test attempt to force expiry violated table CHECK `expires_at > created_at`; corrected test fixture to backdate both timestamps and reran successfully. No permanent test writes.

**Remaining gates:** simultaneous redemption race, pairing issuance cap, HTTP pairing endpoint with abuse limits, iPhone one-button feasibility, safe secret persistence, Siri voice and lock screen, UI incident recovery. No production changes.



<a name="log-071"></a>


<a name="log-071-h1"></a>

## 2026-11-08 · Siri implementation batch 4: pairing HTTP adapter

- Added `supabase/functions/siri-pair/index.ts` to feature branch commit `4e60f32`. This lab-only POST JSON adapter accepts only a 64-hex `pairingCode`, rejects malformed/oversized requests, invokes the service-role-only atomic `exchange_siri_pairing` RPC, returns only `token` and `listId` with `Cache-Control: no-store`, and uses generic failure responses. No plaintext code/token logging in the function.
- Deployed `siri-pair` v1 **ACTIVE** in disposable Supabase lab `gmrqeubhotjpmtwokfeq` with `verify_jwt=false`: pairing code is the high-entropy one-time exchange authorization, not a user JWT. **Not deployed to production.**
- Deployment status verified by Supabase connector. HTTP runtime smoke test **not yet executed**: local container has no DNS resolution to the lab host; do not mark endpoint end-to-end tested. Database exchange/replay tests from previous batch remain passing.
- The server endpoint is a building block only: **one-button Apple Shortcuts onboarding is NOT solved**, and safe bearer storage in Shortcuts is not validated. Do not expose the code as a user step. Remaining: actual HTTP tests, concurrent exchange, per-IP abuse control, secure automatic handoff, revocation UX, Siri voice/iPhone verification.



<a name="log-072"></a>


<a name="log-072-h1"></a>

## 2026-11-08 · HTTP lab limitation resolved and live smoke test

- Direct HTTP from local execution container failed **DNS resolution** of `gmrqeubhotjpmtwokfeq.supabase.co` (not evidence of an Edge Function fault). Instead used the lab's existing `pg_net` `net.http_post` to reach the same deployed endpoint from Supabase infrastructure; no third-party browser or paid TinyFish run.
- **Negative HTTP test:** POST JSON `{\"pairingCode\":\"invalid\"}` to `/functions/v1/siri-pair` returned HTTP **400** and generic `Invalid request` response (request id 2).
- **Positive HTTP test:** generated a genuine 10-minute one-use code for test account A and its test list entirely within lab SQL (no plaintext code printed); POST to deployed `siri-pair` returned HTTP **200**. Validated response contains 64-character `token` and `listId` without printing token (request id 3).
- **Cleanup:** revoked the newly issued test credential by its token hash (1 row) and deleted the `pg_net` HTTP response row containing the temporary bearer token. The test pairing request/consumed record remains as a harmless lab fixture. No production changes.
- **What is verified:** real HTTP connectivity, JSON validation, service-role RPC exchange and issuance through deployed Edge Function. **Not yet verified:** concurrent redemption, repeated HTTP exchange with same code, expiration through HTTP, Apple Shortcut installation/secure storage/voice. One-button UX remains required.



<a name="log-073"></a>


<a name="log-073-h1"></a>

## 2026-11-08 · Russian iOS Shortcuts documentation quality gate

Following user feedback about incorrect Russian action labels and incomplete instructions, **paused iPhone testing** and created `docs/06_IOS_SHORTCUTS_RU_REFERENCE.md` (commit `34a2c97`). Checked official Apple Russian iOS 26 Shortcuts guide (creation, action search, Ask for Input, URL contents/API, import questions, URL schemes), separated Apple-confirmed names from names observed on the user's phone and unverified guesses, documented known discrepancies and complete-instruction checklist. **Mandatory**: consult reference before future Shortcuts instructions, do not invent translated action names, do not instruct use of unavailable controls, and never modify the working manual Siri Shortcut for experiments. This is a project-focused verified reference, **not an exhaustive catalog of all actions**.



<a name="log-074"></a>


<a name="log-074-h1"></a>

## 2026-11-08 · Siri pairing automated HTTP replay and rate-limit tests

- **Rate limit:** transactional SQL test accounts for existing lab pairing requests, creates enough to reach 5/hour, confirms next attempt is rejected; **PASS**, writes rolled back. Initial test incorrectly assumed an empty hourly window; corrected test fixture rather than changing production logic.
- **Real HTTP replay:** created one fresh test pairing code without printing it, submitted **two** POSTs to deployed `/functions/v1/siri-pair` via lab `pg_net` (request IDs 4 and 5). Results: one HTTP **200** with token, one HTTP **403** without token. **PASS:** only one exchange succeeded. This verifies replay rejection under two near-simultaneous HTTP requests, but does not prove all possible concurrency interleavings.
- **Cleanup:** revoked the single issued test credential by hash; deleted both HTTP response rows including the one that held a bearer token. No production changes.
- **Remaining critical gate:** secure, genuinely one-button iOS Shortcut installation + pairing remains unproven; do not ask user to build manual commands or pretend that URL-run of an already installed Shortcut solves installation. Need either verified native iOS handoff or native App Intents fallback.



<a name="log-075"></a>


<a name="log-075-h1"></a>

## 2026-11-08 · Apple Siri one-button platform decision gate

Researched official Apple Shortcuts iCloud sharing, import questions, URL schemes, App Intents, App Shortcuts and testing docs. Documented verified vs unproven mechanisms and architecture comparison in `design/siri-onboarding-platform-decision.md` (commit `f77a601`). **Finding:** PWA+iCloud Shortcut automatic secure one-button credential handoff is unproven; native App Intents has documented immediate Siri availability after native app install, but requires native build/signing/distribution and real-device tests. No claim that native companion is implemented or that PWA is impossible. Await user architecture/distribution decision; no production changes.



<a name="log-076"></a>


<a name="log-076-h1"></a>

## 2026-11-08 · Product strategy confirmed by user

No Mac/Xcode; first release is a maximally functional, well-tested PWA. Native iOS (and paid tooling) only after evaluating PWA, no commitment now. Siri one-button UX remains non-negotiable: include only if technically verified on PWA, otherwise explicitly defer to native phase without blocking PWA release. Preserve Siri lab work, stop speculative native implementation. Architecture decision documented in `design/siri-onboarding-platform-decision.md` (commit `970783f`). Production untouched.



<a name="log-077"></a>


<a name="log-077-h1"></a>

## 2026-11-08 · PWA-first E4 batch: rename existing item (FR-003-03)

Following user-approved PWA-first release strategy, resumed E4 instead of native Siri development. Inspected canonical requirements and roadmap: FR-003-03 (rename existing item preserving ID and purchase status) is mandatory and previously planned. Implemented on isolated `feature/e3-cloud-auth` branch:
- shared item-name validation `normalizeItemName` in `src/domain/shopping.ts` (`f6f246d`);
- `useShopping.rename` persists same item identity with updated name using existing account-aware item store (`5f2811a`);
- inline form with Save/Cancel and labels in `src/App.tsx` (`4dca895`);
- three Vitest cases for trimming, validation and item-identity preservation (`f803be1`).

**Verification status:** source commits completed; automated Vitest/build and physical iPhone checks **NOT YET RUN**, so FR-003-03 remains **implemented, not verified**. Existing cloud queue may block consecutive edits pending sync; this is not silently bypassed. No production deployment, no main/docs changes. Next: CI/build regression and actual guest/account persistence tests before marking accepted.




