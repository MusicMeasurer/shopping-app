-- SC-4, forward isolated candidate. Do not install on managed lab.
-- Reuse the same version-3 batch, lock order, immutable receipt ledger and feed.
begin;
set local lock_timeout='5s';
do $$
begin
  if to_regprocedure('shoppingapp_sync.apply_sc_change(uuid,jsonb)') is null
    or to_regclass('shoppingapp_sync.sc_receipt') is null
    or not exists(select from shoppingapp_sync.protocol where singleton and phase='v2')
    or not exists(select from shoppingapp_sync.evidence_gc_control where singleton and not enabled)
  then raise exception 'SC-4 requires isolated 062/v2 with GC disabled'; end if;
end;
$$;

-- Composition is frozen at local intent formation, including archive selection.
-- Incompatible shape in ANY batch entry rejects the whole batch before effects.
create function shoppingapp_sync.sc_composition_compatible(action text, patch jsonb)
returns boolean language plpgsql immutable set search_path='' as $$
declare
  mode text:=patch->>'mode';
  members jsonb:=patch->'item_ids';
  selected jsonb:=patch->'archive_ids';
begin
  if action='list.delete' then return patch='{}'::jsonb; end if;
  if action<>'list.complete' or mode is null or mode not in
      ('marked_only','all_purchased','none_purchased','archive_purchased')
    or not(patch ?& array['mode','item_ids','archive_ids'])
    or patch-array['mode','item_ids','archive_ids']<>'{}'::jsonb
    or jsonb_typeof(members) is distinct from 'array'
    or jsonb_typeof(selected) is distinct from 'array'
  then return false; end if;
  if jsonb_array_length(members)=0 then return false; end if;
  if exists(select from jsonb_array_elements(members||selected) e(value)
     where jsonb_typeof(e.value)<>'string' or (e.value#>>'{}') !~
       '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
    or (select count(distinct value) from jsonb_array_elements(members))<>jsonb_array_length(members)
    or (select count(distinct value) from jsonb_array_elements(selected))<>jsonb_array_length(selected)
    or not members @> selected
  then return false; end if;
  return case mode
    when 'all_purchased' then selected @> members
    when 'none_purchased' then jsonb_array_length(selected)=0
    when 'archive_purchased' then selected @> members
    else true end;
end;
$$;
revoke all on function shoppingapp_sync.sc_composition_compatible(text,jsonb) from public,anon,authenticated,service_role;

create function shoppingapp_sync.sc_item_clock(i public.shopping_items)
returns timestamptz language sql stable set search_path='' as $$
  select greatest(coalesce((i.field_changed_at->>'name')::timestamptz,i.updated_at),
    coalesce((i.field_changed_at->>'amount')::timestamptz,i.updated_at),
    coalesce((i.field_changed_at->>'purchased')::timestamptz,i.updated_at));
$$;
revoke all on function shoppingapp_sync.sc_item_clock(public.shopping_items) from public,anon,authenticated,service_role;

-- Called ONLY inside the existing authenticated batch transaction.
-- No separate intent, cancellation, recheck, or receipt ledger.
create function shoppingapp_sync.apply_sc_composition(actor uuid, op jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
  action text:=op->>'kind';
  list_key uuid:=(op->>'list_id')::uuid;
  operation_key uuid:=(op->>'operation_id')::uuid;
  stamp timestamptz;
  patch jsonb:=op->'patch';
  l public.shopping_lists%rowtype;
  i public.shopping_items%rowtype;
  objects jsonb:='[]'::jsonb;
  archive_key uuid;
  archive_ordinal bigint:=0;
  archive_this boolean;
  feed_before bigint;
  rev bigint;
  deleting boolean:=action='list.delete';
begin
  if actor is null or actor is distinct from auth.uid() or list_key is null or operation_key is null
    or not shoppingapp_sync.sc_composition_compatible(action,patch)
  then raise exception 'Invalid composition' using errcode='22023'; end if;
  if op->>'changed_at' is null or (op->>'changed_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|\+00:00)$'
  then raise exception 'Expected explicit UTC timestamp' using errcode='22023'; end if;
  stamp:=(op->>'changed_at')::timestamptz;
  if not isfinite(stamp) then raise exception 'Invalid timestamp' using errcode='22023'; end if;
  select * into l from public.shopping_lists where id=list_key and owner_id=actor for update;
  if l.id is null or exists(select from public.list_members where list_id=l.id and user_id<>actor)
  then raise exception 'List unavailable' using errcode='42501'; end if;
  if l.deleted_at is not null then
    return jsonb_build_object('list_id',l.id,'outcome','noop','reason','list_terminal',
      'snapshot',to_jsonb(l),'archive_id',null,'objects',objects);
  end if;
  -- Same list-first ordering as ordinary writer. Lock all affected active items
  -- before examining clocks; deletion's all-or-nothing guard includes new items.
  perform 1 from public.shopping_items x where x.list_id=l.id and x.deleted_at is null
    and (deleting or (patch->'item_ids') ? x.id::text) order by x.id for update;
  if deleting and (stamp<=greatest(coalesce((l.field_changed_at->>'name')::timestamptz,l.updated_at),
      coalesce((l.field_changed_at->>'symbol')::timestamptz,l.updated_at))
    or exists(select from public.shopping_items x where x.list_id=l.id and x.deleted_at is null and
      (stamp<=shoppingapp_sync.sc_item_clock(x) or exists(
        select from public.e4_archive_items ai join public.e4_archive_completions ac on ac.id=ai.completion_id
        where ac.owner_id=actor and ai.source_item_id=x.id))))
  then return jsonb_build_object('list_id',l.id,'outcome','noop','reason','not_newer',
    'snapshot',to_jsonb(l),'archive_id',null,'objects',objects); end if;
  select coalesce((select event_position from shoppingapp_internal.account_feed_positions where account_id=actor),0) into feed_before;
  rev:=l.revision;
  for i in select x.* from public.shopping_items x
    where x.list_id=l.id and x.deleted_at is null
      and (deleting or (patch->'item_ids') ? x.id::text)
      and stamp>shoppingapp_sync.sc_item_clock(x)
      and not exists(select from public.e4_archive_items ai join public.e4_archive_completions ac on ac.id=ai.completion_id
        where ac.owner_id=actor and ai.source_item_id=x.id)
    order by x.created_at,x.id
  loop
    archive_this:=not deleting and (patch->'archive_ids') ? i.id::text;
    if archive_this then
      if archive_key is null then
        archive_key:=gen_random_uuid();
        insert into public.e4_archive_completions(id,owner_id,source_list_id,source_list_name,operation_id)
          values(archive_key,actor,l.id,l.name,operation_key);
      end if;
      insert into public.e4_archive_items(completion_id,ordinal,source_item_id,name,quantity,unit)
        values(archive_key,archive_ordinal,i.id,i.name,i.quantity,i.unit);
    end if;
    update public.shopping_items set deleted_at=clock_timestamp(),version=version+1 where id=i.id returning * into i;
    rev:=rev+1;
    insert into public.list_changes(list_id,revision,item_id,kind,snapshot)
      values(l.id,rev,i.id,'delete',jsonb_build_object('id',i.id,'name',i.name,'purchased',i.purchased,
        'version',i.version,'quantity',i.quantity,'unit',i.unit,'deleted',true));
    objects:=objects||jsonb_build_array(jsonb_build_object('item_id',i.id,'snapshot',to_jsonb(i),
      'archive_ordinal',case when archive_this then archive_ordinal else null end));
    if archive_this then archive_ordinal:=archive_ordinal+1; end if;
  end loop;
  if deleting or rev<>l.revision then
    update public.shopping_lists set revision=greatest(rev,l.revision+1),
      deleted_at=case when deleting then clock_timestamp() else deleted_at end where id=l.id returning * into l;
    perform shoppingapp_internal.annotate_e4_removals(actor,feed_before,l.id,operation_key,
      case when deleting then 'deleted' else 'completed' end,archive_key,null,null,null);
    return jsonb_build_object('list_id',l.id,'outcome','applied','snapshot',to_jsonb(l),
      'archive_id',archive_key,'objects',objects);
  end if;
  return jsonb_build_object('list_id',l.id,'outcome','noop','reason','not_newer',
    'snapshot',to_jsonb(l),'archive_id',null,'objects',objects);
end;
$$;
revoke all on function shoppingapp_sync.apply_sc_composition(uuid,jsonb) from public,anon,authenticated,service_role;

create or replace function public.push_e4_account_changes_v3(p_account uuid,p_protocol integer,p_operations jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  actor uuid:=auth.uid();
  op jsonb;
  patch jsonb;
  action text;
  key uuid;
  prior shoppingapp_sync.sc_receipt%rowtype;
  result jsonb;
  results jsonb:='[]'::jsonb;
begin
  if actor is null or p_account is distinct from actor
  then raise exception 'Account session mismatch' using errcode='42501'; end if;
  if current_setting('transaction_isolation')<>'read committed'
  then raise exception 'READ COMMITTED required' using errcode='0A000'; end if;
  perform shoppingapp_sync.require_protocol('v2');
  if p_protocol is distinct from 3 then
    return jsonb_build_object('status','update_required','results',results);
  end if;
  if jsonb_typeof(p_operations) is distinct from 'array'
  then raise exception 'Invalid batch' using errcode='22023'; end if;
  if jsonb_array_length(p_operations) not between 1 and 50
    or octet_length(p_operations::text)>131072
  then raise exception 'Invalid batch size' using errcode='22023'; end if;

  for op in select value from jsonb_array_elements(p_operations) loop
    if jsonb_typeof(op) is distinct from 'object'
    then return jsonb_build_object('status','update_required','results','[]'::jsonb); end if;
    action:=op->>'kind'; patch:=op->'patch';
    if jsonb_typeof(patch) is distinct from 'object'
    then return jsonb_build_object('status','update_required','results','[]'::jsonb); end if;
    if not (op ?& array['operation_id','kind','list_id','changed_at','patch'])
      or op-array['operation_id','kind','list_id','item_id','changed_at','patch']<>'{}'::jsonb
      or action is null or action not in ('list.create','list.update','item.add','item.update','item.delete','list.complete','list.delete')
      or (action like 'item.%') is distinct from (op ? 'item_id')
      or (action='list.create' and (not(patch ?& array['name','symbol']) or patch-array['name','symbol']<>'{}'::jsonb))
      or (action='list.update' and (patch='{}'::jsonb or patch-array['name','symbol']<>'{}'::jsonb))
      or (action='item.add' and (not(patch ?& array['name','purchased','quantity','unit']) or patch-array['name','purchased','quantity','unit']<>'{}'::jsonb))
      or (action='item.update' and (patch='{}'::jsonb or patch-array['name','purchased','quantity','unit']<>'{}'::jsonb
        or (patch ? 'quantity') is distinct from (patch ? 'unit')))
      or (action='item.delete' and patch<>'{}'::jsonb)
      or (action in ('list.complete','list.delete') and not shoppingapp_sync.sc_composition_compatible(action,patch))
    then return jsonb_build_object('status','update_required','results','[]'::jsonb); end if;
  end loop;

  -- Same account/order lock order as list creation. New batches serialize
  -- per account, not globally. Unique indexes also protect domain names.
  perform 1 from auth.users where id=actor for update;
  if not found then raise exception 'Account unavailable' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended('e4-list-order:'||actor::text,0));
  for op in select value from jsonb_array_elements(p_operations) loop
    begin
      key:=(op->>'operation_id')::uuid;
      if key is null then raise exception 'Operation ID required' using errcode='22023'; end if;
      select * into prior from shoppingapp_sync.sc_receipt where owner_id=actor and operation_id=key;
      if found then
        if prior.payload is distinct from op then raise exception 'Operation ID payload mismatch' using errcode='22023'; end if;
        result:=prior.result;
      else
        result:=(case when op->>'kind' in ('list.complete','list.delete')
          then shoppingapp_sync.apply_sc_composition(actor,op)
          else shoppingapp_sync.apply_sc_change(actor,op) end)||jsonb_build_object('operation_id',key);
        insert into shoppingapp_sync.sc_receipt(owner_id,operation_id,payload,result) values(actor,key,op,result);
      end if;
      results:=results||jsonb_build_array(result);
    exception
      when serialization_failure or deadlock_detected then raise;
      when data_exception or integrity_constraint_violation or insufficient_privilege or raise_exception then
        -- Never reveal the conflicting foreign row or raw constraint details.
        results:=results||jsonb_build_array(jsonb_build_object('operation_id',op->>'operation_id',
          'outcome','error','code',SQLSTATE));
    end;
  end loop;
  return jsonb_build_object('status','ok','results',results);
end;
$$;
revoke all on function public.push_e4_account_changes_v3(uuid,integer,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.push_e4_account_changes_v3(uuid,integer,jsonb) to authenticated;

commit;
