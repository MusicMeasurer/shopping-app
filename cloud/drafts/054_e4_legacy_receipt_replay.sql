-- Closed 054 candidate: keep the old authenticated endpoints available
-- for exact historical replay only after v2. New legacy effects remain
-- permanently forbidden. No v2 grants, cutover, cron or data reset.
begin;
select shoppingapp_sync.assert_cutover_ready();
do $$
declare sig text; f oid; expected_hash text; owner_now oid;
begin
 if (select phase from shoppingapp_sync.protocol where singleton) is distinct from 'legacy'
 then raise exception 'Legacy replay installation requires legacy phase'; end if;
 select nspowner into strict owner_now from pg_namespace where nspname='shoppingapp_sync';
 foreach sig in array array['public.complete_e4_list(uuid,uuid,bigint,text)',
  'public.merge_e4_personal_lists(uuid,uuid,uuid,bigint,bigint,jsonb)'] loop
   f:=to_regprocedure(sig);
   expected_hash:=case when sig like 'public.complete%' then 'b222afb6aa28b4fc04837362516438ab'
      else '8ef94c7f3fb41aecc1599a286b51d9dc' end;
   if f is null or not exists(select from pg_proc p where p.oid=f and p.proowner=owner_now
     and p.prosecdef and p.proconfig=array['search_path=""']::text[] and md5(p.prosrc)=expected_hash)
     or not has_function_privilege('authenticated',f,'execute')
     or has_function_privilege('anon',f,'execute') or has_function_privilege('service_role',f,'execute')
   then raise exception 'Legacy replay foundation mismatch: %',sig; end if;
 end loop;
 if exists(select from unnest(array['anon','authenticated','service_role']) r
   where has_function_privilege(r,'public.fence_e4_list_intent_v2(uuid,uuid,jsonb)','execute')
      or has_function_privilege(r,'public.add_e4_late_purchase_v2(uuid,uuid,uuid,text,boolean,numeric,text,timestamptz)','execute'))
 then raise exception 'Candidate RPC must remain closed'; end if;
end;
$$;

-- Same account deletion and protocol share locks as 048. Hold them across
-- receipt lookup and (legacy phase only) all original writer effects.
-- A 55000 denial is deliberately not a domain merge conflict for old apps.
create function shoppingapp_sync.legacy_replay_phase() returns text
language plpgsql set search_path='' as $$
declare actor uuid:=auth.uid(); actual text;
begin
 if actor is null then raise exception 'Account unavailable for legacy replay' using errcode='55000'; end if;
 perform pg_advisory_xact_lock_shared(shoppingapp_deletion.lock_key(actor));
 if not shoppingapp_deletion.account_is_active() or not exists(select from auth.users where id=actor)
 then raise exception 'Account unavailable for legacy replay' using errcode='55000'; end if;
 select phase into strict actual from shoppingapp_sync.protocol where singleton for share;
 return actual;
end;
$$;
revoke all on function shoppingapp_sync.legacy_replay_phase() from public,anon,authenticated,service_role;

-- Preserve existing legacy implementation and historical fingerprint,
-- including the original operation advisory lock. In v2 the only
-- successful branch returns a matching saved receipt, before any domain
-- row locks or writes. A missing row is NOT permission to recreate it.
create or replace function public.complete_e4_list(
 p_operation uuid, p_list uuid, p_expected_revision bigint, p_mode text
) returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
 v_actor uuid := auth.uid();
 v_list public.shopping_lists%rowtype;
 v_receipt public.e4_completion_receipts%rowtype;
 v_hash text;
 v_result jsonb;
 v_archive uuid;
 v_count integer;
 v_item record;
 v_rev bigint;
 v_kind text;
 v_feed_after bigint;
 phase_now text;
begin
 if v_actor is null or p_operation is null or p_list is null or p_expected_revision is null
    or p_expected_revision < 0 or p_mode not in ('marked_only','all_purchased','none_purchased','archive_purchased','delete_list')
    or p_mode is null then
   raise exception 'Invalid completion arguments';
 end if;
 phase_now:=shoppingapp_sync.legacy_replay_phase();
 v_hash := md5(pg_catalog.jsonb_build_array(p_list,p_expected_revision,p_mode)::text);
 -- Serialized by actor+operation: replay remains safe even after a oneoff list disappears.
 perform pg_advisory_xact_lock(hashtextextended(v_actor::text || ':' || p_operation::text,0));
 select * into v_receipt from public.e4_completion_receipts
   where owner_id=v_actor and operation_id=p_operation;
 if found then
   if v_receipt.payload_hash <> v_hash or v_receipt.list_id <> p_list then
     raise exception 'Operation ID payload mismatch';
   end if;
   if phase_now='v2' and (v_receipt.result->>'operation_id' is distinct from p_operation::text
      or v_receipt.result->>'list_id' is distinct from p_list::text
      or v_receipt.result->>'mode' is distinct from p_mode) then
     raise exception 'Legacy receipt scope mismatch' using errcode='55000';
   end if;
   return v_receipt.result;
 end if;
 if phase_now<>'legacy' then
   raise exception 'Legacy operation cannot execute after protocol transition' using errcode='55000';
 end if;
 select * into v_list from public.shopping_lists
   where id=p_list and owner_id=v_actor and deleted_at is null for update;
 if not found then raise exception 'List unavailable'; end if;
 if v_list.revision <> p_expected_revision then
   raise exception 'List revision conflict';
 end if;
 select count(*) into v_count from public.shopping_items
   where list_id=p_list and deleted_at is null and (p_mode <> 'archive_purchased' or purchased);
 if p_mode = 'archive_purchased' and v_count = 0 then raise exception 'No marked purchases'; end if;
 if v_count = 0 and p_mode <> 'delete_list' then raise exception 'Cannot complete an empty list'; end if;
 -- E4 metadata 022 must be installed before this RPC.
 v_kind := v_list.kind;
 if p_mode in ('marked_only','all_purchased','archive_purchased') then
   v_archive := gen_random_uuid();
   insert into public.e4_archive_completions
     (id,owner_id,source_list_id,source_list_name,operation_id)
     values(v_archive,v_actor,p_list,v_list.name,p_operation);
   insert into public.e4_archive_items
     (completion_id,ordinal,source_item_id,name,quantity,unit)
   select v_archive,row_number() over(order by i.created_at,i.id)-1,
          i.id,i.name,i.quantity,i.unit
   from public.shopping_items i
   where i.list_id=p_list and i.deleted_at is null
     and (p_mode='all_purchased' or i.purchased);
   -- 'marked_only' with zero marks creates no archive.
   if not exists (select 1 from public.e4_archive_items where completion_id=v_archive) then
     delete from public.e4_archive_completions where id=v_archive;
     v_archive := null;
   end if;
 end if;
 select coalesce((select event_position from shoppingapp_internal.account_feed_positions where account_id=v_actor),0) into v_feed_after;
 -- Preserve sync continuity: one tombstone per active item and a monotonic revision.
 v_rev := v_list.revision;
 for v_item in
   select id,name,version from public.shopping_items
   where list_id=p_list and deleted_at is null and (p_mode <> 'archive_purchased' or purchased)
   order by created_at,id for update
 loop
   update public.shopping_items
      set deleted_at=now(),version=version+1
      where id=v_item.id;
   v_rev := v_rev+1;
   insert into public.list_changes(list_id,revision,item_id,kind,snapshot)
     values(p_list,v_rev,v_item.id,'delete',
            pg_catalog.jsonb_build_object('id',v_item.id,'name',v_item.name,
              'deleted_at',now(),'version',v_item.version+1));
 end loop;
 if p_mode = 'delete_list' and v_count = 0 then
   v_rev := v_rev + 1;
 end if;
 update public.shopping_lists
   set revision=v_rev,
       deleted_at=case when (v_kind='oneoff' and p_mode <> 'archive_purchased') or p_mode='delete_list' then now() else deleted_at end
   where id=p_list;
 v_result := pg_catalog.jsonb_build_object(
   'operation_id',p_operation,'list_id',p_list,'archive_id',v_archive,
   'mode',p_mode,'revision',v_rev,'item_count',v_count,'kind',v_kind);
 insert into public.e4_completion_receipts(owner_id,operation_id,list_id,payload_hash,result)
 values(v_actor,p_operation,p_list,v_hash,v_result);
 perform shoppingapp_internal.annotate_e4_removals(v_actor,v_feed_after,p_list,p_operation,
   case when p_mode='delete_list' then 'deleted' else 'completed' end,v_archive,null,null,null);
 return v_result;
end;
$$;

create or replace function public.merge_e4_personal_lists(
  p_operation uuid, p_source uuid, p_target uuid,
  p_source_revision bigint, p_target_revision bigint, p_items jsonb
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  source_list public.shopping_lists%rowtype;
  target_list public.shopping_lists%rowtype;
  prior public.e4_list_operations%rowtype;
  fingerprint text;
  receipt jsonb;
  entry record;
  feed_after bigint;
  phase_now text;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Operation requires READ COMMITTED isolation' using errcode = '0A000';
  end if;
  if actor is null or p_operation is null or p_source is null or p_target is null or p_source = p_target
      or p_source_revision is null or p_target_revision is null
      or jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'Invalid merge arguments' using errcode = '22023';
  end if;
  phase_now:=shoppingapp_sync.legacy_replay_phase();
  fingerprint := md5(jsonb_build_array('personal-list-merge', p_source, p_target, p_source_revision, p_target_revision, p_items)::text);
  perform pg_advisory_xact_lock(hashtextextended(actor::text || ':' || p_operation::text, 0));
  select * into prior from public.e4_list_operations where actor_id = actor and operation_id = p_operation;
  if found then
    if prior.payload_hash <> fingerprint then raise exception 'Operation ID payload mismatch'; end if;
    if phase_now='v2' and (prior.list_id is distinct from p_target
      or prior.result->>'operation_id' is distinct from p_operation::text
      or prior.result->>'source_id' is distinct from p_source::text
      or prior.result->>'target_id' is distinct from p_target::text) then
      raise exception 'Legacy receipt scope mismatch' using errcode='55000';
    end if;
    return prior.result;
  end if;
  if phase_now<>'legacy' then
    raise exception 'Legacy operation cannot execute after protocol transition' using errcode='55000';
  end if;

  perform l.id from public.shopping_lists l
    where l.id in (p_source, p_target) and l.owner_id = actor order by l.id for update;
  select * into source_list from public.shopping_lists where id = p_source and owner_id = actor and deleted_at is null;
  select * into target_list from public.shopping_lists where id = p_target and owner_id = actor and deleted_at is null;
  if source_list.id is null or target_list.id is null
      or exists (select 1 from public.list_members where list_id in (p_source, p_target) and user_id <> actor) then
    raise exception 'Personal list unavailable' using errcode = '42501';
  end if;
  if source_list.revision <> p_source_revision or target_list.revision <> p_target_revision then
    raise exception 'List merge revision conflict' using errcode = '40001';
  end if;

  if exists (
    select 1 from jsonb_to_recordset(p_items) as x(id uuid, name text, purchased boolean, quantity numeric, unit text)
    left join public.shopping_items i on i.id = x.id and i.list_id in (p_source, p_target) and i.deleted_at is null
    where i.id is null or x.purchased is null or x.name is null or length(btrim(x.name)) not between 1 and 120
      or public.e4_item_name_key(x.name) = ''
      or (i.list_id = p_target and x.name <> i.name)
      or (x.quantity is not null and (not (x.quantity > 0 and x.quantity < 1000000000) or x.quantity <> round(x.quantity, 3)))
      or (x.unit is not null and length(btrim(x.unit)) not between 1 and 30)
  ) or exists (
    select 1 from jsonb_to_recordset(p_items) as x(id uuid, name text)
    group by public.e4_item_name_key(x.name) having count(*) > 1
  ) or exists (
    select 1 from jsonb_to_recordset(p_items) as x(id uuid)
    group by x.id having count(*) > 1
  ) or exists (
    select 1 from public.shopping_items i
    where i.list_id in (p_source, p_target) and i.deleted_at is null
      and not exists (
        select 1 from jsonb_to_recordset(p_items) as x(name text)
        where public.e4_item_name_key(x.name) = public.e4_item_name_key(i.name)
      )
  ) then
    raise exception 'Invalid list merge result' using errcode = '22023';
  end if;

  select coalesce((select event_position from shoppingapp_internal.account_feed_positions where account_id=actor),0) into feed_after;
  for entry in
    select i.id, i.version from public.shopping_items i
    where i.list_id = p_target and i.deleted_at is null
      and not exists (select 1 from jsonb_to_recordset(p_items) as x(id uuid) where x.id = i.id)
  loop
    perform public.apply_item_change(gen_random_uuid(), p_target, 'delete', entry.id, null, null, entry.version);
  end loop;
  for entry in
    select i.list_id, i.created_at, i.version, x.* from jsonb_to_recordset(p_items)
      as x(id uuid, name text, purchased boolean, quantity numeric, unit text)
    join public.shopping_items i on i.id = x.id
    where i.list_id = p_source or (i.purchased, i.quantity, i.unit) is distinct from (x.purchased, x.quantity, x.unit)
    order by i.created_at, i.id
  loop
    if entry.list_id = p_source then
      -- A moved item gets a new destination ID. The old ID remains a source tombstone for offline devices.
      perform public.add_e4_ordered_item(gen_random_uuid(), p_target, gen_random_uuid(), entry.name,
        entry.purchased, entry.quantity, entry.unit, entry.created_at);
    else
      perform public.apply_e4_item_change(gen_random_uuid(), p_target, 'update', entry.id, entry.name,
        entry.purchased, entry.version, entry.quantity, entry.unit);
    end if;
  end loop;
  perform public.complete_e4_list(gen_random_uuid(), p_source, p_source_revision, 'delete_list');
  receipt := jsonb_build_object('operation_id', p_operation, 'source_id', p_source, 'target_id', p_target);
  insert into public.e4_list_operations(actor_id, operation_id, list_id, payload_hash, result)
    values(actor, p_operation, p_target, fingerprint, receipt);
  perform shoppingapp_internal.annotate_e4_removals(actor,feed_after,p_source,p_operation,'merged',null,p_target,target_list.name,null);
  perform shoppingapp_internal.annotate_e4_removals(actor,feed_after,p_target,p_operation,'merged',null,p_target,target_list.name,null);
  return receipt;
end;
$$;

-- CREATE OR REPLACE preserves the authenticated legacy API ACL. Never
-- grant these to anonymous or service_role at cutover.
revoke all on function public.complete_e4_list(uuid,uuid,bigint,text),
 public.merge_e4_personal_lists(uuid,uuid,uuid,bigint,bigint,jsonb)
 from public,anon,service_role;
commit;
