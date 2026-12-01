-- 057 candidate, server foundation for 5.1-B. Review and isolated tests only.
-- Do not apply to a managed project without the separate approval for 5.1-D.
-- The later list-equivalence contract and client integration are not yet included.
begin;
set local lock_timeout='5s';

do $$
begin
 perform shoppingapp_sync.assert_gc_operator();
 perform 1 from shoppingapp_sync.protocol where singleton and phase='v2' for update;
 if not found then raise exception '057 requires v2'; end if;
 perform shoppingapp_sync.assert_v2_catalog(true);
 perform shoppingapp_sync.assert_gc_collector();
 if not exists(select from shoppingapp_sync.evidence_gc_control where singleton and not enabled)
    or exists(select from shoppingapp_sync.execution_context)
    or not exists(select from pg_proc where oid='shoppingapp_sync.ensure_execution_released()'::regprocedure and prosecdef)
 then raise exception '057 requires 056, released execution contexts and GC disabled'; end if;
 if not exists(select from pg_trigger where tgrelid='public.shopping_lists'::regclass
    and tgname='lists_updated' and tgenabled='O'
    and tgfoid='public.set_updated_at()'::regprocedure and not tgisinternal)
 then raise exception 'Unexpected list timestamp trigger'; end if;
 if has_table_privilege('authenticated','public.shopping_lists','UPDATE')
 then raise exception 'Unexpected direct list UPDATE grant'; end if;
end;
$$;

alter table public.shopping_lists add column symbol text;

-- Legacy creation (including direct permitted inserts and old import RPCs)
-- obtains the initial symbol without changing any immutable legacy receipt.
-- An explicit valid value is retained; changing the name later is not a reset.
create function shoppingapp_sync.initialize_list_symbol()
returns trigger language plpgsql set search_path='' as $$
begin
 if new.symbol is null then
   new.symbol:=case when lower(regexp_replace(new.name,'^[[:space:]]+|[[:space:]]+$','','g'))='продукты'
      then '🥬' else '🛒' end;
 end if;
 return new;
end;
$$;
revoke all on function shoppingapp_sync.initialize_list_symbol() from public,anon,authenticated,service_role;
create trigger initialize_list_symbol_before_insert before insert on public.shopping_lists
for each row execute function shoppingapp_sync.initialize_list_symbol();

-- The additive backfill is not a user mutation. Preserve old revisions
-- (already prepared metadata commands still target them) and updated_at.
-- ADD COLUMN holds ACCESS EXCLUSIVE to COMMIT. Suspend ONLY the ordinary
-- updated_at trigger inside this transaction; name guard and feed stay live.
-- Every active list changes NULL -> actual value, emitting a normal feed row.
-- Historical tombstones/receipts/origins are not rewritten.
alter table public.shopping_lists disable trigger lists_updated;
update public.shopping_lists
set symbol=case when lower(regexp_replace(name,'^[[:space:]]+|[[:space:]]+$','','g'))='продукты'
                then '🥬' else '🛒' end
where deleted_at is null;
alter table public.shopping_lists enable trigger lists_updated;

alter table public.shopping_lists add constraint shopping_lists_symbol_check
check ((symbol is null and deleted_at is not null) or
 symbol in ('🛒','🥬','🧹','🍎','🧴','🐾','🧰','🎁','🎒','🪴','💊'));
-- SQL CHECK accepts UNKNOWN: explicitly reject NULL on active rows.
alter table public.shopping_lists add constraint shopping_lists_active_symbol_check
check (deleted_at is not null or symbol is not null);

-- New creation uses the same durable operation ledger as the old RPC.
-- The versioned hash disambiguates the payload from old queued creates.
-- No equivalence/automatic merge in this foundation: 23505 stays intact.
create function public.create_e4_list_symbol_v2(p_operation uuid,p_name text,p_kind text,p_symbol text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 actor uuid:=auth.uid();
 fingerprint text;
 prior public.e4_list_create_operations%rowtype;
 actual public.shopping_lists%rowtype;
 result jsonb;
 position_now bigint;
begin
 if current_setting('transaction_isolation')<>'read committed' then
   raise exception 'Operation requires READ COMMITTED isolation' using errcode='0A000'; end if;
 perform shoppingapp_sync.require_protocol('v2');
 if p_operation is null or p_name is null or length(btrim(p_name)) not between 1 and 120
   or p_name !~ '[^[:space:]]' or p_kind is null or p_kind not in ('permanent','oneoff')
   or p_symbol is null or p_symbol not in ('🛒','🥬','🧹','🍎','🧴','🐾','🧰','🎁','🎒','🪴','💊')
 then raise exception 'Invalid list creation' using errcode='22023'; end if;
 perform 1 from auth.users where id=actor for update;
 if not found then raise exception 'Account unavailable' using errcode='42501'; end if;
 perform pg_advisory_xact_lock(hashtextextended('e4-list-order:'||actor::text,0));
 fingerprint:=md5(jsonb_build_array('cloud-list-symbol-v1',btrim(p_name),p_kind,p_symbol)::text);
 select * into prior from public.e4_list_create_operations where actor_id=actor and operation_id=p_operation;
 if found then
   if prior.payload_hash<>fingerprint then raise exception 'Operation ID payload mismatch'; end if;
   return prior.result;
 end if;
 select coalesce(max(position),-1)+1 into position_now
 from public.shopping_lists where owner_id=actor and deleted_at is null;
 insert into public.shopping_lists(owner_id,name,kind,position,symbol)
 values(actor,btrim(p_name),p_kind,position_now,p_symbol) returning * into actual;
 result:=jsonb_build_object('operation_id',p_operation,'list_id',actual.id,'owner_id',actual.owner_id,
  'name',actual.name,'kind',actual.kind,'position',actual.position,'revision',actual.revision,'symbol',actual.symbol);
 insert into public.e4_list_create_operations(actor_id,operation_id,list_id,payload_hash,result)
 values(actor,p_operation,actual.id,fingerprint,result);
 return result;
end;
$$;
revoke all on function public.create_e4_list_symbol_v2(uuid,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.create_e4_list_symbol_v2(uuid,text,text,text) to authenticated;

-- One new metadata action, same order lock, revision, owner, and ledger.
-- Old rename/kind/reorder calls and hashes remain unchanged.
create function public.apply_e4_list_symbol_v2(p_operation uuid,p_list uuid,p_expected_revision bigint,p_symbol text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 actor uuid:=auth.uid();
 fingerprint text;
 prior public.e4_list_operations%rowtype;
 actual public.shopping_lists%rowtype;
 result jsonb;
begin
 if current_setting('transaction_isolation')<>'read committed' then
   raise exception 'Operation requires READ COMMITTED isolation' using errcode='0A000'; end if;
 perform shoppingapp_sync.require_protocol('v2');
 if p_operation is null or p_list is null or p_expected_revision is null or p_expected_revision<0
   or p_symbol is null or p_symbol not in ('🛒','🥬','🧹','🍎','🧴','🐾','🧰','🎁','🎒','🪴','💊')
 then raise exception 'Invalid list symbol mutation' using errcode='22023'; end if;
 perform pg_advisory_xact_lock(hashtextextended('e4-list-order:'||actor::text,0));
 fingerprint:=md5(jsonb_build_array('cloud-list-symbol-v1',p_list,p_expected_revision,p_symbol)::text);
 select * into prior from public.e4_list_operations where actor_id=actor and operation_id=p_operation;
 if found then
   if prior.payload_hash<>fingerprint or prior.list_id<>p_list then raise exception 'Operation ID payload mismatch'; end if;
   return prior.result;
 end if;
 select * into actual from public.shopping_lists
 where id=p_list and owner_id=actor and deleted_at is null for update;
 if not found then raise exception 'List unavailable'; end if;
 if exists(select from public.list_members where list_id=p_list and user_id<>actor)
 then raise exception 'Personal lists required' using errcode='42501'; end if;
 if actual.revision<>p_expected_revision then raise exception 'List revision conflict'; end if;
 update public.shopping_lists set symbol=p_symbol,revision=revision+1
 where id=p_list and owner_id=actor and deleted_at is null returning * into actual;
 if not found then raise exception 'List unavailable'; end if;
 result:=jsonb_build_object('operation_id',p_operation,'list_id',actual.id,'owner_id',actual.owner_id,
  'name',actual.name,'kind',actual.kind,'position',actual.position,'revision',actual.revision,'symbol',actual.symbol);
 insert into public.e4_list_operations(actor_id,operation_id,list_id,payload_hash,result)
 values(actor,p_operation,actual.id,fingerprint,result);
 return result;
end;
$$;
revoke all on function public.apply_e4_list_symbol_v2(uuid,uuid,bigint,text) from public,anon,authenticated,service_role;
grant execute on function public.apply_e4_list_symbol_v2(uuid,uuid,bigint,text) to authenticated;

-- New origin snapshots include the symbol; old marker bodies stay immutable.
create or replace function shoppingapp_sync.capture_list(p_list uuid)
returns shoppingapp_sync.origin language plpgsql set search_path='' as $$
declare
 actor uuid := auth.uid();
 locked_list public.shopping_lists;
 result shoppingapp_sync.origin;
 policy shoppingapp_sync.retention;
 body jsonb;
begin
 if current_setting('transaction_isolation') <> 'read committed' then
   raise exception 'Operation requires READ COMMITTED' using errcode='0A000';
 end if;
 if actor is null then raise exception 'Account unavailable' using errcode='42501'; end if;
 perform pg_advisory_xact_lock_shared(shoppingapp_deletion.lock_key(actor));
 if not shoppingapp_deletion.account_is_active() or not exists(select from auth.users where id=actor) then
   raise exception 'Account unavailable' using errcode='42501';
 end if;
 select * into strict policy from shoppingapp_sync.retention where singleton for share;
 select * into locked_list from public.shopping_lists
 where owner_id=actor and id=p_list and deleted_at is null for update;
 if not found then raise exception 'List unavailable' using errcode='42501'; end if;
 if exists(select from public.list_members where list_id=p_list and user_id<>actor)
 then raise exception 'Personal lists required' using errcode='42501'; end if;
 select jsonb_build_object('kind',locked_list.kind,'name',locked_list.name,'revision',locked_list.revision,'symbol',locked_list.symbol,
  'items',coalesce(jsonb_agg(jsonb_build_object('id',i.id,'version',i.version,'name',i.name,
     'purchased',i.purchased,'quantity',i.quantity,'unit',i.unit,'created_at',i.created_at) order by i.id),'[]'::jsonb))
 into body from public.shopping_items i where i.list_id=p_list and i.deleted_at is null;
 select * into result from shoppingapp_sync.origin where owner_id=actor and list_id=p_list
 and issued_at >= greatest(policy.complete_since,clock_timestamp()-make_interval(days=>policy.days))
 and snapshot=body order by issued_at desc limit 1;
 if not found then
   insert into shoppingapp_sync.origin(owner_id,list_id,snapshot,issued_at)
   values(actor,p_list,body,clock_timestamp()) returning * into result;
 end if;
 return result;
end;
$$;

do $$
declare signature text;
begin
 foreach signature in array array['public.create_e4_list_symbol_v2(uuid,text,text,text)',
   'public.apply_e4_list_symbol_v2(uuid,uuid,bigint,text)'] loop
   if not has_function_privilege('authenticated',signature,'execute')
      or has_function_privilege('anon',signature,'execute') or has_function_privilege('service_role',signature,'execute')
   then raise exception '057 RPC ACL mismatch: %',signature; end if;
 end loop;
 if has_column_privilege('authenticated','public.shopping_lists','symbol','UPDATE')
 or exists(select from public.shopping_lists where deleted_at is null and symbol is null)
 or not exists(select from pg_trigger where tgrelid='public.shopping_lists'::regclass and tgname='lists_updated' and tgenabled='O')
 then raise exception '057 postflight mismatch'; end if;
 perform shoppingapp_sync.assert_v2_catalog(true);
 perform shoppingapp_sync.assert_gc_collector();
end;
$$;
notify pgrst,'reload schema';
commit;
