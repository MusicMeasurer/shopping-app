-- SC-7 forward transition. First quiesce application/API, worker and operator
-- writes and drain existing transactions as specified in the cutover plan.
-- Do not apply to a managed database without a separate approved cutover.
begin;
set local search_path = '';
set local lock_timeout = '5s';

-- Drain writers already admitted by the v2 protocol before taking domain
-- locks. NOWAIT refuses a live uncoordinated writer instead of queueing DDL.
select phase from shoppingapp_sync.protocol where singleton for update nowait;
lock table public.shopping_lists, public.shopping_items, public.list_members,
  public.e4_archive_completions, public.e4_archive_items, public.e4_completion_receipts,
  public.e4_list_operations, public.item_operations, public.e4_list_create_operations,
  public.e4_guest_imports, public.list_changes, shoppingapp_sync.intent, shoppingapp_sync.origin,
  shoppingapp_sync.execution_context, shoppingapp_sync.list_creation_receipt,
  shoppingapp_sync.sc_receipt in share row exclusive mode nowait;

create function shoppingapp_sync.sc_retired_rpcs() returns text[]
language sql immutable set search_path='' as $$
  select array[
    'public.add_e4_late_purchase_v2(uuid,uuid,uuid,text,boolean,numeric,text,timestamptz)',
    'public.add_e4_ordered_item(uuid,uuid,uuid,text,boolean,numeric,text,timestamptz)',
    'public.apply_e4_item_change(uuid,uuid,text,uuid,text,boolean,bigint,numeric,text)',
    'public.apply_e4_list_intent_v2(uuid,uuid,jsonb)',
    'public.apply_e4_list_metadata(uuid,uuid,bigint,text,text,bigint)',
    'public.apply_e4_list_sort_v2(uuid,uuid,text)',
    'public.apply_e4_list_symbol_v2(uuid,uuid,bigint,text)',
    'public.apply_item_change(uuid,uuid,text,uuid,text,boolean,bigint)',
    'public.cancel_e4_item_delete(uuid,jsonb)',
    'public.cancel_e4_item_edit(uuid,jsonb,jsonb)',
    'public.cancel_e4_list_intent_v2(uuid,uuid,jsonb)',
    'public.capture_e4_list_origin_v2(uuid)',
    'public.capture_e4_merge_origins_v2(uuid,uuid)',
    'public.create_e4_list(uuid,text,text)',
    'public.create_e4_list_equivalent_v2(uuid,text,text,text)',
    'public.create_e4_list_symbol_v2(uuid,text,text,text)',
    'public.fence_e4_list_intent_v2(uuid,uuid,jsonb)',
    'public.import_e4_guest_profile(uuid,uuid,jsonb)',
    'public.import_e4_profile_merge(uuid,uuid,jsonb)',
    'public.preview_e4_list_merge(uuid,uuid)',
    'public.push_e4_account_changes(uuid,jsonb)',
    'public.recheck_e4_list_intent_v2(uuid,uuid,uuid,uuid,bigint)',
    'public.resolve_e4_item_name_conflict(uuid,uuid,uuid,bigint,uuid,bigint,text)',
    'public.resolve_e4_list_conflict_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)',
    'public.resolve_e4_list_creation_conflict_v2(uuid,uuid,jsonb,text,text)',
    'public.resolve_e4_list_restore_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)',
    'public.siri_add_item(text,uuid,uuid,text)',
    'public.transfer_list_ownership(uuid,uuid)'
  ];
$$;

-- An unknown externally callable application routine or a residual direct
-- grant is a catalog mismatch, not a reason to guess its intended ACL.
create function shoppingapp_sync.assert_sc_write_surface() returns void
language plpgsql set search_path='' as $$
declare
  unexpected text;
  endpoint regprocedure;
  allowed text[] := array[
    -- Versioned writers and read-only feed, history and receipt readers.
    'public.push_e4_account_changes_v3(uuid,integer,jsonb)',
    'public.import_sc_archive_v3(uuid,integer,uuid,jsonb)',
    'public.snapshot_e4_account_changes(uuid)',
    'public.pull_e4_account_changes_v2(uuid,bigint,integer,bigint)',
    'public.pull_e4_account_changes(uuid,bigint,integer)',
    'public.pull_item_changes(uuid,bigint,integer)',
    'public.complete_e4_list(uuid,uuid,bigint,text)',
    'public.merge_e4_personal_lists(uuid,uuid,uuid,bigint,bigint,jsonb)',
    'public.inspect_e4_list_creation_conflict_v2(uuid)',
    'public.inspect_e4_list_intent_v2(uuid,uuid,uuid)',
    'public.inspect_e4_list_receipt_v2(uuid,uuid,uuid)',
    'public.inspect_e4_removal_v2(uuid,uuid,uuid)',
    'public.read_e4_completion_tombstones(uuid)',
    -- Independent membership, pairing, account registration and deletion.
    'public.can_access_list(uuid)', 'public.is_list_owner(uuid)',
    'public.accept_list_invitation_link(text)', 'public.create_list_invitation_link(uuid)',
    'public.list_pending_invitation_links(uuid)', 'public.remove_list_member(uuid,uuid)',
    'public.revoke_list_invitation_link(uuid)',
    'public.create_siri_pairing(uuid)', 'public.enroll_siri_shortcut(uuid)',
    'public.exchange_siri_pairing(text)', 'public.list_siri_shortcuts(uuid)',
    'public.revoke_siri_shortcut(uuid)', 'public.revoke_all_siri_shortcuts()',
    'public.account_deletion_installation_status(uuid,uuid,uuid)',
    'public.account_deletion_status(uuid)', 'public.acknowledge_account_deletion(uuid,uuid,uuid)',
    'public.acknowledge_account_deletion_installation(uuid,uuid,uuid)',
    'public.cancel_account_deletion(uuid)', 'public.claim_account_deletion_mail(uuid)',
    'public.claim_private_registration_mail()', 'public.complete_account_deletion_mail(uuid,uuid)',
    'public.confirm_account_deletion(uuid,text)', 'public.consume_private_registration_code(text,text)',
    'public.enqueue_private_registration(text,inet)', 'public.prepare_account_deletion(uuid)',
    'public.process_account_deletions()', 'public.registration_email_status(text)',
    'public.register_account_deletion_device(uuid,uuid)', 'public.register_account_deletion_installation(uuid,uuid,uuid)',
    'public.request_account_deletion(boolean)', 'public.reserve_account_deletion_reminder(uuid,uuid)',
    'public.retry_rejected_account_deletion_reminder(uuid,uuid)',
    'shoppingapp_deletion.account_is_active()', 'shoppingapp_deletion.api_guard()'
  ];
begin
  foreach endpoint in array array[
    'public.push_e4_account_changes_v3(uuid,integer,jsonb)'::regprocedure,
    'public.import_sc_archive_v3(uuid,integer,uuid,jsonb)'::regprocedure
  ] loop
    if not has_function_privilege('authenticated',endpoint,'EXECUTE')
      or has_function_privilege('anon',endpoint,'EXECUTE')
      or has_function_privilege('service_role',endpoint,'EXECUTE')
    then raise exception 'Unexpected SC writer ACL: %',endpoint using errcode='55000'; end if;
  end loop;

  select format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid))
  into unexpected
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname in ('public','shoppingapp_internal','shoppingapp_sync','shoppingapp_deletion','shoppingapp_registration')
    and p.prorettype not in ('pg_catalog.trigger'::regtype, 'pg_catalog.event_trigger'::regtype)
    and not exists(select from pg_depend d where d.classid='pg_catalog.pg_proc'::regclass
      and d.objid=p.oid and d.deptype='e')
    and not exists(select from unnest(allowed) a where to_regprocedure(a)=p.oid)
    and exists(select from unnest(array['anon','authenticated','service_role']) r
      where has_schema_privilege(r,n.oid,'USAGE') and has_function_privilege(r,p.oid,'EXECUTE'))
  limit 1;
  if unexpected is not null then
    raise exception 'Unexpected callable application routine: %',unexpected using errcode='55000';
  end if;

  select format('%I.%I',n.nspname,c.relname) into unexpected
  from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where c.relkind in ('r','p','v','m','f')
    and (n.nspname in ('shoppingapp_sync','shoppingapp_internal')
      or n.nspname='public' and (c.relkind='v' or c.relname in ('shopping_lists','shopping_items','list_members',
        'e4_archive_completions','e4_archive_items','e4_completion_receipts','e4_list_operations',
        'item_operations','e4_list_create_operations','e4_guest_imports','list_changes')))
    and exists(select from unnest(array['anon','authenticated','service_role']) r
      where has_schema_privilege(r,n.oid,'USAGE')
        and (has_table_privilege(r,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
          or has_any_column_privilege(r,c.oid,'INSERT,UPDATE')))
  limit 1;
  if unexpected is not null then
    raise exception 'Unexpected direct write grant: %',unexpected using errcode='55000';
  end if;
end;
$$;
revoke all on function shoppingapp_sync.sc_retired_rpcs(), shoppingapp_sync.assert_sc_write_surface()
  from public,anon,authenticated,service_role;

do $$
declare
  signature text;
  endpoint regprocedure;
  definition record;
begin
  if not exists(select from shoppingapp_sync.protocol where singleton and phase='v2')
    or not exists(select from shoppingapp_sync.evidence_gc_control where singleton and not enabled)
    or to_regclass('shoppingapp_sync.sc_archive_import_source_uq') is null
  then raise exception 'SC-7 requires 064/v2 with GC disabled' using errcode='55000'; end if;

  if exists(select from shoppingapp_sync.execution_context)
    or exists(select from shoppingapp_sync.intent where terminal_at is null)
    or exists(select from shoppingapp_sync.list_creation_receipt old
      where old.parent_operation is null and old.result->>'outcome'='conflict'
        and not exists(select from shoppingapp_sync.list_creation_receipt final
          where final.owner_id=old.owner_id and final.parent_operation=old.operation_id
            and final.result->>'outcome'<>'rejected'))
  then raise exception 'Unfinished legacy intent' using errcode='55000'; end if;

  foreach signature in array shoppingapp_sync.sc_retired_rpcs() loop
    endpoint:=to_regprocedure(signature);
    if endpoint is null then
      raise exception 'Missing reviewed legacy routine: %',signature using errcode='55000';
    end if;
    select p.proname,pg_get_function_arguments(p.oid) args,pg_get_function_result(p.oid) result
    into strict definition from pg_proc p where p.oid=endpoint and p.pronamespace='public'::regnamespace;
    -- Remove the writer body as well as the grant. An internal caller or
    -- an accidental future GRANT can only get a terminal rejection.
    execute format('create or replace function public.%I(%s) returns %s language plpgsql
      security invoker set search_path='''' as %L',
      definition.proname,definition.args,definition.result,
      'begin raise exception ''Legacy synchronization is retired'' using errcode=''55000''; end;');
    execute format('revoke all on function %s from public,anon,authenticated,service_role',signature);
  end loop;
end;
$$;

-- Exact historical replay, stripped of every legacy write branch. Scope and
-- original fingerprints match the 054 receipts, including retired lists.
create or replace function public.complete_e4_list(
 p_operation uuid,p_list uuid,p_expected_revision bigint,p_mode text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  actor uuid:=auth.uid();
  saved public.e4_completion_receipts%rowtype;
begin
  perform shoppingapp_sync.require_protocol('v2');
  select * into saved from public.e4_completion_receipts
    where owner_id=actor and operation_id=p_operation;
  if not found or p_expected_revision is null or p_expected_revision<0
    or p_mode is null or p_mode not in ('marked_only','all_purchased','none_purchased','archive_purchased','delete_list')
    or saved.list_id is distinct from p_list
    or saved.payload_hash is distinct from md5(jsonb_build_array(p_list,p_expected_revision,p_mode)::text)
    or saved.result->>'operation_id' is distinct from p_operation::text
    or saved.result->>'list_id' is distinct from p_list::text
    or saved.result->>'mode' is distinct from p_mode
  then raise exception 'No matching historical completion receipt' using errcode='55000'; end if;
  return saved.result;
end;
$$;

create or replace function public.merge_e4_personal_lists(
 p_operation uuid,p_source uuid,p_target uuid,p_source_revision bigint,p_target_revision bigint,p_items jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  actor uuid:=auth.uid();
  saved public.e4_list_operations%rowtype;
begin
  perform shoppingapp_sync.require_protocol('v2');
  select * into saved from public.e4_list_operations
    where actor_id=actor and operation_id=p_operation;
  if not found or p_source is null or p_target is null or p_source=p_target
    or p_source_revision is null or p_target_revision is null
    or jsonb_typeof(p_items) is distinct from 'array'
    or saved.list_id is distinct from p_target
    or saved.payload_hash is distinct from md5(jsonb_build_array(
      'personal-list-merge',p_source,p_target,p_source_revision,p_target_revision,p_items)::text)
    or saved.result->>'operation_id' is distinct from p_operation::text
    or saved.result->>'source_id' is distinct from p_source::text
    or saved.result->>'target_id' is distinct from p_target::text
  then raise exception 'No matching historical merge receipt' using errcode='55000'; end if;
  return saved.result;
end;
$$;

revoke insert,update,delete,truncate,trigger on public.shopping_lists,public.shopping_items,
  public.e4_archive_completions,public.e4_archive_items,public.e4_completion_receipts,public.e4_list_operations,
  public.item_operations,public.e4_list_create_operations,public.e4_guest_imports,public.list_changes,public.list_members
  from public,anon,authenticated,service_role;
revoke all on function public.complete_e4_list(uuid,uuid,bigint,text),
  public.merge_e4_personal_lists(uuid,uuid,uuid,bigint,bigint,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function public.complete_e4_list(uuid,uuid,bigint,text),
  public.merge_e4_personal_lists(uuid,uuid,uuid,bigint,bigint,jsonb) to authenticated;

select shoppingapp_sync.assert_sc_write_surface();
commit;
