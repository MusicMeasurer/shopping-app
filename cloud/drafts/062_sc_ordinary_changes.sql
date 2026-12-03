-- SC-2: unified ordinary mutation contract, isolated rehearsal only.
-- No managed installation/cutover. Legacy endpoints remain during SC-3/4/7.
begin;
set local lock_timeout='5s';

do $$
begin
  perform shoppingapp_sync.assert_gc_operator();
  perform shoppingapp_sync.assert_v2_catalog(true);
  perform shoppingapp_sync.assert_gc_collector();
  if not exists(select from shoppingapp_sync.protocol where singleton and phase='v2')
    or not exists(select from shoppingapp_sync.evidence_gc_control where singleton and not enabled)
    or to_regprocedure('public.recheck_e4_list_intent_v2(uuid,uuid,uuid,uuid,bigint)') is null
  then raise exception 'SC-2 requires 061/v2 with GC disabled'; end if;
end;
$$;

-- Refuse installation if historical active duplicates exist. Never silently
-- discard or rename them. Keep 030/034's established normalization.
create unique index sc_active_list_name_uq on public.shopping_lists
  (owner_id, lower(regexp_replace(name,'^[[:space:]]+|[[:space:]]+$','','g')))
  where deleted_at is null;
create unique index sc_active_item_name_uq on public.shopping_items
  (list_id, public.e4_item_name_key(name)) where deleted_at is null;
create index sc_archive_source_idx on public.e4_archive_items(source_item_id)
  where source_item_id is not null;

-- Use the existing purchase field clocks. An explicit clock map from the
-- server writer is authoritative; legacy writers still use server time until
-- retired. Direct client writes cannot supply their own maps.
create or replace function public.set_item_field_clocks()
returns trigger language plpgsql set search_path='' as $$
declare stamp timestamptz:=clock_timestamp();
begin
  if tg_op='INSERT' then
    if new.field_changed_at is not null and current_user not in ('anon','authenticated','service_role') then
      return new;
    end if;
    new.field_changed_at:=jsonb_build_object('name',stamp,'amount',stamp,'purchased',stamp);
  else
    if new.field_changed_at is distinct from old.field_changed_at
      and new.field_changed_at is not null and current_user not in ('anon','authenticated','service_role') then
      return new;
    end if;
    new.field_changed_at:=jsonb_build_object(
      'name',case when new.name is distinct from old.name then stamp
        else coalesce((old.field_changed_at->>'name')::timestamptz,old.updated_at) end,
      'amount',case when (new.quantity,new.unit) is distinct from (old.quantity,old.unit) then stamp
        else coalesce((old.field_changed_at->>'amount')::timestamptz,old.updated_at) end,
      'purchased',case when new.purchased is distinct from old.purchased then stamp
        else coalesce((old.field_changed_at->>'purchased')::timestamptz,old.updated_at) end);
  end if;
  return new;
end;
$$;

-- No blanket rewrite of historic rows or fake historic client timestamps.
-- An existing list starts from its stored updated_at until a clock is set.
alter table public.shopping_lists add column field_changed_at jsonb;
create function shoppingapp_sync.set_list_field_clocks()
returns trigger language plpgsql set search_path='' as $$
declare stamp timestamptz:=clock_timestamp();
begin
  if tg_op='INSERT' then
    if new.field_changed_at is not null and current_user not in ('anon','authenticated','service_role') then
      return new;
    end if;
    new.field_changed_at:=jsonb_build_object('name',stamp,'symbol',stamp);
  else
    if new.field_changed_at is distinct from old.field_changed_at
      and new.field_changed_at is not null and current_user not in ('anon','authenticated','service_role') then
      return new;
    end if;
    new.field_changed_at:=jsonb_build_object(
      'name',case when new.name is distinct from old.name then stamp
        else coalesce((old.field_changed_at->>'name')::timestamptz,old.updated_at) end,
      'symbol',case when new.symbol is distinct from old.symbol then stamp
        else coalesce((old.field_changed_at->>'symbol')::timestamptz,old.updated_at) end);
  end if;
  return new;
end;
$$;
revoke all on function shoppingapp_sync.set_list_field_clocks() from public,anon,authenticated,service_role;
create trigger sc_list_field_clocks before insert or update on public.shopping_lists
  for each row execute function shoppingapp_sync.set_list_field_clocks();

-- A single receipt ledger for the new contract, including ignored actions.
-- It is independent of the lifetime of lists/items and excluded from old GC.
-- Exact JSON payload comparison (not a client-supplied hash).
create table shoppingapp_sync.sc_receipt(
  owner_id uuid not null references auth.users(id) on delete cascade,
  operation_id uuid not null,
  payload jsonb not null,
  result jsonb not null,
  primary key(owner_id,operation_id)
);
alter table shoppingapp_sync.sc_receipt enable row level security;
revoke all on shoppingapp_sync.sc_receipt from public,anon,authenticated,service_role;
create trigger sc_receipt_immutable before update on shoppingapp_sync.sc_receipt
  for each row execute function shoppingapp_sync.reject_receipt_update();

-- Internal writer. Batch entry point checks account, protocol and takes the
-- account lock; this helper is not callable by API roles.
-- Patches express only the intended field groups. Null quantity/unit clears
-- those fields; absence means leave unchanged. Equal clocks never overwrite.
create function shoppingapp_sync.apply_sc_change(actor uuid, op jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
  action text:=op->>'kind';
  list_key uuid:=(op->>'list_id')::uuid;
  item_key uuid:=(op->>'item_id')::uuid;
  stamp timestamptz;
  patch jsonb:=op->'patch';
  l public.shopping_lists%rowtype;
  i public.shopping_items%rowtype;
  clocks jsonb;
  new_name text;
  new_symbol text;
  new_qty numeric;
  new_unit text;
  new_purchased boolean;
  changed boolean:=false;
  occupied boolean:=false;
  creating boolean:=false;
  change_kind text;
  feed_before bigint;
begin
  if actor is distinct from auth.uid() or actor is null or list_key is null
    or (action like 'item.%' and item_key is null)
  then raise exception 'Invalid account or identifiers' using errcode='22023'; end if;
  if op->>'changed_at' is null or (op->>'changed_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|\+00:00)$'
  then raise exception 'Expected explicit UTC timestamp' using errcode='22023'; end if;
  stamp:=(op->>'changed_at')::timestamptz;
  if not isfinite(stamp) then raise exception 'Invalid timestamp' using errcode='22023'; end if;

  if patch ? 'name' then
    new_name:=btrim(patch->>'name');
    if jsonb_typeof(patch->'name') is distinct from 'string' or new_name is null
      or length(new_name) not between 1 and 120
      or public.e4_item_name_key(new_name)=''
    then raise exception 'Invalid name' using errcode='22023'; end if;
  end if;
  if patch ? 'symbol' then
    new_symbol:=patch->>'symbol';
    if jsonb_typeof(patch->'symbol') is distinct from 'string'
      or new_symbol not in ('🛒','🥬','🧹','🍎','🧴','🐾','🧰','🎁','🎒','🪴','💊')
    then raise exception 'Invalid symbol' using errcode='22023'; end if;
  end if;
  if patch ? 'purchased' then
    if jsonb_typeof(patch->'purchased') is distinct from 'boolean'
    then raise exception 'Invalid purchased value' using errcode='22023'; end if;
    new_purchased:=(patch->>'purchased')::boolean;
  end if;
  if patch ? 'quantity' then
    if jsonb_typeof(patch->'quantity') not in ('number','null')
      or jsonb_typeof(patch->'unit') not in ('string','null')
    then raise exception 'Invalid amount' using errcode='22023'; end if;
    new_qty:=(patch->>'quantity')::numeric;
    new_unit:=btrim(patch->>'unit');
    if new_qty is not null and (not (new_qty>0 and new_qty<1000000000) or new_qty<>round(new_qty,3))
      or new_unit is not null and length(new_unit) not between 1 and 30
    then raise exception 'Invalid amount' using errcode='22023'; end if;
  end if;

  select * into l from public.shopping_lists
    where id=list_key and owner_id=actor for update;
  if l.id is null and action='list.create' then
    -- Do not repurpose an existing foreign or terminal identity by name.
    if exists(select from public.shopping_lists where id=list_key)
    then raise exception 'List unavailable' using errcode='42501'; end if;
    select * into l from public.shopping_lists
      where owner_id=actor and deleted_at is null
        and lower(regexp_replace(name,'^[[:space:]]+|[[:space:]]+$','','g'))=
            lower(regexp_replace(new_name,'^[[:space:]]+|[[:space:]]+$','','g'))
      for update;
    if l.id is null then
      -- 012 protects initial server-owned timestamps; priority is only in field_changed_at.
      insert into public.shopping_lists(id,owner_id,name,kind,position,symbol,field_changed_at)
        values(list_key,actor,new_name,'permanent',
          (select coalesce(max(position),-1)+1 from public.shopping_lists where owner_id=actor and deleted_at is null),
          new_symbol,jsonb_build_object('name',stamp,'symbol',stamp))
        returning * into l;
      return jsonb_build_object('list_id',l.id,'outcome','applied','snapshot',to_jsonb(l));
    end if;
  end if;
  if l.id is null or exists(select from public.list_members where list_id=l.id and user_id<>actor)
  then raise exception 'List unavailable' using errcode='42501'; end if;
  if l.deleted_at is not null then
    return jsonb_build_object('list_id',l.id,'item_id',item_key,'outcome','noop','reason','list_terminal',
      'snapshot',case when action like 'list.%' then to_jsonb(l) else null end);
  end if;

  if action like 'list.%' then
    if action='list.create' and
      lower(regexp_replace(l.name,'^[[:space:]]+|[[:space:]]+$','','g'))<>
      lower(regexp_replace(new_name,'^[[:space:]]+|[[:space:]]+$','','g')) then
      return jsonb_build_object('list_id',l.id,'outcome','noop','reason','identity_exists','snapshot',to_jsonb(l));
    end if;
    clocks:=jsonb_build_object('name',coalesce((l.field_changed_at->>'name')::timestamptz,l.updated_at),
      'symbol',coalesce((l.field_changed_at->>'symbol')::timestamptz,l.updated_at));
    if patch ? 'name' and stamp>(clocks->>'name')::timestamptz then
      occupied:=exists(select from public.shopping_lists x where x.owner_id=actor and x.id<>l.id
        and x.deleted_at is null
        and lower(regexp_replace(x.name,'^[[:space:]]+|[[:space:]]+$','','g'))=
            lower(regexp_replace(new_name,'^[[:space:]]+|[[:space:]]+$','','g')));
      if not occupied then
        l.name:=new_name; clocks:=jsonb_set(clocks,'{name}',to_jsonb(stamp)); changed:=true;
      end if;
    end if;
    if patch ? 'symbol' and stamp>(clocks->>'symbol')::timestamptz then
      l.symbol:=new_symbol; clocks:=jsonb_set(clocks,'{symbol}',to_jsonb(stamp)); changed:=true;
    end if;
    if changed then
      update public.shopping_lists set name=l.name,symbol=l.symbol,field_changed_at=clocks,
        revision=revision+1 where id=l.id returning * into l;
    end if;
    return jsonb_build_object('list_id',l.id,'outcome',case when changed then 'applied' else 'noop' end,
      'reason',case when occupied then 'name_occupied' when not changed then 'not_newer' end,'snapshot',to_jsonb(l));
  end if;

  select * into i from public.shopping_items where id=item_key and list_id=l.id for update;
  -- Archive evidence is immutable. Even an old imported archive whose source
  -- row is absent must not be used to recreate the same identity.
  if i.deleted_at is not null or exists(
    select from public.e4_archive_items ai join public.e4_archive_completions ac on ac.id=ai.completion_id
      where ac.owner_id=actor and ai.source_item_id=item_key)
  then
    return jsonb_build_object('list_id',l.id,'item_id',item_key,'outcome','noop','reason','item_terminal',
      'snapshot',case when i.id is not null then to_jsonb(i) else null end);
  end if;
  if i.id is null then
    if action<>'item.add' then
      return jsonb_build_object('list_id',l.id,'item_id',item_key,'outcome','noop','reason','item_unavailable','snapshot',null);
    end if;
    if exists(select from public.shopping_items where id=item_key)
    then raise exception 'Item unavailable' using errcode='42501'; end if;
    select * into i from public.shopping_items where list_id=l.id and deleted_at is null
      and public.e4_item_name_key(name)=public.e4_item_name_key(new_name) for update;
    if i.id is null then
      insert into public.shopping_items(id,list_id,name,purchased,quantity,unit,created_at,field_changed_at)
        values(item_key,l.id,new_name,new_purchased,new_qty,new_unit,stamp,
          jsonb_build_object('name',stamp,'amount',stamp,'purchased',stamp))
        returning * into i;
      creating:=true; changed:=true; change_kind:='add';
    end if;
  end if;
  if not creating then
    if exists(select from public.e4_archive_items ai join public.e4_archive_completions ac on ac.id=ai.completion_id
      where ac.owner_id=actor and ai.source_item_id=i.id)
    then return jsonb_build_object('list_id',l.id,'item_id',i.id,'outcome','noop','reason','item_terminal','snapshot',null); end if;
    if action='item.add' and public.e4_item_name_key(i.name)<>public.e4_item_name_key(new_name) then
      return jsonb_build_object('list_id',l.id,'item_id',i.id,'outcome','noop','reason','identity_exists','snapshot',to_jsonb(i));
    end if;
    clocks:=jsonb_build_object('name',coalesce((i.field_changed_at->>'name')::timestamptz,i.updated_at),
      'amount',coalesce((i.field_changed_at->>'amount')::timestamptz,i.updated_at),
      'purchased',coalesce((i.field_changed_at->>'purchased')::timestamptz,i.updated_at));
    if action='item.delete' then
      if stamp>greatest((clocks->>'name')::timestamptz,(clocks->>'amount')::timestamptz,(clocks->>'purchased')::timestamptz) then
        select coalesce((select event_position from shoppingapp_internal.account_feed_positions where account_id=actor),0) into feed_before;
        update public.shopping_items set deleted_at=clock_timestamp(),version=version+1 where id=i.id returning * into i;
        changed:=true; change_kind:='delete';
      end if;
    else
      if patch ? 'name' and stamp>(clocks->>'name')::timestamptz then
        occupied:=exists(select from public.shopping_items x where x.list_id=l.id and x.id<>i.id
          and x.deleted_at is null and public.e4_item_name_key(x.name)=public.e4_item_name_key(new_name));
        if not occupied then
          i.name:=new_name; clocks:=jsonb_set(clocks,'{name}',to_jsonb(stamp)); changed:=true;
        end if;
      end if;
      if patch ? 'quantity' and stamp>(clocks->>'amount')::timestamptz then
        i.quantity:=new_qty; i.unit:=new_unit; clocks:=jsonb_set(clocks,'{amount}',to_jsonb(stamp)); changed:=true;
      end if;
      if patch ? 'purchased' and stamp>(clocks->>'purchased')::timestamptz then
        i.purchased:=new_purchased; clocks:=jsonb_set(clocks,'{purchased}',to_jsonb(stamp)); changed:=true;
      end if;
      if changed then
        update public.shopping_items set name=i.name,quantity=i.quantity,unit=i.unit,purchased=i.purchased,
          field_changed_at=clocks,version=version+1 where id=i.id returning * into i;
        change_kind:='update';
      end if;
    end if;
  end if;
  if changed then
    -- Existing transport revisions and feed triggers are retained. The
    -- timestamps above, never these revisions, determine priority.
    update public.shopping_lists set revision=revision+1 where id=l.id returning * into l;
    insert into public.list_changes(list_id,revision,item_id,kind,snapshot)
      values(l.id,l.revision,i.id,change_kind,jsonb_build_object('id',i.id,'name',i.name,
        'purchased',i.purchased,'version',i.version,'quantity',i.quantity,'unit',i.unit,'deleted',i.deleted_at is not null));
    if change_kind='delete' then
      perform shoppingapp_internal.annotate_e4_removals(actor,feed_before,l.id,(op->>'operation_id')::uuid,
        'deleted',null,null,null,i.id);
    end if;
  end if;
  return jsonb_build_object('list_id',l.id,'item_id',i.id,'outcome',case when changed then 'applied' else 'noop' end,
    'reason',case when occupied then 'name_occupied' when not changed then 'not_newer' end,'snapshot',to_jsonb(i));
end;
$$;
revoke all on function shoppingapp_sync.apply_sc_change(uuid,jsonb) from public,anon,authenticated,service_role;

-- One public batch entry. Structural compatibility of the entire envelope is
-- checked before touching any domain row or receipt; independent valid
-- commands otherwise have their own subtransactions (as in 038).
create function public.push_e4_account_changes_v3(p_account uuid,p_protocol integer,p_operations jsonb)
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
      or action is null or action not in ('list.create','list.update','item.add','item.update','item.delete')
      or (action like 'item.%') is distinct from (op ? 'item_id')
      or (action='list.create' and (not(patch ?& array['name','symbol']) or patch-array['name','symbol']<>'{}'::jsonb))
      or (action='list.update' and (patch='{}'::jsonb or patch-array['name','symbol']<>'{}'::jsonb))
      or (action='item.add' and (not(patch ?& array['name','purchased','quantity','unit']) or patch-array['name','purchased','quantity','unit']<>'{}'::jsonb))
      or (action='item.update' and (patch='{}'::jsonb or patch-array['name','purchased','quantity','unit']<>'{}'::jsonb
        or (patch ? 'quantity') is distinct from (patch ? 'unit')))
      or (action='item.delete' and patch<>'{}'::jsonb)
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
        result:=shoppingapp_sync.apply_sc_change(actor,op)||jsonb_build_object('operation_id',key);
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
