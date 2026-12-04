# SYNC-CORE — инвентаризация зависимостей реструктуризации
03.12.2026 по календарю проекта (поручение 02.12.2026 20:54 UTC).
[Новые правила и исходный аудит](SYNC_RESTRUCTURE.md) · [Требования](../../01_REQUIREMENTS.md#sync-simple-20261203).

## Объём и достоверность
Точный HEAD feature/e4-accepted-reintegration проверен: 14fee1c4eb0d735faf07ae98c837432dd30c8f0c. Получено полное рекурсивное дерево Git (truncated=false, 509 записей, 482 файлов). В этом проходе исходный текст всех 100 нетестовых src/*.ts(x) и всех 73 cloud/drafts/*.sql получен с точной ревизии без сообщённых ошибок; выполнена статическая инвентаризация импортов, именованных функций, хранилищ, RPC и тематических зависимостей, целевой код дополнительно прочитан. Прочитаны четыре Edge Function, AGENTS.md, package.json, vite.config.ts и три ключевых CI workflow. Тестовые файлы (84 src unit, 105 tests spec/sql/py) перечислены и предварительно сгруппированы по именам, не прочитаны все утверждения. Это статический инвентарь файлов и основных путей, а не формально доказанная транзитивная полнота динамических вызовов, не анализ живого каталога БД и не тесты. Не утверждать, что число файлов равно объёму изменений. Новых моделей конфликтов не строили.

## 1. Зафиксированное правило
При переименовании в занятое другим активным объектом имя — автоматический no-op: сохранить прежнее имя, продолжить обмен. При равной метке — первое обработанное сервером значение. Уникальность — ограничение допустимости, а не отдельный бизнес-конфликт. Не создавать дополнительные меню/выборы. Остальные правила из SYNC_RESTRUCTURE сохраняются.

## 2. Главные цепочки и реальные зависимости

| Вход / функция | Клиентская цепочка (существенные модули) | SQL / результат |
|---|---|---|
| Покупки | App/useShopping → cloud-aware-item-store/account-item-store → storage.accountOperations → account-batch/account-sync → pending-operations/versioned-mutation/remote-mutation | push_e4_account_changes (038), apply_e4_item_change/apply_item_change/add_e4_ordered_item (028/034/048), отдельный add_e4_late_purchase_v2 (051/053); per-op receipt |
| Метаданные | App → AuthenticatedApp.syncLocalListChanges → storage.accountListMappings.pendingMetadata → e4-cloud-list-operations/e4-cloud-list-metadata | apply_e4_list_metadata (023/028), apply_e4_list_symbol_v2 (057); expected_revision |
| Новый список | App → storage.accountDraftLists → sync-account-drafts → e4-list-equivalence / e4-cloud-list-create → promoteAccountDraft | create_e4_list (026), create_e4_list_symbol_v2 (057), create/inspect/resolve_e4_list_creation…v2 (059); подтверждение цели и дочерних операций |
| Завершение / архив / удаление | App/AuthenticatedApp → list-intent-enqueue → storage.accountCompletionRequests / accountCompletions → list-intent-integration/worker/origin/recovery; прежний cloud-completion-* | complete_e4_list (025/027/033/041/054), apply/inspect/cancel/resolve/fence/recheck v2 (048–061), archive+removal+receipt/feed; старый путь защищён replay |
| Ручное объединение | App/ListMergeDialog → domain/list-merge → cloud-list-merge / list-intent-enqueue → pendingMerge и worker | preview_e4_list_merge / merge_e4_personal_lists (037/054), capture_e4_merge_origins_v2, plan/apply_merge_v2, execute_proven_merge_v2 (048/061) |
| Облачная сортировка | App.changeItemSort → cloud-list-sort → pendingSort + list-sort/metadata | apply_e4_list_sort_v2 (058), sort_mode/sort_revision. Локальный sortShoppingItems/ordering оставить. |
| Перенос | AuthenticatedApp → guest-import → storage.guestImports → verify metadata/items/archive → confirmGuestImport | import_e4_guest_profile/import_e4_profile_merge (029/032/057), e4_guest_imports receipt. Активную часть заменить общими add; историю не заменять активными покупками. |
| Входящий обмен | cloud-list-watch → recovery/AuthenticatedApp → account-feed, sync-event-runtime/feed/state/fate → storage.applyAccountFeed | snapshot/pull_e4_account_changes (038), pull_e4_account_changes_v2 (041); cursor, данные и семантика исчезновения |
| Индикаторы / старые меню | storage.readListSyncWork → list-sync-ledger/sync-workspace-model → SyncIndicator/SyncWorkspace/list-intent-workspace | Отдельный бизнес UI решений удалить; сохранить техническое состояние передачи, ошибки, уведомления об исчезновении контекста. |
| Удаление аккаунта и авторизация | auth-controller/auth-scope/verified-account/signout-guard; account-deletion/useAccountDeletion/AccountDeletionDialog → storage.accountDeletions/installationIdentity | 039/042–045, deletion worker, ACL/RLS/API guard. Не заменять на LWW, не ослаблять. |

## 3. Проверенные точки реструктуризации
1. [remote-mutation.ts](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/src/data/remote-mutation.ts): payload update/delete содержит expected_version, поля, operation_id, но не исходную метку изменения; created_at передаётся только для add при заданном createdAt. [031](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/cloud/drafts/031_e4_item_field_clocks.sql) set_item_field_clocks использует clock_timestamp(); item-conflict.ts recordEditTimes формирует клиентские метки по группам name/purchased/amount. Передачу исходной метки сделать обязательной для новых команд, не обновлять при retry. Гранулярность часов — технический вопрос выбора минимального контракта, не новое пользовательское меню. Серверный timestamp нужен отдельно для учёта и безопасности.
2. [030](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/cloud/drafts/030_e4_unique_list_names_CI_ONLY.sql) guard_active_list_name — trigger с account/name lock, исключением 23505; комментарий прямо говорит о сохранении ранее существовавших дублей. [034](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/cloud/drafts/034_e4_ordered_item_and_name_conflict_CI_ONLY.sql) e4_item_name_key и ручной resolve, локальное checkItemNames. Нельзя считать все активные имена уникальными без проверки данных. В целевом writer занятый rename — подтверждённый no-op, не техническая ошибка/повтор. Для add-only и других добавлений использовать единое автоматическое правило; проверить фактическую уникальность и старые дубли перед вводом ограничения, не удалять существующие данные самостоятельно.
3. [e4-list-equivalence.ts](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/src/data/e4-list-equivalence.ts) cloudListEquivalenceEnabled зависит от cloudListSortEnabled(), а parseListCreationReceipt/readListCreationTarget требуют sortMode/sortRevision. Сначала отвязать обязательную проверку создания и прочие consumers от sort, потом убирать облачную часть. Пиктограмма и локальная сортировка сохраняются. Аналогично e4-cloud-list-metadata, storage, App.
4. [cloud-archive.ts](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/src/data/cloud-archive.ts) импортирует ListIntentReceipt; verifyReceiptArchives/fetchReceiptArchives/mergeVerifiedArchive обеспечивают целостность архива. Отделить общую проверку архивной записи от прежних review/resolve, не удалить вместе с list-intent-origin. PurchaseHistory сохраняется; itemNameKey для поиска истории не равно дедупликации записей.
5. [038](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/cloud/drafts/038_e4_account_change_feed_REVIEW_ONLY.sql) account_feed_positions/events, push/pull/snapshot; [041](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/cloud/drafts/041_e4_sync_events_REVIEW_ONLY.sql) annotate_e4_removals и semantic pull, причины deleted/merged/completed/archived. Входящий exchange не заменять полным чтением каждого списка; preserve cursor+data, удаление/архив и безопасный контекст, удалить только merge-специфичную часть после перехода. Серверный broadcast 036 — сигнал, не подтверждение данных.
6. 048 (2753 строки) содержит одновременно protocol/retention/origin/intent, plan/target, conflict/decision, object/list result, item_effect/dependency, ACL/terminal guard; 049/052 fence и admission, 050/051/053 late/equivalent, 054 legacy replay, 055 activation/GC, 056 deferred COMMIT, 059/060/061 choices/restore/recheck. Это не набор независимых файлов, которые можно вычеркнуть. Сохранить терминальную судьбу, idempotency, архивную транзакцию, доступ и старый replay на время перехода; не переносить прежний конфликтный слой в целевой writer. Не менять старые миграции: новая миграция вперёд после согласования.
7. Есть альтернативный вход записи покупки: [siri-add Edge](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/supabase/functions/siri-add/index.ts#L41) → siri_add_item (020), [siri-add-mutation.ts](https://github.com/MusicMeasurer/shopping-app/blob/14fee1c4eb0d735faf07ae98c837432dd30c8f0c/src/data/siri-add-mutation.ts) → remote-mutation. Siri ранее отложена; не включать её сейчас, будущий вход должен применять общий принцип, не обходить уникальность/terminal guard. siri-pair, account-deletion-worker, private-registration остаются независимыми. Отдельно проверены все четыре Edge Function.
8. Технический retry уже есть: sync-recovery, confirmed-queue, account-batch. Не заменять подтверждённую обработку ручной ошибкой. Не путать новый пользовательский выбор «купить/завершить/удалить» с отменённым меню решений. Специальная отмена отправленных команд (046/047/048) отмечена для оценки объёма — пользователь не отзывал её явно.

## 4. IndexedDB: 24 именованных хранилища в storage.ts
Группы:
- Рабочие данные и профильная принадлежность: items, lists, archives, profileItems, profileLists, profileArchives, localProfileRegistry, profileMigrations, profileCutover, accountItems, accountListMappings, accountItemVersions, accountArchiveCache.
- Отправка и перенос: pendingOperations, profilePendingOperations, accountOperations, accountDraftLists, accountCompletionRequests, accountCompletions, guestImports. Отдельные pendingMetadata/pendingSort/pendingMerge внутри accountListMappings. Целевой общий механизм не требует немедленно физически объединять stores. 
- Входящий обмен: accountFeed, accountSyncEvents.
- Защита: accountDeletions, installationIdentity.
Всего 24 по статическому поиску имён createObjectStore/objectStore в точном storage.ts; upgrade также использует storeName для профильных stores. Текущая версия 25 документирована. Нет разрешения удалять stores, сбрасывать IDB/очереди или понижать версию. Структурный переход должен учитывать уже отправленные операции, старый receipt и активные локальные данные. Действительный состав записей и возможные дубли на устройствах не проверялся.

## 5. Полная статическая классификация 100 файлов src
Классы — предварительное назначение, не утверждённые удаления. A: специализированный код отозванной функции — кандидат удалить после разрыва зависимостей/замены оставшихся защит. B: смешанная ответственность или зависимость — проверить/переработать по необходимости, не означает переписать файл целиком. C: сохранить назначение, возможны небольшие интерфейсные адаптации/регрессия. Все пути сверены с деревом; A+B+C=100.

### A — 7
- `src/ItemNameConflictDialog.tsx`
- `src/ListMergeDialog.tsx`
- `src/data/cloud-list-merge.ts`
- `src/data/cloud-list-sort.ts`
- `src/data/late-operation-review.ts`
- `src/domain/list-merge.ts`
- `src/list-intent-workspace.ts`
### B — 54
- `src/App.tsx`
- `src/AuthenticatedApp.tsx`
- `src/ListIndicators.tsx`
- `src/ProfileMenu.tsx`
- `src/SyncIndicator.tsx`
- `src/SyncIndicatorPreview.tsx`
- `src/SyncWorkspace.tsx`
- `src/data/account-batch.ts`
- `src/data/account-feed.ts`
- `src/data/account-item-store.ts`
- `src/data/account-sync.ts`
- `src/data/cloud-archive.ts`
- `src/data/cloud-aware-item-store.ts`
- `src/data/cloud-completion-coordinator.ts`
- `src/data/cloud-completion-failure.ts`
- `src/data/cloud-completion-preflight.ts`
- `src/data/cloud-completion-rpc.ts`
- `src/data/e4-cloud-list-create.ts`
- `src/data/e4-cloud-list-metadata.ts`
- `src/data/e4-cloud-list-operations.ts`
- `src/data/e4-list-equivalence.ts`
- `src/data/guest-import.ts`
- `src/data/item-cancellation.ts`
- `src/data/item-conflict.ts`
- `src/data/list-intent-enqueue.ts`
- `src/data/list-intent-integration.ts`
- `src/data/list-intent-origin.ts`
- `src/data/list-intent-recovery.ts`
- `src/data/list-intent-worker.ts`
- `src/data/list-sync-ledger.ts`
- `src/data/pending-operations.ts`
- `src/data/reconcile.ts`
- `src/data/reconciliation-plan.ts`
- `src/data/remote-mutation.ts`
- `src/data/remote-snapshot.ts`
- `src/data/siri-add-mutation.ts`
- `src/data/storage.ts`
- `src/data/sync-account-drafts.ts`
- `src/data/sync-coordinator.ts`
- `src/data/sync-event-fate.ts`
- `src/data/sync-event-feed.ts`
- `src/data/sync-event-runtime.ts`
- `src/data/sync-event-state.ts`
- `src/data/tombstone-plan.ts`
- `src/data/verified-list-binding.ts`
- `src/data/versioned-mutation.ts`
- `src/data/versioned-tombstone-plan.ts`
- `src/domain/item-names.ts`
- `src/domain/list-sort.ts`
- `src/domain/ordering.ts`
- `src/domain/sync-notice-ui.ts`
- `src/hooks/useListSyncIndicators.ts`
- `src/hooks/useShopping.ts`
- `src/sync-workspace-model.ts`
### C — 39
- `src/AccountDeletionDialog.tsx`
- `src/AccountEmailDialog.tsx`
- `src/ListActionNotice.tsx`
- `src/ListHeading.tsx`
- `src/ListSymbolPicker.tsx`
- `src/PurchaseHistory.tsx`
- `src/SiriSetup.tsx`
- `src/SyncContextNotice.tsx`
- `src/SyncDiagnosticsControl.tsx`
- `src/WorkspaceDialog.tsx`
- `src/WorkspaceViewport.tsx`
- `src/data/account-deletion.ts`
- `src/data/account-email-error.ts`
- `src/data/auth-controller.ts`
- `src/data/auth-flow-diagnostics.ts`
- `src/data/auth-scope.ts`
- `src/data/auth-view.ts`
- `src/data/cloud-client.ts`
- `src/data/cloud-config.ts`
- `src/data/cloud-list-watch.ts`
- `src/data/confirmed-queue.ts`
- `src/data/item-save-error.ts`
- `src/data/local-profiles.ts`
- `src/data/owned-cloud-lists.ts`
- `src/data/profile-item-store.ts`
- `src/data/signout-guard.ts`
- `src/data/siri-add-request.ts`
- `src/data/siri-credential.ts`
- `src/data/siri-shortcut-request.ts`
- `src/data/sync-diagnostics.ts`
- `src/data/sync-recovery.ts`
- `src/data/verified-account.ts`
- `src/domain/list-symbols.ts`
- `src/domain/semantic-action-gate.ts`
- `src/domain/shopping.ts`
- `src/domain/viewport-anchor.ts`
- `src/hooks/item-read-gate.ts`
- `src/hooks/useAccountDeletion.ts`
- `src/main.tsx`

## 6. Каталог SQL-файлов (73; все исходники просмотрены статически)
Исторические файлы неизменяемы. Группировка по основной роли, не список команд удаления. Определения заменяются следующими миграциями; необходимо сопоставить результирующий каталог с фактически установленными объектами перед техническим планом. Подключение к live-средам в этом проходе не выполнялось.
### base-security (30)
- `cloud/drafts/001_initial_schema.sql`
- `cloud/drafts/002_security_hardening.sql`
- `cloud/drafts/003_sync_tables.sql`
- `cloud/drafts/004_apply_item_change.sql`
- `cloud/drafts/005_pull_item_changes.sql`
- `cloud/drafts/006_membership_safety.sql`
- `cloud/drafts/007_pull_authorization_lock.sql`
- `cloud/drafts/008_ownership_infrastructure.sql`
- `cloud/drafts/009_transfer_ownership.sql`
- `cloud/drafts/010_prepare_account_deletion.sql`
- `cloud/drafts/011_account_deletion_locking.sql`
- `cloud/drafts/012_list_creation_guard.sql`
- `cloud/drafts/013_list_creation_returning_policy.sql`
- `cloud/drafts/014_disable_unsafe_account_deletion.sql`
- `cloud/drafts/015_pull_isolation_guard.sql`
- `cloud/drafts/016_mutation_isolation_guards.sql`
- `cloud/drafts/017_HOSTED_PREFLIGHT_READ_ONLY.sql`
- `cloud/drafts/017_invitation_links_AUDIT_FIX_REVIEW_ONLY.sql`
- `cloud/drafts/017_invitation_links_REVIEW_ONLY.sql`
- `cloud/drafts/018_acl_normalization_REVIEW_ONLY.sql`
- `cloud/drafts/019_internal_function_acl_REVIEW_ONLY.sql`
- `cloud/drafts/020_siri_add_REVIEW_ONLY.sql`
- `cloud/drafts/021_siri_credential_listing_REVIEW_ONLY.sql`
- `cloud/drafts/039_e4_account_deletion_REVIEW_ONLY.sql`
- `cloud/drafts/039_e4_account_deletion_schedule.sql`
- `cloud/drafts/040_e4_registration_email_status.sql`
- `cloud/drafts/042_e4_account_deletion_mail_acl.sql`
- `cloud/drafts/043_e4_private_registration.sql`
- `cloud/drafts/044_e4_account_deletion_installation_proof.sql`
- `cloud/drafts/045_e4_account_deletion_finite_ban.sql`

### preserve-adapt (6)
- `cloud/drafts/024_e4_archive_snapshot_SCHEMA_CI_ONLY.sql`
- `cloud/drafts/030_e4_unique_list_names_CI_ONLY.sql`
- `cloud/drafts/036_e4_list_revision_broadcast_REVIEW_ONLY.sql`
- `cloud/drafts/038_e4_account_change_feed_REVIEW_ONLY.sql`
- `cloud/drafts/041_e4_sync_events_REVIEW_ONLY.sql`
- `cloud/drafts/041_e4_sync_events_schedule.sql`

### sync-review (34)
- `cloud/drafts/022_e4_list_metadata_REVIEW_ONLY.sql`
- `cloud/drafts/023_e4_list_metadata_rpc_REVIEW_ONLY.sql`
- `cloud/drafts/025_e4_completion_RPC_CI_ONLY.sql`
- `cloud/drafts/026_e4_list_create_RPC_CI_ONLY.sql`
- `cloud/drafts/027_e4_list_delete_RPC_CI_ONLY.sql`
- `cloud/drafts/028_e4_item_attributes_RPC_CI_ONLY.sql`
- `cloud/drafts/029_e4_guest_import_RPC_CI_ONLY.sql`
- `cloud/drafts/031_e4_item_field_clocks.sql`
- `cloud/drafts/032_e4_profile_merge.sql`
- `cloud/drafts/033_e4_archive_purchased_RPC_CI_ONLY.sql`
- `cloud/drafts/034_e4_ordered_item_and_name_conflict_CI_ONLY.sql`
- `cloud/drafts/035_e4_completion_tombstones.sql`
- `cloud/drafts/037_e4_merge_personal_lists_REVIEW_ONLY.sql`
- `cloud/drafts/046_e4_item_cancellation.sql`
- `cloud/drafts/047_e4_item_delete_cancellation.sql`
- `cloud/drafts/048_e4_sync_intent_foundation.sql`
- `cloud/drafts/048_e4_sync_intent_schedule.sql`
- `cloud/drafts/048_e4_sync_intent_schedule_preflight.sql`
- `cloud/drafts/049_e4_list_intent_execution_fence.sql`
- `cloud/drafts/050_e4_equivalent_purchase_recovery.sql`
- `cloud/drafts/051_e4_late_purchase_add.sql`
- `cloud/drafts/052_e4_fence_admission.sql`
- `cloud/drafts/053_e4_late_purchase_admission.sql`
- `cloud/drafts/054_e4_legacy_receipt_replay.sql`
- `cloud/drafts/055_e4_activate_v2.sql`
- `cloud/drafts/055_e4_disable_gc_schedule.sql`
- `cloud/drafts/055_e4_guarded_evidence_gc.sql`
- `cloud/drafts/055_e4_install_gc_schedule.sql`
- `cloud/drafts/056_e4_deferred_execution_commit.sql`
- `cloud/drafts/057_e4_cloud_list_symbol.sql`
- `cloud/drafts/058_e4_cloud_list_sort.sql`
- `cloud/drafts/059_e4_list_equivalence.sql`
- `cloud/drafts/060_e4_saved_list_restore.sql`
- `cloud/drafts/061_e4_list_intent_recheck.sql`

### reference (3)
- `cloud/drafts/E3_LAB_ONLY_FUNCTIONS_RECOVERY_REFERENCE_DO_NOT_APPLY.sql`
- `cloud/drafts/SECURITY_PREFLIGHT_READ_ONLY.sql`
- `cloud/drafts/TEST_MIGRATIONS_ATOMIC_001_016.sql`

## 7. Испытания и workflows
e3-e4-integration-verify.yml выполняет npm test/build и WebKit, e4-postgres-recovery.yml восстанавливает историческую цепочку и выполняет SQL/python/Playwright, e4-hosted-v2.yml запускает list-intent.hosted.test.ts. Порядок старых миграций/исторических проверок не ломать. Новые проверки — минимальные по изменившемуся контракту: UTC метки, равенство, занятое имя без остановки, terminal guard, архив атомарно, offline/retry, профильная изоляция. Старые тесты ручных решений не критерий целевой версии; архивные и security assertions сохранять, смешанные тесты адаптировать. Не удалять по имени тестового файла. Тесты не запускались.
Ниже — только предварительный индекс кандидатов на предметную сверку по имени, остальные тесты сохранены в перечне. Regex захватывает также общие sync/security tests, поэтому не считать всё найденное подлежащим замене.
### candidateUnit (35)
- `src/App.completion.test.tsx`
- `src/data/account-operations.test.ts`
- `src/data/account-sync.test.ts`
- `src/data/cloud-completion-coordinator.test.ts`
- `src/data/cloud-completion-failure.test.ts`
- `src/data/cloud-completion-preflight.test.ts`
- `src/data/cloud-completion-rpc.test.ts`
- `src/data/cloud-completion-storage.test.ts`
- `src/data/e4-cloud-list-metadata.test.ts`
- `src/data/e4-list-equivalence.test.ts`
- `src/data/guest-import.test.ts`
- `src/data/item-conflict.test.ts`
- `src/data/item-name-conflict.test.ts`
- `src/data/item-sync-cancellation.test.ts`
- `src/data/list-intent-enqueue.test.ts`
- `src/data/list-intent-origin.test.ts`
- `src/data/list-intent-worker.test.ts`
- `src/data/list-intent.hosted.test.ts`
- `src/data/list-sync-ledger.test.ts`
- `src/data/local-list-merge.test.ts`
- `src/data/profile-merge.test.ts`
- `src/data/profile-transfer-pagination.test.ts`
- `src/data/sync-account-drafts.test.ts`
- `src/data/sync-coordinator.test.ts`
- `src/data/sync-diagnostics.test.ts`
- `src/data/sync-event-feed.hosted.test.ts`
- `src/data/sync-event-storage.test.ts`
- `src/data/sync-events.test.ts`
- `src/data/sync-recovery.test.ts`
- `src/data/tombstone-plan.test.ts`
- `src/data/versioned-tombstone-plan.test.ts`
- `src/domain/list-merge.test.ts`
- `src/domain/shopping-rename.test.ts`
- `src/domain/sync-notice-ui.test.ts`
- `src/sync-workspace-model.test.ts`

### otherUnit (49)
- `src/SiriSetup.test.tsx`
- `src/data/account-deletion-storage.test.ts`
- `src/data/account-email-error.test.ts`
- `src/data/account-feed.test.ts`
- `src/data/account-item-store.test.ts`
- `src/data/account-items.test.ts`
- `src/data/auth-controller.test.ts`
- `src/data/auth-flow-diagnostics.test.ts`
- `src/data/auth-scope.test.ts`
- `src/data/auth-view.test.ts`
- `src/data/cloud-archive.test.ts`
- `src/data/cloud-aware-item-store.test.ts`
- `src/data/cloud-client.test.ts`
- `src/data/cloud-config.test.ts`
- `src/data/cloud-list-watch.test.ts`
- `src/data/cloud-storage.test.ts`
- `src/data/confirmed-queue.test.ts`
- `src/data/e4-cloud-list-create.test.ts`
- `src/data/e4-cloud-list-operations.test.ts`
- `src/data/integration-list-operations.test.ts`
- `src/data/integration-migration.test.ts`
- `src/data/local-profiles.test.ts`
- `src/data/owned-cloud-lists.test.ts`
- `src/data/pending-operations.test.ts`
- `src/data/profile-item-store.test.ts`
- `src/data/reconcile.test.ts`
- `src/data/reconciliation-plan.test.ts`
- `src/data/remote-mutation.test.ts`
- `src/data/remote-snapshot.test.ts`
- `src/data/signout-guard.test.ts`
- `src/data/siri-add-mutation.test.ts`
- `src/data/siri-add-request.test.ts`
- `src/data/siri-auth-import.integration.test.ts`
- `src/data/siri-credential.test.ts`
- `src/data/siri-import.integration.test.ts`
- `src/data/siri-shortcut-request.test.ts`
- `src/data/storage.test.ts`
- `src/data/two-account-lifecycle.test.ts`
- `src/data/verified-account.test.ts`
- `src/data/verified-list-binding.test.ts`
- `src/data/versioned-mutation.test.ts`
- `src/domain/e3-e4-parsing.test.ts`
- `src/domain/ordering.test.ts`
- `src/domain/semantic-action-gate.test.ts`
- `src/domain/shopping.test.ts`
- `src/domain/viewport-anchor.test.ts`
- `src/e3-local-cloud.integration.test.ts`
- `src/hooks/item-read-gate.test.ts`
- `src/list-defaults.test.ts`

### candidateTests (45)
- `tests/e3-e4-cloud-conflict.spec.ts`
- `tests/e3-e4-cloud-oneoff.spec.ts`
- `tests/e4-completion-acceptance.spec.ts`
- `tests/list-intent-recovery.spec.ts`
- `tests/list-intent-sql.spec.ts`
- `tests/profile-transfer.spec.ts`
- `tests/recovery/test_e4_cloud_list_sort.py`
- `tests/recovery/test_e4_completion_concurrency.py`
- `tests/recovery/test_e4_completion_rpc.sql`
- `tests/recovery/test_e4_equivalent_purchase_recovery.sql`
- `tests/recovery/test_e4_fence_admission.py`
- `tests/recovery/test_e4_fence_capacity.py`
- `tests/recovery/test_e4_guarded_gc.py`
- `tests/recovery/test_e4_guest_import.sql`
- `tests/recovery/test_e4_item_cancellation.sql`
- `tests/recovery/test_e4_item_delete_cancellation.sql`
- `tests/recovery/test_e4_late_purchase_add.py`
- `tests/recovery/test_e4_late_purchase_admission.py`
- `tests/recovery/test_e4_late_receipt_capacity.py`
- `tests/recovery/test_e4_legacy_receipt_replay.py`
- `tests/recovery/test_e4_list_equivalence.py`
- `tests/recovery/test_e4_list_intent_fence.py`
- `tests/recovery/test_e4_list_intent_recheck.sql`
- `tests/recovery/test_e4_list_name_concurrency.py`
- `tests/recovery/test_e4_metadata_acl.sql`
- `tests/recovery/test_e4_metadata_concurrency.py`
- `tests/recovery/test_e4_metadata_rpc.sql`
- `tests/recovery/test_e4_ordered_item_and_name_conflict.sql`
- `tests/recovery/test_e4_personal_list_merge.sql`
- `tests/recovery/test_e4_saved_list_restore.py`
- `tests/recovery/test_e4_sync_apply_concurrency.py`
- `tests/recovery/test_e4_sync_apply_v2.sql`
- `tests/recovery/test_e4_sync_cutover_readiness.sql`
- `tests/recovery/test_e4_sync_events.sql`
- `tests/recovery/test_e4_sync_expected_plan.sql`
- `tests/recovery/test_e4_sync_intent_concurrency.py`
- `tests/recovery/test_e4_sync_intent_foundation.sql`
- `tests/recovery/test_e4_sync_item_effect.sql`
- `tests/recovery/test_e4_sync_receipt_contract.sql`
- `tests/recovery/test_e4_sync_scoped_intent.sql`
- `tests/recovery/test_profile_merge.sql`
- `tests/recovery/test_restored_baseline.sql`
- `tests/recovery/test_restored_e3.sql`
- `tests/recovery/test_restored_e3_pairing.sql`
- `tests/recovery/verify_account_security_restore.sql`

### otherTests (60)
- `tests/account-email.spec.ts`
- `tests/authenticated-cloud-live.spec.ts`
- `tests/e3-e4-cloud-permanent.spec.ts`
- `tests/e4.spec.ts`
- `tests/http/discover_owned_list.py`
- `tests/http/run_lab_auth_smoke.py`
- `tests/http/test_e2_hosted_acl.py`
- `tests/http/test_invitation_rpc.py`
- `tests/http/test_rpc_item_lifecycle.py`
- `tests/http/test_supabase_auth_ab.py`
- `tests/http/test_supabase_readonly.py`
- `tests/http/test_write_denials.py`
- `tests/profile-menu.spec.ts`
- `tests/real-ab-lifecycle.spec.ts`
- `tests/real-cloud-offline-restart.spec.ts`
- `tests/recovery/bootstrap_account_deletion_pg.sql`
- `tests/recovery/bootstrap_extensions_pg.sql`
- `tests/recovery/check_live_function_coverage.py`
- `tests/recovery/e3_pairing_acl_ci.sql`
- `tests/recovery/e3_pairing_functions_ci.sql`
- `tests/recovery/e3_pairing_schema_ci.sql`
- `tests/recovery/test_e4_account_change_feed.sql`
- `tests/recovery/test_e4_account_deletion.sql`
- `tests/recovery/test_e4_account_deletion_finite_ban.sql`
- `tests/recovery/test_e4_account_deletion_installation_proof.sql`
- `tests/recovery/test_e4_account_deletion_mail_acl.sql`
- `tests/recovery/test_e4_archive_purchased_rpc.sql`
- `tests/recovery/test_e4_archive_schema.sql`
- `tests/recovery/test_e4_cloud_list_symbol.py`
- `tests/recovery/test_e4_deferred_execution_commit.py`
- `tests/recovery/test_e4_hosted_ab_rls.sql`
- `tests/recovery/test_e4_item_attributes.sql`
- `tests/recovery/test_e4_list_create_rpc.sql`
- `tests/recovery/test_e4_list_delete_rpc.sql`
- `tests/recovery/test_e4_private_registration.sql`
- `tests/recovery/test_inventory.py`
- `tests/shopping.spec.ts`
- `tests/sql/baseline_security_inventory.sql`
- `tests/sql/bootstrap_pg.sql`
- `tests/sql/hosted_acl_provenance_readonly.sql`
- `tests/sql/hosted_trigger_function_review_readonly.sql`
- `tests/sql/invitation_race_setup.sql`
- `tests/sql/rehearse_017_prepost.sql`
- `tests/sql/test_acl_rls.sql`
- `tests/sql/test_e4_realtime.sql`
- `tests/sql/test_internal_function_acl.sql`
- `tests/sql/test_invitation_account_deletion.sql`
- `tests/sql/test_invitation_audit_fixes.sql`
- `tests/sql/test_invitation_expiry_revoke.sql`
- `tests/sql/test_invitation_expiry_revoke_v2.sql`
- `tests/sql/test_invitation_links.sql`
- `tests/sql/test_invitation_pending_limit.sql`
- `tests/sql/test_invitation_permissions.sql`
- `tests/sql/test_invitation_role_execution.sql`
- `tests/sql/test_invitation_transfer_revocation.sql`
- `tests/sql/test_invitation_upgrade_seed.sql`
- `tests/sql/test_invitation_upgrade_verify.sql`
- `tests/sql/test_invitation_wallclock_expiry.sql`
- `tests/sql/test_membership_lifecycle.sql`
- `tests/sql/test_static_guardrails.py`

## 8. Итог и ограничения
Статическая инвентаризация исходных файлов и основных связей завершена в указанном объёме. Она не доказывает минимальность будущей схемы, не устанавливает число реально удаляемых серверных объектов и не подтверждает реализуемость конкретного контракта. Остаётся предметно сверить **живой каталог** полигона (read-only, если требуется для плана), текущие data/queue migration boundaries и зависимые тестовые утверждения до реализации; UI и storage не менять до утверждения компактного плана. Не наращивать старые конфликтные механизмы. Не выполнять DDL/GC/публикацию, production не трогать. Предложение следующего шага: после инвентаризации подготовить конкретный компактный план с привязкой к названным модулям, сохранением защит и последовательностью перехода; не начинать изменения без согласования. Никаких новых матриц конфликтов.


<a name="inventory-closure-20261203"></a>

## 9. 03.12 · Завершение инвентаризации: фактический каталог, данные и испытания

**Граница:** продолжение поручения пользователя, не проект реализации. HEAD feature/e4-accepted-reintegration подтверждён: 14fee1c4eb0d735faf07ae98c837432dd30c8f0c. Проверен только shoppingapp-migration-lab, исключительно SELECT. Последняя установленная миграция 20261202114353 e4_061_list_intent_recheck; phase v2, evidence GC disabled, retention 90 дней. Production не подключалась. Снимки отдельных запросов, не единая транзакционная фотография. [Фактический каталог с сигнатурами и MD5 определений, ACL, триггерами, FK и SQL воспроизведения](SYNC_RESTRUCTURE_LAB_CATALOG.md), коммит d036c7228bb98544b40d9b8755c20b0fc111225f. В пяти прикладных схемах 49 таблиц, 174 функции/процедуры без extension functions (public 17/79, shoppingapp_sync 22/80, shoppingapp_internal 2/5, shoppingapp_deletion 6/9, shoppingapp_registration 2/1), 24 пользовательских триггера и 48 FK в трёх схемах public/sync/internal. Это инвентаризация, не список удаления и не независимый аудит безопасности.

### 9.1. Агрегаты данных на момент чтения

| Показатель | Значение |
|---|---:|
| Активные постоянные списки / разовые | 89 / 0 |
| Удалённые списки (всего) | 4661 |
| Исторические разовые списки, все удалены | 418 |
| Активные покупки / удалённые | 175 / 5888 |
| Активные покупки под удалённым списком | 0 |
| Дубли нормализованных активных имён списков / покупок | 0 / 0 |
| Активные memberships | 0 |
| Активные покупки без field_changed_at | 0 |
| Архивные завершения / позиции | 1194 / 1356 |
| Архивные позиции с source_item_id / без | 849 / 507 |
| Архивные source_item_id без соответствующей строки / с активной строкой | 0 / 0 |
| Группы повторяющихся ненулевых source_item_id | 0 |
| Старые item_operations / list_operations / list_create_operations | 9427 / 4049 / 4343 |
| Старые completion receipts / guest import receipts | 4913 / 509 |
| account_feed_events | 34142 |
| v2 intent done / cancelled / незавершённые | 266 / 5 / 0 |
| conflict / decision / origin / item_effect | 0 / 18 / 274 / 2621 |
| execution_context / intent_fence | 0 / 5 |
| late_purchase_receipt / list_creation_receipt | 10 / 20 |
| list_creation_receipt outcomes | 8 created, 4 equivalent, 4 adopted, 4 conflict |
| creation conflict без завершающей дочерней квитанции | 0 |
| list_restore_observation | 0 |

Отдельно проверены отсутствие дублирующихся активных имён, повторного активного состояния архивированного source_item_id и незавершённых решений создания. Это подтверждает отсутствие этих препятствий **в наблюдавшихся серверных данных полигона**, не состояние локальных IndexedDB устройств. Исторические результаты и отметки удаления реально присутствуют. 507 архивных позиций без source_item_id нельзя идентифицировать по имени как одну покупку. FK на shopping_lists у shopping_items, item_operations, e4_list_operations, e4_list_create_operations, list_changes и других таблиц используют CASCADE; физическое удаление исторических списков может уничтожить данные и квитанции. Архив привязан к owner_id и completion_id, не к активному списку через FK. Не удалять архив и исторические доказательства. Изменения старых клиентских отметок времени не реконструировать догадками: поле field_changed_at существовало с серверными метками. Переход должен явно определить исходную границу старых данных и обработку уже сохранённых старых команд.

Проверены актуальные сигнатуры apply_e4_item_change/apply_item_change, apply_e4_list_metadata, push_e4_account_changes, create_e4_list_equivalent_v2, apply_e4_list_intent_v2, legacy complete/merge, import и вспомогательные функции (каталог). У обычных update/delete и list metadata отсутствует аргумент клиентской UTC метки; field-clock trigger активен. Старый list-name guard и нормализация item name присутствуют, но на активные нормализованные имена нет уникальных индексов в shopping_lists/shopping_items. Уникальность нужно обеспечивать единым writer и атомарной защитой на сервере, не ручным решением; точный способ определить в плане. Старый trigger сортировки активен; сохраняющие архив и feed триггеры/связи отделять от удаляемых ветвей. В public все 17 таблиц имеют RLS; private sync 22 таблицы имеют RLS, 80 функций не имеют EXECUTE для authenticated/anon. Это снимок привилегий, не доказательство корректности всех политик. Состав и действующие определения фиксированы в каталоге, DDL не выполнялась.

### 9.2. Инвентаризация тестовых исходников

Получены исходники всех 84 src unit/integration/Hosted *.test.* и всех 105 tests spec/sql/py из перечня §7, без ошибок чтения, точный SHA тот же. Статически извлечены названия тестов, характерные контрольные утверждения/сообщения SQL/Python и ссылки на RPC; рассмотрены смешанные сценарии. Не проведён новый прогон, не утверждается ручная проверка каждого assertion или готовая поштучная редакция тестов. Исходный индекс §7 остаётся перечнем всех 189 проверенных файлов, не списком удаления. На этом этапе достаточно установить границы изменения требований; конкретные assertions меняются вместе с реализацией соответствующей функции.

| Группа | Примеры фактически просмотренного кода | Что делать в целевом контуре |
|---|---|---|
| Ручной merge, выбор имени и свойств, позднее восстановление | domain/list-merge.test.ts, local-list-merge.test.ts, item-name-conflict.test.ts, e4-list-equivalence.test.ts, test_e4_personal_list_merge.sql, test_e4_saved_list_restore.py | Сценарии ручного выбора/переноса и повторного восстановления не критерий новой версии; исторические тесты перехода/replay сохранить отдельно по необходимости. |
| Разовые списки, cloud order/sort | e3-e4-cloud-oneoff.spec.ts, e4-completion-acceptance.spec.ts, test_e4_cloud_list_sort.py, test_e4_item_attributes.sql, e4.spec.ts | Исключить assertions о разовом списке и облачной сортировке, сохранить локальную сортировку, постоянное завершение, архив, количество/единицу, WebKit UI и восстановление. |
| Обычные покупки/метаданные, очередь | item-conflict.test.ts, account-sync.test.ts, remote-mutation.test.ts, versioned-mutation.test.ts, pending-operations.test.ts, test_e4_metadata_rpc.sql, test_e4_list_name_concurrency.py | Адаптировать старые expected_revision/conflict assertions к клиентской метке/допустимости, сохранить идентичность, неизменность payload на повторе, защиту от дублей, сохранение независимого обмена и аккаунтные проверки. |
| Старые составные операции | list-intent-worker.test.ts, list-intent-origin.test.ts, list-intent-recovery.spec.ts, list-intent-sql.spec.ts, test_e4_sync_apply_v2.sql, test_e4_sync_receipt_contract.sql, test_e4_list_intent_recheck.sql, test_e4_sync_apply_concurrency.py | Старый план/выбор/review/resolve не целевой контракт. Не потерять тесты однократного архива, атомарности, старой квитанции при потере ответа, изоляции и terminal guard. Отмена отправленных команд оценена как переходная зависимость, её продуктовая судьба отдельно в плане, пока не отозвана. |
| Сохранность и миграция | storage.test.ts, cloud-storage.test.ts, integration-migration.test.ts, confirmed-queue.test.ts, test_e4_legacy_receipt_replay.py, test_e4_deferred_execution_commit.py | Сохранить проверки старых данных, перезапуска, подтверждений, отказа от чужой квитанции, rollback; не удалять исторические SQL миграции/проверки воспроизводимости. |
| Архив и перенос | cloud-archive.test.ts, guest-import.test.ts, profile-merge.test.ts, profile-transfer-pagination.test.ts, profile-transfer.spec.ts, test_e4_archive_schema.sql, test_e4_archive_purchased_rpc.sql | Сохранить историческую неизменность, выборку за пределами API лимитов, согласие/изолированность профиля, подтверждение перед удалением источника; заменить collisionMode. |
| Входящий обмен и интерфейс | account-feed.test.ts, sync-event-storage.test.ts, sync-events.test.ts, sync-recovery.test.ts, test_e4_account_change_feed.sql, test_e4_sync_events.sql, test_e4_realtime.sql, item-read-gate.test.ts, viewport-anchor.test.ts | Сохранить delta/cursor атомарно, reconnect/retry и неизменность контекста/прокрутки, устранить merge и ручные решения; не удалять смешанные файлы целиком. |
| Независимые защитные контуры | auth-controller.test.ts, two-account-lifecycle.test.ts, account-deletion-storage.test.ts, test_e4_account_deletion*.sql, test_e4_private_registration.sql, test_acl_rls.sql, test_internal_function_acl.sql, invitation и membership tests, account-email.spec.ts | Не сокращать гарантии регистрации, авторизации, удаления аккаунта, ACL/RLS, shared-list инфраструктуры; проверить изменённые границы writer. Siri/E8 не расширять, сохранить совместимость/защиту входов. |

Практический пример: e3-e4-cloud-oneoff.spec.ts включает не только oneoff, но lost deletion response, архив/удаление, стабильность прокрутки, editor/caret, индикацию и retry. list-intent-sql.spec.ts смешивает старые choices с подтверждённым архивом, независимыми покупками и повтором. Удалять целиком эти файлы по имени нельзя. e3-e4-cloud-conflict.spec.ts содержит проверку офлайн-количества и поздней отметки, независимую работу другого списка; перенести ожидаемый результат на новое правило, не потерять проверку жизнеспособности обмена. Не увеличивать число WebKit/Hosted сценариев механическим дублированием; выбирать по фактически изменённым границам.

### 9.3. Граница завершения и следующий шаг

Инвентаризация в согласованном объёме завершена: исходники, фактический каталог/агрегаты полигона, исходный индекс и содержимое тестовых файлов. Прежняя статическая классификация A=7/B=54/C=39 — кандидаты, не измеренный объём удаления. Открытый остаток теперь относится к **проектированию**: выбрать компактный timestamp writer и формат команды/квитанции, способ безопасного перехода старых меток, очередей/клиентов и сохранения архива, затем разделить конкретные тесты и подготовить план. Нельзя подтвердить состояние IndexedDB устройств по серверу; перед переходом необходим отдельный контроль или безопасный способ совместимости, без сброса. Живой production не проверялся и не требуется для плана полигона. Никаких новых конфликтных моделей. Не объявлять окончательную реализуемость или готовность к развёртыванию на основании инвентаризации; продуктовых противоречий с утверждёнными правилами в просмотренных данных не выявлено. Код, БД, GC, публикация не изменены; испытания не запускались.

<a name="sc7-inventory-20261204"></a>

## 04.12 · Сверка для SC-7

База кода `f28fc1e`. Исходные A7/B54/C39 относятся к 100 клиентским объектам. На одноразовой 064 отдельно сверены сигнатуры и эффективные роли `anon`, `authenticated`, `service_role`, доступ к прикладным namespace, RLS, триггеры и Edge-входы. Снимок управляемого 061 используется как историческое сравнение; управляемый каталог при SC-7 не опрашивался.

| Исходная группа | Изменение и основание |
|---|---|
| A · 7 кандидатов | Удалён `ListMergeDialog.tsx`, утративший вызывающий код после SC-1. `cloud-list-merge.ts` и `cloud-list-sort.ts` остались зависимостями исторических unit/SQL/WebKit-фикстур; производственных импортов нет. `domain/list-merge.ts` хранит типы и правила чтения сохранённых legacy-данных и исторических тестов; удалён неиспользуемый контракт интерфейса. `ItemNameConflictDialog.tsx` зависит от локального режима и прежнего интерфейса вне SC. `late-operation-review.ts` и `list-intent-workspace.ts` нужны историческому E4 и диагностике сохранённых результатов; у ветки SC нет вызывающих UI-ветвей. |
| B · 54 смешанных | У `App.tsx` убран неиспользуемый интерфейс передачи merge actions. У `AuthenticatedApp.tsx` удалены создание ручного merge, прежняя автоматическая отправка очереди merge, исполнитель merge в общем цикле составных операций. Чтение сохранённых очередей оставлено для защитного учёта зависимостей и отказа в SC. Остальные 52 файла этого исходного класса в SC-7 не переписаны: их обязанности уже разделены SC-1–6, используются хранением, очередью, локальным режимом или исторической регрессией. |
| C · 39 сохраняемых | Сохранены. Авторизация и удаление аккаунта, UI временного состояния обмена, архив, навигация, локальные данные, Realtime и диагностические инструменты остаются в цепочке SC. |

### Затронутые серверные зависимости

- **28 сигнатур с прежней активной записью или отменённым предпросмотром.** Точный реестр в `shoppingapp_sync.sc_retired_rpcs()` миграции 065. Группы: прежние batch и item/list writers; metadata/symbol/sort; origin/capture/fence/apply/cancel/recheck; эквивалентное создание, разрешение конфликтов и восстановление; перенос старых профилей; предпросмотр merge; лабораторная Siri-запись через Edge и смена владельца списка. Удалены исполняемые тела, оставлены терминальные заглушки без эффектов и сняты права прикладных ролей. Прежняя отметка `v2` сама по себе больше не допускает эти операции.
- **Две смешанные сигнатуры 054.** `complete_e4_list` и `merge_e4_personal_lists` читают только собственную точную историческую квитанцию. Сохранены исходный fingerprint, scope и account/deletion fence. Раньше первый контракт мог завершать/удалять списки, второй мог объединять их. Обе ветви записи удалены, таблицы истории и FK сохранены.
- **Совместимый обмен.** `push_e4_account_changes_v3` и `import_sc_archive_v3` имеют штатный доступ authenticated, при входе требуют версию 3 и сохраняют ledger, архив и feed. Data API DML закрыт для списков, покупок, истории, архива и членства. Неизвестный доступный RPC, прямой грант на затронутую таблицу или запись через прикладное view останавливают cutover. SC-7 не меняет RLS, identity/name/clock guards, feed/realtime и исторические триггеры квитанций. Потенциальный старый вызов от service-role (Siri) закрыт на самой SQL-сигнатуре, даже если Edge остаётся развернутой.
- **Защита аккаунта и независимые механизмы.** Сохранены чтение v1/v2 feed, inspection исторических результатов, read-only tombstones, RLS, частная регистрация, account deletion/mail worker, отзыв Siri credentials, заявки pairing и инфраструктура membership. Членство остаётся доступным через штатные ограниченные RPC, API смены владельца закрыт до отдельного решения по совместному доступу. Прежний код исторических миграций, тесты, receipt readers и приватные данные не удалялись. GC не изменён и не запускается в SC-7.
- **CI.** Целевая проверка 065 добавлена после SQL и браузерной приёмки 064 в существующий изолированный workflow. Старые этапы остаются для воспроизводимости. Новый режим выкатывается только после будущего согласованного перехода, поэтому SC-7 не запускает Hosted на 061.

[Порядок будущего переключения](SYNC_CORE_CUTOVER.md) · [Критерии SC-7](SYNC_RESTRUCTURE_PLAN.md#sc7-start-20261204)
