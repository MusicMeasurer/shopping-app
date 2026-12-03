# SYNC-CORE — фактический каталог полигона (read-only)
03.12.2026 по календарю проекта. shoppingapp-migration-lab. Снимки отдельных SELECT запросов, не единая транзакционная фотография. Последняя миграция 20261202114353 e4_061_list_intent_recheck; код-кандидат 14fee1c4eb0d735faf07ae98c837432dd30c8f0c. Не production. Не выполнялись DDL/DML, GC, изменение ACL или публикация.
Инвентарь пяти прикладных схем; extension functions исключены, системные/служебные схемы не включены. Хеши md5 служат идентификаторами определений, не доказательством безопасности или эквивалентности. Эффективные привилегии отдельных ролей — не итог ACL/RLS аудит: доступ к схеме и RLS могут ограничивать их дополнительно. Чтение только метаданных и агрегатов, без содержимого покупок, персональных записей, токенов, секретов.
## Сводка
| Схема | Таблицы/представления | Функции/процедуры |
|---|---:|---:|
| public | 17 | 79 |
| shoppingapp_deletion | 6 | 9 |
| shoppingapp_internal | 2 | 5 |
| shoppingapp_registration | 2 | 1 |
| shoppingapp_sync | 22 | 80 |
| Всего | 49 | 174 |
Пользовательские triggers в public/shoppingapp_sync/shoppingapp_internal: 24; FK в тех же схемах: 48.
## Таблицы
A — authenticated, N — anon. Write = любая из INSERT/UPDATE/DELETE.
| Схема | Имя | RLS | A read | A write | N read | N write |
|---|---|---|---|---|---|---|
| public | e4_archive_completions | true | true | false | false | false |
| public | e4_archive_items | true | true | false | false | false |
| public | e4_completion_receipts | true | false | false | false | false |
| public | e4_guest_imports | true | false | false | false | false |
| public | e4_list_create_operations | true | false | false | false | false |
| public | e4_list_operations | true | false | false | false | false |
| public | item_operations | true | false | false | false | false |
| public | list_changes | true | false | false | false | false |
| public | list_invitation_links | true | false | false | false | false |
| public | list_members | true | true | false | false | false |
| public | ownership_events | true | false | false | false | false |
| public | shopping_items | true | true | false | false | false |
| public | shopping_lists | true | true | true | false | false |
| public | siri_pairing_requests | true | false | false | false | false |
| public | siri_shortcut_credentials | true | false | false | false | false |
| public | siri_shortcut_operations | true | false | false | false | false |
| public | user_notifications | true | true | false | false | false |
| shoppingapp_deletion | challenges | false | false | false | false | false |
| shoppingapp_deletion | devices | false | false | false | false | false |
| shoppingapp_deletion | keyring | false | false | false | false | false |
| shoppingapp_deletion | mail | false | false | false | false | false |
| shoppingapp_deletion | reminders | false | false | false | false | false |
| shoppingapp_deletion | tombstones | false | false | false | false | false |
| shoppingapp_internal | account_feed_events | false | false | false | false | false |
| shoppingapp_internal | account_feed_positions | false | false | false | false | false |
| shoppingapp_registration | rate_windows | false | false | false | false | false |
| shoppingapp_registration | requests | false | false | false | false | false |
| shoppingapp_sync | conflict | true | false | false | false | false |
| shoppingapp_sync | decision | true | false | false | false | false |
| shoppingapp_sync | evidence_dependency | true | false | false | false | false |
| shoppingapp_sync | evidence_gc_control | true | false | false | false | false |
| shoppingapp_sync | execution_context | true | false | false | false | false |
| shoppingapp_sync | fence_admission | true | false | false | false | false |
| shoppingapp_sync | intent | true | false | false | false | false |
| shoppingapp_sync | intent_fence | true | false | false | false | false |
| shoppingapp_sync | intent_plan | true | false | false | false | false |
| shoppingapp_sync | intent_target | true | false | false | false | false |
| shoppingapp_sync | item_effect | true | false | false | false | false |
| shoppingapp_sync | item_effect_dependency | true | false | false | false | false |
| shoppingapp_sync | late_purchase_admission | true | false | false | false | false |
| shoppingapp_sync | late_purchase_receipt | true | false | false | false | false |
| shoppingapp_sync | list_creation_receipt | true | false | false | false | false |
| shoppingapp_sync | list_evidence_dependency | true | false | false | false | false |
| shoppingapp_sync | list_restore_observation | true | false | false | false | false |
| shoppingapp_sync | list_result | true | false | false | false | false |
| shoppingapp_sync | object_result | true | false | false | false | false |
| shoppingapp_sync | origin | true | false | false | false | false |
| shoppingapp_sync | protocol | true | false | false | false | false |
| shoppingapp_sync | retention | true | false | false | false | false |
## Функции
| Схема | Имя | Аргументы | Definer | A execute | N execute | MD5 |
|---|---|---|---|---|---|---|
| public | accept_list_invitation_link | p_token text | true | true | false | b5e4aca2b67b946e28d5b665e1487bd8 |
| public | account_deletion_installation_status | p_account uuid, p_device uuid, p_proof uuid | true | false | true | 95c6c72525119baa0b2c4f3133218363 |
| public | account_deletion_status | p_account uuid | true | false | false | 369c7accf6a2a920e8b2a2e160ad9f3d |
| public | acknowledge_account_deletion | p_account uuid, p_device uuid, p_proof uuid | true | false | false | 652430e0e70ca7066831812c02cc34b6 |
| public | acknowledge_account_deletion_installation | p_account uuid, p_device uuid, p_proof uuid | true | false | true | ab4723d75565d58273b4c227b555fabd |
| public | add_e4_late_purchase_v2 | p_operation uuid, p_list uuid, p_item uuid, p_name text, p_purchased boolean, p_quantity numeric, p_unit text, p_created_at timestamp with time zone | true | true | false | d57ca2d50224e69a6cb25430bf7b7dbf |
| public | add_e4_ordered_item | p_operation uuid, p_list uuid, p_item uuid, p_name text, p_purchased boolean, p_quantity numeric, p_unit text, p_created_at timestamp with time zone | true | true | false | 3b6501589211974f1758b97d8fc7eab5 |
| public | apply_e4_item_change | p_operation uuid, p_list uuid, p_action text, p_item uuid, p_name text, p_purchased boolean, p_expected_version bigint, p_quantity numeric, p_unit text | true | true | false | 0c9542f336c4c6a4bc197e3d1bbb8f4c |
| public | apply_e4_list_intent_v2 | p_marker uuid, p_operation uuid, p_payload jsonb | true | true | false | b3d31e583d014536191c93cc03b83b3c |
| public | apply_e4_list_metadata | p_operation uuid, p_list uuid, p_expected_revision bigint, p_name text, p_kind text, p_position bigint | true | true | false | fb0f8cb9731eede64b11313f3a5e6f4c |
| public | apply_e4_list_sort_v2 | p_operation uuid, p_list uuid, p_sort_mode text | true | true | false | 4ba1ee9ec851f611d431d05de8142eda |
| public | apply_e4_list_symbol_v2 | p_operation uuid, p_list uuid, p_expected_revision bigint, p_symbol text | true | true | false | a3280e11cb1ba6a92f74516c8cc8dad2 |
| public | apply_item_change | p_operation uuid, p_list uuid, p_action text, p_item uuid, p_name text, p_purchased boolean, p_expected_version bigint | true | true | false | fe872341a7037de71ecfd34b7e5b81a3 |
| public | can_access_list | p_list uuid | true | true | false | 837ed5d262db0c52c2d45751d5206a56 |
| public | cancel_account_deletion | p_challenge uuid | true | true | false | 4aef5cb5ad59e6e982aa8bc126511d44 |
| public | cancel_e4_item_delete | p_cancel uuid, p_original jsonb | true | true | false | c47039233511d56c8db54d4edda1e35c |
| public | cancel_e4_item_edit | p_cancel uuid, p_original jsonb, p_before jsonb | true | true | false | 9c6d2b712ca9a47b7c9d456f4ad37bd4 |
| public | cancel_e4_list_intent_v2 | p_marker uuid, p_operation uuid, p_payload jsonb | true | true | false | ed58136bd500843b18796f056f93c47b |
| public | capture_e4_list_origin_v2 | p_list uuid | true | true | false | bc14909c9a80c7b25d56a74976eef284 |
| public | capture_e4_merge_origins_v2 | p_source uuid, p_target uuid | true | true | false | aa4f92ffb3c590feb95584536ea29940 |
| public | claim_account_deletion_mail | p_lease uuid | true | false | false | 733e0295ec03e1832527ee55f7c4bba9 |
| public | claim_private_registration_mail |  | true | false | false | f5f92502232e6938bd0c93b5b0957e2d |
| public | complete_account_deletion_mail | p_job uuid, p_lease uuid | true | false | false | 4fec6aae62448009cdd20ddde5370417 |
| public | complete_e4_list | p_operation uuid, p_list uuid, p_expected_revision bigint, p_mode text | true | true | false | 64754cc4b69d24fa9354085ca9d32fea |
| public | confirm_account_deletion | p_challenge uuid, p_code text | true | true | false | 89f1697ba2879cdc76db2e387181d8e8 |
| public | consume_private_registration_code | p_email text, p_code text | true | false | false | d2cf4bccecd0dacb8a92e20dabc1492d |
| public | create_e4_list | p_operation uuid, p_name text, p_kind text | true | true | false | 3f4c6fc4bac2dfd8202f70eaeed84121 |
| public | create_e4_list_equivalent_v2 | p_operation uuid, p_name text, p_kind text, p_symbol text | true | true | false | 3bae58f244dd00105f7e5a5d38d4f332 |
| public | create_e4_list_symbol_v2 | p_operation uuid, p_name text, p_kind text, p_symbol text | true | true | false | 0684a15828a6ca8d0aaa735717c20b3b |
| public | create_list_invitation_link | p_list uuid | true | true | false | 9d7136e582a012a808eaf9e264c9ee31 |
| public | create_siri_pairing | p_list uuid | true | true | false | ffaf4b4463b194f63acb7a05a4e080f6 |
| public | e4_item_name_key | p_name text | false | false | false | 7fd01ffc5c55dec6106abfd61d5e3324 |
| public | enqueue_private_registration | p_email text, p_source inet | true | false | false | 1665a2d8c35fcaae4d35429fefad9636 |
| public | enroll_siri_shortcut | p_list uuid | true | true | false | 560ff1037d5701c76da2c144ad78ba21 |
| public | exchange_siri_pairing | p_code text | true | false | false | f3f469c95e8b5718bb575d47ea25d6bb |
| public | fence_e4_list_intent_v2 | p_marker uuid, p_operation uuid, p_payload jsonb | true | true | false | 42ce0b5adb769f54f0f61178f569b7c6 |
| public | guard_active_list_name |  | true | false | false | bc33095d69dcc0dcea894b16ecf740c2 |
| public | guard_item_identity |  | false | false | false | 5760d48e26f21d777148e2c42fe93ae2 |
| public | guard_new_list_metadata |  | false | false | false | 573d589de5a595c5bce7e382927290d0 |
| public | import_e4_guest_profile | p_operation uuid, p_account uuid, p_snapshot jsonb | true | true | false | cb9064412327e07e5692942053129e23 |
| public | import_e4_profile_merge | p_operation uuid, p_account uuid, p_snapshot jsonb | true | true | false | f1462c3868486cc430caf3000be065bf |
| public | inspect_e4_list_creation_conflict_v2 | p_operation uuid | true | true | false | 19ede7ad156d54420bac6002467cf9e8 |
| public | inspect_e4_list_intent_v2 | p_marker uuid, p_operation uuid, p_nonce uuid | true | true | false | dcce5abc4c2b2db9b00246360ea8bc04 |
| public | inspect_e4_list_receipt_v2 | p_marker uuid, p_operation uuid, p_nonce uuid | true | true | false | 8e69544ef4cedb059ce62157dd980453 |
| public | inspect_e4_removal_v2 | p_marker uuid, p_list uuid, p_item uuid | true | true | false | 917a6f7f90226b74aedf33ee4a4f341f |
| public | is_list_owner | p_list uuid | true | true | false | 359c16bb782a7f3798e4ff5e2ec0157f |
| public | list_pending_invitation_links | p_list uuid | true | true | false | b0550ee8ab5b1674912103c4091e53be |
| public | list_siri_shortcuts | p_list uuid | true | true | false | 88c6b23ee855e952af464774db0336d6 |
| public | merge_e4_personal_lists | p_operation uuid, p_source uuid, p_target uuid, p_source_revision bigint, p_target_revision bigint, p_items jsonb | true | true | false | 591dc26a07f9bf97b2056008b4b63cbe |
| public | prepare_account_deletion | p_user uuid | true | false | false | 1d49bbc83baeefa26c6b2a3e23caac2b |
| public | preview_e4_list_merge | p_source uuid, p_target uuid | true | true | false | 820a2eaa4be472f8c5570043bda0eca1 |
| public | process_account_deletions |  | true | false | false | df2bc54aa0dce73c56203d2e1186dbbe |
| public | pull_e4_account_changes | p_account uuid, p_after bigint, p_limit integer | true | true | false | b05ae3781cdbbdc514c017b376a5ca6c |
| public | pull_e4_account_changes_v2 | p_account uuid, p_after bigint, p_limit integer, p_through bigint | true | true | false | 38643db1fb1bdebf77be2a7ba77e636f |
| public | pull_item_changes | p_list uuid, p_after_revision bigint, p_page_size integer | true | true | false | c74173a1dde9c37ed29cf8bb1eade7d3 |
| public | push_e4_account_changes | p_account uuid, p_operations jsonb | true | true | false | a9b2351df36e0c190997f54b6e742675 |
| public | read_e4_completion_tombstones | p_operation uuid | true | true | false | 5a9dbe748089f0d010b89a27ebb0624a |
| public | recheck_e4_list_intent_v2 | p_marker uuid, p_operation uuid, p_nonce uuid, p_conflict uuid, p_revision bigint | true | true | false | 3dfbe9cc45090c102256993814e58b33 |
| public | register_account_deletion_device | p_device uuid, p_proof uuid | true | true | false | e5c99dcc48dbbc2630557393c454108c |
| public | register_account_deletion_installation | p_account uuid, p_device uuid, p_proof uuid | true | true | false | 252b284f8ac9e5aa7bea25ebf76bcf59 |
| public | registration_email_status | p_email text | true | false | false | 8bddbd1fe7a943beca80a2b0aec88c70 |
| public | reject_item_list_change |  | false | false | false | e5c9464f95af381424cc9099b2d969a4 |
| public | remove_list_member | p_list uuid, p_member uuid | true | true | false | efd3a1ba0b08b6e3bb15fa8b0defdb5e |
| public | request_account_deletion | p_remind boolean | true | true | false | f24062d176ed930862a6effa43f7e420 |
| public | reserve_account_deletion_reminder | p_job uuid, p_lease uuid | true | false | false | b2e6ea1fe2516a86ef440280bb6b4eb9 |
| public | resolve_e4_item_name_conflict | p_operation uuid, p_list uuid, p_keep uuid, p_keep_version bigint, p_change uuid, p_change_version bigint, p_name text | true | true | false | dd988c2a15e864015790e184bb1c0681 |
| public | resolve_e4_list_conflict_v2 | p_marker uuid, p_operation uuid, p_nonce uuid, p_conflict uuid, p_revision bigint, p_decision_nonce uuid, p_choice text, p_details jsonb | true | true | false | 728e6f65c6c33401795643adf60d5a59 |
| public | resolve_e4_list_creation_conflict_v2 | p_operation uuid, p_conflict uuid, p_expected jsonb, p_choice text, p_new_name text | true | true | false | 43bf57a1960d948ad982e5cf19395c17 |
| public | resolve_e4_list_restore_v2 | p_marker uuid, p_operation uuid, p_nonce uuid, p_conflict uuid, p_revision bigint, p_decision_nonce uuid, p_choice text, p_details jsonb | true | true | false | 026d8bedaf1a683ff849376559ee041e |
| public | retry_rejected_account_deletion_reminder | p_job uuid, p_lease uuid | true | false | false | 93b7e5dcc774b9d077a6fc8751817c57 |
| public | revoke_all_siri_shortcuts |  | true | true | false | 9e99367ce7a0d8aff8f9223a4f396ab5 |
| public | revoke_list_invitation_link | p_invitation uuid | true | true | false | 4b6ee4099994eaec3015b01f5b74308c |
| public | revoke_siri_shortcut | p_credential uuid | true | true | false | 196d66b4a3112a7ae6fc889790ac7d69 |
| public | rls_auto_enable |  | true | false | false | 846ec2fbff751d24b890656d63c3a9bf |
| public | set_item_field_clocks |  | false | false | false | c9f49e8d99a688bcb0ddae438a1e0ee9 |
| public | set_updated_at |  | false | false | false | b4a5d9270d970ae671f53b84bdc8591d |
| public | siri_add_item | p_token text, p_operation uuid, p_list uuid, p_name text | true | false | false | cf5c65c1da414cd82fa78b8aaa68c177 |
| public | snapshot_e4_account_changes | p_account uuid | true | true | false | 4971f59dfa96a3d0e44cade1041c01a9 |
| public | transfer_list_ownership | p_list uuid, p_new_owner uuid | true | true | false | d1a29530ff6e6e9e15a2d2c74a2c9088 |
| shoppingapp_deletion | account_is_active |  | true | true | false | 02e9739a8e4e80f1e909c5b966030764 |
| shoppingapp_deletion | api_guard |  | true | true | true | 16b4cc14c36ab7c6687ae903860a213d |
| shoppingapp_deletion | digest | value text | false | false | false | 6304fadfe3279efc5e3b0e1b34c2bc33 |
| shoppingapp_deletion | finish_one |  | false | false | false | 3f4aa455ec6c961f90a1910f907f5f13 |
| shoppingapp_deletion | lock_key | account uuid | false | false | false | d7310e0b8308bce72a32c143bc8d99d1 |
| shoppingapp_deletion | rearm_restored_accounts |  | false | false | false | 1be8c40800471535a2f3c2d1e03f1497 |
| shoppingapp_deletion | registration_guard |  | true | false | false | 7ac1892093ec2bd282da5f1ae51145e6 |
| shoppingapp_deletion | revoke_account | actor uuid | false | false | false | 5c917e9f9ac11e00709e38b9ba2a1a13 |
| shoppingapp_deletion | session_id | actor uuid | false | false | false | ac927aabc22d272d5d67cf837f6f648f |
| shoppingapp_internal | annotate_e4_removals | p_actor uuid, p_after bigint, p_list uuid, p_operation uuid, p_reason text, p_archive uuid, p_target uuid, p_target_name text, p_item uuid | false | false | false | ffe1e82fd3880a7ea4d8c910dae628e6 |
| shoppingapp_internal | append_account_feed_event | account uuid, kind text, list_key uuid, entity_key uuid, removed boolean, row_data jsonb | false | false | false | b0e2f8dba3740d0c87e95130ab2862a1 |
| shoppingapp_internal | broadcast_shopping_list_revision |  | true | false | false | acefa27cab2b6b11311f54532f216329 |
| shoppingapp_internal | expire_e4_feed_semantics |  | false | false | false | 1576328b4db65b2e718003cefe3a84f9 |
| shoppingapp_internal | record_account_feed_event |  | true | false | false | e3e2d17e857a7d968ca0872eec859f3a |
| shoppingapp_registration | allow_request | bucket_name text, maximum integer, duration interval | false | false | false | fd10bd5cbba322e53449c5c44edaf613 |
| shoppingapp_sync | acknowledge_v2_item | prior shoppingapp_sync.intent, c shoppingapp_sync.conflict | false | false | false | 839c7cdf8fd472504ab73f56a5d132cf |
| shoppingapp_sync | acknowledge_v2_list | prior shoppingapp_sync.intent, c shoppingapp_sync.conflict | false | false | false | a682a310423262f2e78ff45ad1733afb |
| shoppingapp_sync | admit_new_fence |  | true | false | false | 99b04fe4975354b92f56690b77587ac7 |
| shoppingapp_sync | admit_new_late_purchase |  | true | false | false | 5b134cd658e946f6832a44e2ee465839 |
| shoppingapp_sync | apply_completion_item | prior shoppingapp_sync.intent, p_entry jsonb | false | false | false | a8d79839c665291ae2c47eb4fb4a1b69 |
| shoppingapp_sync | apply_merge_v2 | prior shoppingapp_sync.intent, p_plan jsonb | false | false | false | 0869d180347a1397d4cebe91c2f87720 |
| shoppingapp_sync | assert_cutover_ready |  | false | false | false | e98379923cd0d2103af601f8f8eba8bb |
| shoppingapp_sync | assert_gc_collector |  | false | false | false | 7311fe18c8ae365111451e2e7cfbc2ef |
| shoppingapp_sync | assert_gc_operator |  | false | false | false | 6849df6952b76962acbfdc03bfd6ad53 |
| shoppingapp_sync | assert_v2_catalog | opened boolean | false | false | false | f40ba93e54c629e47359f86f63c9a7ef |
| shoppingapp_sync | begin_decision | p_marker uuid, p_operation uuid, p_nonce uuid, p_conflict uuid, p_revision bigint, p_decision_nonce uuid, p_choice text, p_details jsonb | false | false | false | d682712df1149577fb68cb373072a07c |
| shoppingapp_sync | cancel_locked | prior shoppingapp_sync.intent | false | false | false | 528210ce43e6a78c549ff9ccd919e8b5 |
| shoppingapp_sync | cancel_scoped_intent | p_marker uuid, p_operation uuid, p_payload jsonb | false | false | false | c644af118b84f05827d02e2814405875 |
| shoppingapp_sync | cancel_zero_effect | p_marker uuid, p_operation uuid, p_payload jsonb | false | false | false | 04844053a8745824101d3be9631e0510 |
| shoppingapp_sync | capture_execution | prior shoppingapp_sync.intent, p_decision uuid | false | false | false | 277bd7280d5b23dd17743dc31dab1af4 |
| shoppingapp_sync | capture_list | p_list uuid | false | false | false | a413356cac473d7711cbe65323229fc2 |
| shoppingapp_sync | clear_v2_conflict | prior shoppingapp_sync.intent, p_list uuid, p_kind text, p_subject uuid | false | false | false | dad1af72bef73273e69664dde0f4aa8c |
| shoppingapp_sync | collect |  | false | false | false | 97780f955083232b343cd4374bd2fcd2 |
| shoppingapp_sync | completion_item_choices | prior shoppingapp_sync.intent, p_list uuid, p_item uuid | false | false | false | 13f639a1d724b403053d812de5af9240 |
| shoppingapp_sync | conflict_observation | prior shoppingapp_sync.intent, p_list uuid, p_kind text, p_subject uuid | false | false | false | 8ae69246d6b35e106042ac464c5c743c |
| shoppingapp_sync | decision_key | p_owner uuid, p_operation uuid, p_conflict uuid, p_revision bigint, p_nonce uuid | false | false | false | f715ee203a5a713c39ac1a87fb1d5667 |
| shoppingapp_sync | enforce_boundary |  | false | false | false | ce485f4ff623a65d6ae3c0f9b672befb |
| shoppingapp_sync | ensure_execution_released |  | true | false | false | b3a680dbf08230b8cde4387640d9a643 |
| shoppingapp_sync | equivalent_recovered_purchase | prior shoppingapp_sync.intent, c shoppingapp_sync.conflict, p_name text | false | false | false | 47392715464a5158b2d0b019f86f91ba |
| shoppingapp_sync | execute_proven_merge_v2 | prior shoppingapp_sync.intent, p_plan jsonb, p_target_items jsonb | false | false | false | aee289a3c8a64052b2b09f6c7861e835 |
| shoppingapp_sync | expected_scope | p_projection jsonb | false | false | false | 7f5a90f5ccd8f015394a52b31d31e7f6 |
| shoppingapp_sync | fence_capacity_status |  | false | false | false | 084bb0c96497dd61b6aaf172525f74a1 |
| shoppingapp_sync | finish_completion_v2 | prior shoppingapp_sync.intent | false | false | false | d56e321d9c8741caaa2d3e7509295112 |
| shoppingapp_sync | finish_decision | p_marker uuid, p_operation uuid, p_nonce uuid, p_decision uuid | false | false | false | a59032de5bfdb3f39b44e6c104b48d10 |
| shoppingapp_sync | finish_list_intent | p_marker uuid, p_operation uuid, p_nonce uuid | false | false | false | 2eccdb597b89eafb58b5b8a787f1e27c |
| shoppingapp_sync | guard_decision_update |  | false | false | false | 01b6684430991f138526de377a4c00c8 |
| shoppingapp_sync | guard_list_creation_nonce |  | false | false | false | ea7379908a9eb6cf8bcb086a85f54c05 |
| shoppingapp_sync | initialize_list_symbol |  | false | false | false | 23a26a8e6985cf6df0de3acdf4642f47 |
| shoppingapp_sync | insert_independent_list | p_owner uuid, p_name text, p_kind text, p_symbol text | false | false | false | ba46b01e2f181456d662ffbf3e70f990 |
| shoppingapp_sync | inspect_intent | p_marker uuid, p_operation uuid, p_nonce uuid | false | false | false | 5be414ac3a4e84ff19775b3d3d848ea5 |
| shoppingapp_sync | late_purchase_capacity_status |  | false | false | false | 3f313e202dbabb9d6ad9c9e85962956e |
| shoppingapp_sync | legacy_replay_phase |  | false | false | false | 69ae8df2478dddb94f2e4aa8419eec25 |
| shoppingapp_sync | list_creation_candidate_snapshot | p_list shopping_lists | false | false | false | 24cd88a14b51699fb3932f2f10686418 |
| shoppingapp_sync | list_equivalence_name | p_name text | false | false | false | dea6c921aea943ffc330bbb074c0ec1d |
| shoppingapp_sync | lock_existing_intent | p_marker uuid, p_operation uuid, p_nonce uuid | false | false | false | caa838102ba9f1b638682851ec5e5515 |
| shoppingapp_sync | lock_intent | p_marker uuid, p_operation uuid, p_payload jsonb | false | false | false | 714e5cd15d5cf6fc3db1d612f71c886e |
| shoppingapp_sync | lock_list_creation_account | p_owner uuid | false | false | false | 4fc764f7ff1454ddaf817d75f40b2017 |
| shoppingapp_sync | lock_list_creation_candidate | p_owner uuid, p_name text | false | false | false | 2642f78b4a71eab8d8706fbd9c1c9aaf |
| shoppingapp_sync | lock_scoped_intent | p_marker uuid, p_operation uuid, p_payload jsonb | false | false | false | b4b36ed80e6e2a860ccf27335c17bba3 |
| shoppingapp_sync | normalize_list_sort_preference |  | false | false | false | 9414fe46459ba348bf0436450ec0f241 |
| shoppingapp_sync | notify_archive_priority | prior shoppingapp_sync.intent, p_list uuid, p_item uuid, p_archive uuid | false | false | false | 4986d5af6e0c28374ca6daf82d8ae010 |
| shoppingapp_sync | observe_scope | prior shoppingapp_sync.intent | false | false | false | bd4455f9984f261c33428618d44def7b |
| shoppingapp_sync | operation_key | p_owner uuid, p_marker uuid, p_nonce uuid | false | false | false | 30e15c6ba44a65d8582c3e3c13610579 |
| shoppingapp_sync | origin_envelope | source shoppingapp_sync.origin | false | false | false | 791a75560d5ef3140e80791d1a797b8a |
| shoppingapp_sync | pin_item_chain | p_marker uuid, p_operation uuid, p_payload jsonb, p_item uuid | false | false | false | e87306c76231f30e4acb06b600d065f3 |
| shoppingapp_sync | pin_scoped_item_chain | p_marker uuid, p_operation uuid, p_payload jsonb, p_list uuid, p_item uuid | false | false | false | 244461975d8388a5dcc84dba2ecd91c5 |
| shoppingapp_sync | plan_completion | p_mode text, p_source jsonb | false | false | false | f26a190321437725ec954c2b271a43cb |
| shoppingapp_sync | plan_merge | p_source jsonb, p_target jsonb, p_choices jsonb | false | false | false | 3926641ac3f99f8d2d6ea0c4a76b8e69 |
| shoppingapp_sync | prepare_list_intent | p_marker uuid, p_operation uuid, p_payload jsonb | false | false | false | ba8ec06e543209bba2548bd1db90edd5 |
| shoppingapp_sync | prepare_scoped_intent | p_marker uuid, p_operation uuid, p_payload jsonb | false | false | false | 2df6be1af59ac4399035d165ad7e97a1 |
| shoppingapp_sync | prevent_protocol_downgrade |  | false | false | false | 24a81bea0d1c668f76fb69151d77f923 |
| shoppingapp_sync | project_proven_scope | prior shoppingapp_sync.intent, source shoppingapp_sync.origin | false | false | false | 474469014a07dcfcebdd785cd6de858d |
| shoppingapp_sync | prove_item_chain | prior shoppingapp_sync.intent, source shoppingapp_sync.origin, p_item uuid, steps jsonb | false | false | false | 779df0097262c5059d97a97e6f1be742 |
| shoppingapp_sync | publish_conflict | p_marker uuid, p_operation uuid, p_nonce uuid, p_list uuid, p_kind text, p_subject uuid, p_choices jsonb | false | false | false | beb28fa77ee7d7ca766680a5885d5eaa |
| shoppingapp_sync | read_locked_item | prior shoppingapp_sync.intent, p_list uuid, p_item uuid | false | false | false | 8bcfc920f30f16d3ce331547f9667616 |
| shoppingapp_sync | record_item_effect | p_operation uuid, p_list uuid, p_item uuid, p_action text, p_before bigint, p_after bigint, p_revision bigint | false | false | false | af3765dbd86608f4f3aa1ef916096fb2 |
| shoppingapp_sync | record_list_creation | p_owner uuid, p_operation uuid, p_parent uuid, p_digest bytea, p_actual shopping_lists, p_outcome text, p_incoming jsonb | false | false | false | 15d1589cd1edd1715cbc19ee7dd28070 |
| shoppingapp_sync | record_list_result | p_marker uuid, p_operation uuid, p_nonce uuid, p_list uuid, p_outcome text, p_target uuid | false | false | false | 852c49992bb1eada2e304409f50a92e6 |
| shoppingapp_sync | record_object_result | p_marker uuid, p_operation uuid, p_nonce uuid, p_list uuid, p_item uuid, p_outcome text, p_archive uuid, p_ordinal bigint, p_destination uuid | false | false | false | 8b06a1f4db349c022fcaf692677c8331 |
| shoppingapp_sync | reject_list_creation_decision | p_owner uuid, p_operation uuid, p_parent uuid, p_digest bytea, p_actual shopping_lists, p_reason text, p_incoming jsonb | false | false | false | 2307f6936707e6f63f3e05d39827309d |
| shoppingapp_sync | reject_receipt_update |  | false | false | false | 5f21827a91b31b175a854deed02a4ee7 |
| shoppingapp_sync | release_execution | prior shoppingapp_sync.intent | false | false | false | cc088464ea90ced66ee35dc224a1807e |
| shoppingapp_sync | release_fence_capacity |  | true | false | false | 929b96cfe0d9118038e58923719a7966 |
| shoppingapp_sync | release_late_purchase_capacity |  | true | false | false | 58c5f1f6bf03212503e8573c69658a8f |
| shoppingapp_sync | remove_v2_item | prior shoppingapp_sync.intent, p_list uuid, p_item uuid, p_outcome text, p_destination uuid | false | false | false | 0abc5672b1fd3099f19348e2c3ee6eb5 |
| shoppingapp_sync | remove_v2_list | prior shoppingapp_sync.intent, p_list uuid, p_target uuid | false | false | false | 96875a0eeefb51060ff4ac7a06b005f9 |
| shoppingapp_sync | require_execution | prior shoppingapp_sync.intent | false | false | false | 2068b85f5e5a11caf0d3f920dfa2f885 |
| shoppingapp_sync | require_fresh_origin | p_marker uuid, p_list uuid | false | false | false | 6aadf1bb7160b44c7e970fc4c42bb9a8 |
| shoppingapp_sync | require_protocol | p_expected text | false | false | false | 48b8f2806ba68aa190dcc04791093aa1 |
| shoppingapp_sync | require_unfenced_intent | p_owner uuid, p_operation uuid | false | false | false | 393d2caf482469f9f9d6a17066ed38cc |
| shoppingapp_sync | reuse_list_result | p_marker uuid, p_operation uuid, p_nonce uuid, p_list uuid, p_evidence uuid, p_outcome text, p_target uuid | false | false | false | 1436b63b91d2915e7420e76bd1d20800 |
| shoppingapp_sync | reuse_object_result | p_marker uuid, p_operation uuid, p_nonce uuid, p_list uuid, p_item uuid, p_evidence uuid, p_priority boolean | false | false | false | c10bdd892dd3c6c2069affc2a136e6de |
| shoppingapp_sync | reuse_ordinary_delete | prior shoppingapp_sync.intent, p_list uuid, p_item uuid | false | false | false | 88660b2cc5d57e636a200ddc967c5c51 |
| shoppingapp_sync | reviewed_v2_endpoints |  | false | false | false | c1e48541b8b4c2b9eca74f980909b287 |
| shoppingapp_sync | run_evidence_gc |  | false | false | false | e9b8bd655fc40ea756ac83df9e3f9882 |
## Триггеры
- public.e4_list_create_operations.guard_list_creation_nonce_before_insert [O]: `CREATE TRIGGER guard_list_creation_nonce_before_insert BEFORE INSERT ON public.e4_list_create_operations FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.guard_list_creation_nonce()`
- public.shopping_items.guard_item_identity_before_update [O]: `CREATE TRIGGER guard_item_identity_before_update BEFORE UPDATE ON public.shopping_items FOR EACH ROW EXECUTE FUNCTION guard_item_identity()`
- public.shopping_items.items_updated [O]: `CREATE TRIGGER items_updated BEFORE UPDATE ON public.shopping_items FOR EACH ROW EXECUTE FUNCTION set_updated_at()`
- public.shopping_items.protect_item_list [O]: `CREATE TRIGGER protect_item_list BEFORE UPDATE ON public.shopping_items FOR EACH ROW EXECUTE FUNCTION reject_item_list_change()`
- public.shopping_items.set_item_field_clocks_before_write [O]: `CREATE TRIGGER set_item_field_clocks_before_write BEFORE INSERT OR UPDATE ON public.shopping_items FOR EACH ROW EXECUTE FUNCTION set_item_field_clocks()`
- public.shopping_items.shopping_item_account_feed [O]: `CREATE TRIGGER shopping_item_account_feed AFTER INSERT OR DELETE OR UPDATE ON public.shopping_items FOR EACH ROW EXECUTE FUNCTION shoppingapp_internal.record_account_feed_event()`
- public.shopping_lists.guard_active_list_name_before_write [O]: `CREATE TRIGGER guard_active_list_name_before_write BEFORE INSERT OR UPDATE OF owner_id, name, deleted_at ON public.shopping_lists FOR EACH ROW EXECUTE FUNCTION guard_active_list_name()`
- public.shopping_lists.guard_new_list_metadata_before_insert [O]: `CREATE TRIGGER guard_new_list_metadata_before_insert BEFORE INSERT ON public.shopping_lists FOR EACH ROW EXECUTE FUNCTION guard_new_list_metadata()`
- public.shopping_lists.initialize_list_symbol_before_insert [O]: `CREATE TRIGGER initialize_list_symbol_before_insert BEFORE INSERT ON public.shopping_lists FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.initialize_list_symbol()`
- public.shopping_lists.lists_updated [O]: `CREATE TRIGGER lists_updated BEFORE UPDATE ON public.shopping_lists FOR EACH ROW EXECUTE FUNCTION set_updated_at()`
- public.shopping_lists.shopping_list_account_feed [O]: `CREATE TRIGGER shopping_list_account_feed AFTER INSERT OR DELETE OR UPDATE ON public.shopping_lists FOR EACH ROW EXECUTE FUNCTION shoppingapp_internal.record_account_feed_event()`
- public.shopping_lists.shopping_list_revision_broadcast [O]: `CREATE TRIGGER shopping_list_revision_broadcast AFTER INSERT OR DELETE OR UPDATE OF revision, deleted_at ON public.shopping_lists FOR EACH ROW EXECUTE FUNCTION shoppingapp_internal.broadcast_shopping_list_revision()`
- public.shopping_lists.zz_normalize_list_sort_preference [O]: `CREATE TRIGGER zz_normalize_list_sort_preference BEFORE INSERT OR UPDATE ON public.shopping_lists FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.normalize_list_sort_preference()`
- shoppingapp_sync.decision.sync_decision_immutable [O]: `CREATE TRIGGER sync_decision_immutable BEFORE UPDATE ON shoppingapp_sync.decision FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.guard_decision_update()`
- shoppingapp_sync.execution_context.sync_execution_release [O]: `CREATE CONSTRAINT TRIGGER sync_execution_release AFTER INSERT OR UPDATE ON shoppingapp_sync.execution_context DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.ensure_execution_released()`
- shoppingapp_sync.intent_fence.sync_fence_admission [O]: `CREATE TRIGGER sync_fence_admission AFTER INSERT ON shoppingapp_sync.intent_fence FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.admit_new_fence()`
- shoppingapp_sync.intent_fence.sync_fence_capacity_release [O]: `CREATE TRIGGER sync_fence_capacity_release AFTER DELETE ON shoppingapp_sync.intent_fence REFERENCING OLD TABLE AS removed_fences FOR EACH STATEMENT EXECUTE FUNCTION shoppingapp_sync.release_fence_capacity()`
- shoppingapp_sync.intent_plan.sync_intent_plan_immutable [O]: `CREATE TRIGGER sync_intent_plan_immutable BEFORE UPDATE ON shoppingapp_sync.intent_plan FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.reject_receipt_update()`
- shoppingapp_sync.late_purchase_receipt.sync_late_purchase_admission [O]: `CREATE TRIGGER sync_late_purchase_admission AFTER INSERT ON shoppingapp_sync.late_purchase_receipt FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.admit_new_late_purchase()`
- shoppingapp_sync.late_purchase_receipt.sync_late_purchase_capacity_release [O]: `CREATE TRIGGER sync_late_purchase_capacity_release AFTER DELETE ON shoppingapp_sync.late_purchase_receipt REFERENCING OLD TABLE AS removed_receipts FOR EACH STATEMENT EXECUTE FUNCTION shoppingapp_sync.release_late_purchase_capacity()`
- shoppingapp_sync.list_result.sync_list_result_immutable [O]: `CREATE TRIGGER sync_list_result_immutable BEFORE UPDATE ON shoppingapp_sync.list_result FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.reject_receipt_update()`
- shoppingapp_sync.object_result.sync_object_result_immutable [O]: `CREATE TRIGGER sync_object_result_immutable BEFORE UPDATE ON shoppingapp_sync.object_result FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.reject_receipt_update()`
- shoppingapp_sync.protocol.sync_protocol_monotonic [O]: `CREATE TRIGGER sync_protocol_monotonic BEFORE UPDATE ON shoppingapp_sync.protocol FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.prevent_protocol_downgrade()`
- shoppingapp_sync.retention.sync_retention_monotonic [O]: `CREATE TRIGGER sync_retention_monotonic BEFORE UPDATE ON shoppingapp_sync.retention FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.enforce_boundary()`
## Внешние ключи
- public.e4_archive_completions.e4_archive_completions_owner_id_fkey: `FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- public.e4_archive_items.e4_archive_items_completion_id_fkey: `FOREIGN KEY (completion_id) REFERENCES e4_archive_completions(id) ON DELETE CASCADE`
- public.e4_completion_receipts.e4_completion_receipts_owner_id_fkey: `FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- public.e4_guest_imports.e4_guest_imports_owner_id_fkey: `FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- public.e4_list_create_operations.e4_list_create_operations_actor_id_fkey: `FOREIGN KEY (actor_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- public.e4_list_create_operations.e4_list_create_operations_list_id_fkey: `FOREIGN KEY (list_id) REFERENCES shopping_lists(id) ON DELETE CASCADE`
- public.e4_list_operations.e4_list_operations_actor_id_fkey: `FOREIGN KEY (actor_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- public.e4_list_operations.e4_list_operations_list_id_fkey: `FOREIGN KEY (list_id) REFERENCES shopping_lists(id) ON DELETE CASCADE`
- public.item_operations.item_operations_actor_id_fkey: `FOREIGN KEY (actor_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- public.item_operations.item_operations_list_id_fkey: `FOREIGN KEY (list_id) REFERENCES shopping_lists(id) ON DELETE CASCADE`
- public.list_changes.list_changes_list_id_fkey: `FOREIGN KEY (list_id) REFERENCES shopping_lists(id) ON DELETE CASCADE`
- public.list_invitation_links.list_invitation_links_accepted_by_fkey: `FOREIGN KEY (accepted_by) REFERENCES auth.users(id) ON DELETE CASCADE`
- public.list_invitation_links.list_invitation_links_created_by_fkey: `FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE CASCADE`
- public.list_invitation_links.list_invitation_links_list_id_fkey: `FOREIGN KEY (list_id) REFERENCES shopping_lists(id) ON DELETE CASCADE`
- public.list_members.list_members_list_id_fkey: `FOREIGN KEY (list_id) REFERENCES shopping_lists(id) ON DELETE CASCADE`
- public.list_members.list_members_user_id_fkey: `FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- public.shopping_items.shopping_items_list_id_fkey: `FOREIGN KEY (list_id) REFERENCES shopping_lists(id) ON DELETE CASCADE`
- public.shopping_lists.shopping_lists_owner_id_fkey: `FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE RESTRICT`
- public.siri_pairing_requests.siri_pairing_requests_list_id_fkey: `FOREIGN KEY (list_id) REFERENCES shopping_lists(id) ON DELETE CASCADE`
- public.siri_pairing_requests.siri_pairing_requests_owner_id_fkey: `FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- public.siri_shortcut_credentials.siri_shortcut_credentials_list_id_fkey: `FOREIGN KEY (list_id) REFERENCES shopping_lists(id) ON DELETE CASCADE`
- public.siri_shortcut_credentials.siri_shortcut_credentials_owner_id_fkey: `FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- public.siri_shortcut_operations.siri_shortcut_operations_credential_id_fkey: `FOREIGN KEY (credential_id) REFERENCES siri_shortcut_credentials(id) ON DELETE CASCADE`
- public.user_notifications.user_notifications_recipient_id_fkey: `FOREIGN KEY (recipient_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- shoppingapp_internal.account_feed_events.account_feed_events_account_id_fkey: `FOREIGN KEY (account_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- shoppingapp_internal.account_feed_positions.account_feed_positions_account_id_fkey: `FOREIGN KEY (account_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- shoppingapp_sync.conflict.conflict_owner_id_operation_id_fkey: `FOREIGN KEY (owner_id, operation_id) REFERENCES shoppingapp_sync.intent(owner_id, operation_id) ON DELETE CASCADE`
- shoppingapp_sync.decision.decision_owner_id_operation_id_fkey: `FOREIGN KEY (owner_id, operation_id) REFERENCES shoppingapp_sync.intent(owner_id, operation_id) ON DELETE CASCADE`
- shoppingapp_sync.evidence_dependency.evidence_dependency_owner_id_evidence_operation_id_item_id_fkey: `FOREIGN KEY (owner_id, evidence_operation_id, item_id) REFERENCES shoppingapp_sync.object_result(owner_id, operation_id, item_id) DEFERRABLE INITIALLY DEFERRED`
- shoppingapp_sync.evidence_dependency.evidence_dependency_owner_id_operation_id_fkey: `FOREIGN KEY (owner_id, operation_id) REFERENCES shoppingapp_sync.intent(owner_id, operation_id) ON DELETE CASCADE`
- shoppingapp_sync.execution_context.execution_context_owner_id_operation_id_fkey: `FOREIGN KEY (owner_id, operation_id) REFERENCES shoppingapp_sync.intent(owner_id, operation_id) ON DELETE CASCADE`
- shoppingapp_sync.intent.intent_owner_id_marker_fkey: `FOREIGN KEY (owner_id, marker) REFERENCES shoppingapp_sync.origin(owner_id, marker) ON DELETE CASCADE`
- shoppingapp_sync.intent_fence.intent_fence_owner_id_fkey: `FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- shoppingapp_sync.intent_plan.intent_plan_owner_id_operation_id_fkey: `FOREIGN KEY (owner_id, operation_id) REFERENCES shoppingapp_sync.intent(owner_id, operation_id) ON DELETE CASCADE`
- shoppingapp_sync.intent_target.intent_target_owner_id_marker_fkey: `FOREIGN KEY (owner_id, marker) REFERENCES shoppingapp_sync.origin(owner_id, marker) DEFERRABLE INITIALLY DEFERRED`
- shoppingapp_sync.intent_target.intent_target_owner_id_operation_id_fkey: `FOREIGN KEY (owner_id, operation_id) REFERENCES shoppingapp_sync.intent(owner_id, operation_id) ON DELETE CASCADE`
- shoppingapp_sync.item_effect.item_effect_owner_id_fkey: `FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- shoppingapp_sync.item_effect_dependency.item_effect_dependency_owner_id_effect_operation_id_fkey: `FOREIGN KEY (owner_id, effect_operation_id) REFERENCES shoppingapp_sync.item_effect(owner_id, effect_operation_id) DEFERRABLE INITIALLY DEFERRED`
- shoppingapp_sync.item_effect_dependency.item_effect_dependency_owner_id_operation_id_fkey: `FOREIGN KEY (owner_id, operation_id) REFERENCES shoppingapp_sync.intent(owner_id, operation_id) ON DELETE CASCADE`
- shoppingapp_sync.late_purchase_receipt.late_purchase_receipt_owner_id_fkey: `FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- shoppingapp_sync.list_creation_receipt.list_creation_receipt_owner_id_fkey: `FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE`
- shoppingapp_sync.list_creation_receipt.list_creation_receipt_owner_id_parent_operation_fkey: `FOREIGN KEY (owner_id, parent_operation) REFERENCES shoppingapp_sync.list_creation_receipt(owner_id, operation_id) ON DELETE CASCADE`
- shoppingapp_sync.list_evidence_dependency.list_evidence_dependency_owner_id_evidence_operation_id_li_fkey: `FOREIGN KEY (owner_id, evidence_operation_id, list_id) REFERENCES shoppingapp_sync.list_result(owner_id, operation_id, list_id) DEFERRABLE INITIALLY DEFERRED`
- shoppingapp_sync.list_evidence_dependency.list_evidence_dependency_owner_id_operation_id_fkey: `FOREIGN KEY (owner_id, operation_id) REFERENCES shoppingapp_sync.intent(owner_id, operation_id) ON DELETE CASCADE`
- shoppingapp_sync.list_restore_observation.list_restore_observation_owner_id_operation_id_conflict_id_fkey: `FOREIGN KEY (owner_id, operation_id, conflict_id) REFERENCES shoppingapp_sync.conflict(owner_id, operation_id, conflict_id) ON DELETE CASCADE`
- shoppingapp_sync.list_result.list_result_owner_id_operation_id_fkey: `FOREIGN KEY (owner_id, operation_id) REFERENCES shoppingapp_sync.intent(owner_id, operation_id) ON DELETE CASCADE`
- shoppingapp_sync.object_result.object_result_owner_id_operation_id_fkey: `FOREIGN KEY (owner_id, operation_id) REFERENCES shoppingapp_sync.intent(owner_id, operation_id) ON DELETE CASCADE`
- shoppingapp_sync.origin.origin_owner_id_fkey: `FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE`
## Воспроизведение
```sql
select n.nspname schema,c.relname name,c.relrowsecurity rls,has_table_privilege('authenticated',c.oid,'select') auth_read,has_table_privilege('authenticated',c.oid,'insert,update,delete') auth_any_write,has_table_privilege('anon',c.oid,'select') anon_read,has_table_privilege('anon',c.oid,'insert,update,delete') anon_any_write from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','shoppingapp_sync','shoppingapp_internal','shoppingapp_deletion','shoppingapp_registration') and c.relkind in ('r','p','v','m') order by 1,2;
```
```sql
select n.nspname schema,p.proname name,pg_get_function_identity_arguments(p.oid) args,p.prosecdef definer,has_function_privilege('authenticated',p.oid,'execute') auth,has_function_privilege('anon',p.oid,'execute') anon,md5(pg_get_functiondef(p.oid)) definition_md5 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','shoppingapp_sync','shoppingapp_internal','shoppingapp_deletion','shoppingapp_registration') and p.prokind in ('f','p') and not exists(select 1 from pg_depend d where d.classid='pg_proc'::regclass and d.objid=p.oid and d.deptype='e') order by 1,2,3;
```
```sql
select n.nspname schema,c.relname table_name,t.tgname name,t.tgenabled enabled,pg_get_triggerdef(t.oid) definition from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where not t.tgisinternal and n.nspname in ('public','shoppingapp_sync','shoppingapp_internal') order by 1,2,3;
```
```sql
select n.nspname schema,c.relname table_name,co.conname name,pg_get_constraintdef(co.oid) definition from pg_constraint co join pg_class c on c.oid=co.conrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','shoppingapp_sync','shoppingapp_internal') and co.contype='f' order by 1,2,3;
```
