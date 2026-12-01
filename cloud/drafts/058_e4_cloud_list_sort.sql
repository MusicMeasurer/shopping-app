-- 058 candidate: independent cloud item-sort preference (5.1-B2).
-- Disposable PostgreSQL only until separate 5.1-D authorization.
begin;
set local lock_timeout='5s';

do $$
begin
  perform shoppingapp_sync.assert_gc_operator();
  perform 1 from shoppingapp_sync.protocol where singleton and phase='v2' for update;
  if not found then raise exception '058 requires v2'; end if;
  perform shoppingapp_sync.assert_v2_catalog(true);
  perform shoppingapp_sync.assert_gc_collector();
  if not exists(select from shoppingapp_sync.evidence_gc_control where singleton and not enabled)
     or exists(select from shoppingapp_sync.execution_context)
     or to_regprocedure('public.apply_e4_list_symbol_v2(uuid,uuid,bigint,text)') is null
  then raise exception '058 requires 057, released execution contexts and GC disabled'; end if;
  if has_table_privilege('authenticated','public.shopping_lists','UPDATE')
     or not exists(select from pg_trigger where tgrelid='public.shopping_lists'::regclass
       and tgname='lists_updated' and tgenabled='O'
       and tgfoid='public.set_updated_at()'::regprocedure and not tgisinternal)
  then raise exception 'Unexpected list ACL or timestamp trigger'; end if;
end;
$$;

-- A preference is not part of list identity, equivalence, or intent evidence.
-- Additive defaults: no rewrite of origins, receipts, old queues or revisions.
alter table public.shopping_lists
  add column sort_mode text not null default 'recent'
    check (sort_mode in ('recent','name-asc','name-desc','quantity-asc','quantity-desc')),
  add column sort_revision bigint not null default 0
    check (sort_revision between 0 and 9007199254740991);

-- The old INSERT path cannot choose a fake revision. A different owner
-- gets a fresh preference. A pure sort update keeps the existing semantic
-- timestamp; this trigger follows lists_updated alphabetically.
create function shoppingapp_sync.normalize_list_sort_preference()
returns trigger language plpgsql set search_path='' as $$
begin
  if tg_op='INSERT' then
    new.sort_mode:='recent';
    new.sort_revision:=0;
  elsif new.owner_id is distinct from old.owner_id then
    new.sort_mode:='recent';
    new.sort_revision:=0;
  elsif new.sort_revision is distinct from old.sort_revision
    and (to_jsonb(new)-'sort_mode'-'sort_revision'-'updated_at') =
        (to_jsonb(old)-'sort_mode'-'sort_revision'-'updated_at') then
    new.updated_at:=old.updated_at;
  end if;
  return new;
end;
$$;
revoke all on function shoppingapp_sync.normalize_list_sort_preference() from public,anon,authenticated,service_role;
create trigger zz_normalize_list_sort_preference before insert or update on public.shopping_lists
for each row execute function shoppingapp_sync.normalize_list_sort_preference();

-- Last distinct accepted server write wins; no device clocks.
-- Existing immutable operation ledger makes retries idempotent.
create function public.apply_e4_list_sort_v2(p_operation uuid,p_list uuid,p_sort_mode text)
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
  if actor is null then raise exception 'Account unavailable' using errcode='42501'; end if;
  if p_operation is null or p_list is null or p_sort_mode is null
    or p_sort_mode not in ('recent','name-asc','name-desc','quantity-asc','quantity-desc')
  then raise exception 'Invalid list sort preference' using errcode='22023'; end if;
  perform pg_advisory_xact_lock_shared(shoppingapp_deletion.lock_key(actor));
  if not shoppingapp_deletion.account_is_active() or not exists(select from auth.users where id=actor)
  then raise exception 'Account unavailable' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended('e4-list-order:'||actor::text,0));
  fingerprint:=md5(jsonb_build_array('cloud-list-sort-v1',p_list,p_sort_mode)::text);
  select * into prior from public.e4_list_operations where actor_id=actor and operation_id=p_operation;
  if found then
    if prior.payload_hash<>fingerprint or prior.list_id<>p_list
      then raise exception 'Operation ID payload mismatch'; end if;
    return prior.result;
  end if;
  select * into actual from public.shopping_lists
    where id=p_list and owner_id=actor and deleted_at is null for update;
  if not found then raise exception 'List unavailable'; end if;
  if exists(select from public.list_members where list_id=p_list and user_id<>actor)
    then raise exception 'Personal lists required' using errcode='42501'; end if;
  if actual.sort_mode is distinct from p_sort_mode then
    update public.shopping_lists set sort_mode=p_sort_mode,sort_revision=sort_revision+1
      where id=p_list and owner_id=actor and deleted_at is null returning * into actual;
    if not found then raise exception 'List unavailable'; end if;
  end if;
  result:=jsonb_build_object('operation_id',p_operation,'list_id',actual.id,'owner_id',actor,
    'sort_mode',actual.sort_mode,'sort_revision',actual.sort_revision);
  insert into public.e4_list_operations(actor_id,operation_id,list_id,payload_hash,result)
    values(actor,p_operation,p_list,fingerprint,result);
  return result;
end;
$$;
revoke all on function public.apply_e4_list_sort_v2(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.apply_e4_list_sort_v2(uuid,uuid,text) to authenticated;

do $$
begin
  if not has_function_privilege('authenticated','public.apply_e4_list_sort_v2(uuid,uuid,text)','execute')
     or has_function_privilege('anon','public.apply_e4_list_sort_v2(uuid,uuid,text)','execute')
     or has_function_privilege('service_role','public.apply_e4_list_sort_v2(uuid,uuid,text)','execute')
     or has_column_privilege('authenticated','public.shopping_lists','sort_mode','UPDATE')
     or has_column_privilege('authenticated','public.shopping_lists','sort_revision','UPDATE')
  then raise exception '058 RPC ACL mismatch'; end if;
  perform shoppingapp_sync.assert_v2_catalog(true);
  perform shoppingapp_sync.assert_gc_collector();
end;
$$;
notify pgrst,'reload schema';
commit;
