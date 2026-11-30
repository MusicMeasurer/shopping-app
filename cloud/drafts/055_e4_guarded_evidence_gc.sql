-- Closed candidate. Installing the functions does not install a cron job.
begin;
create table shoppingapp_sync.evidence_gc_control (
 singleton boolean primary key default true check(singleton),
 enabled boolean not null default false
);
insert into shoppingapp_sync.evidence_gc_control default values;
alter table shoppingapp_sync.evidence_gc_control enable row level security;
revoke all on shoppingapp_sync.evidence_gc_control from public,anon,authenticated,service_role;

create function shoppingapp_sync.reviewed_v2_endpoints() returns text[]
language sql immutable set search_path='' as $$
 select array[
  'public.capture_e4_list_origin_v2(uuid)','public.capture_e4_merge_origins_v2(uuid,uuid)',
  'public.inspect_e4_list_intent_v2(uuid,uuid,uuid)','public.inspect_e4_list_receipt_v2(uuid,uuid,uuid)',
  'public.inspect_e4_removal_v2(uuid,uuid,uuid)','public.apply_e4_list_intent_v2(uuid,uuid,jsonb)',
  'public.cancel_e4_list_intent_v2(uuid,uuid,jsonb)',
  'public.resolve_e4_list_conflict_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)',
  'public.fence_e4_list_intent_v2(uuid,uuid,jsonb)',
  'public.add_e4_late_purchase_v2(uuid,uuid,uuid,text,boolean,numeric,text,timestamptz)'
 ];
$$;

create function shoppingapp_sync.assert_gc_operator() returns void
language plpgsql set search_path='' as $$
begin
 if current_user<>session_user
 or not exists(select from pg_namespace n join pg_roles r on r.oid=n.nspowner
   where n.nspname='shoppingapp_sync' and r.rolname=current_user and (r.rolsuper or r.rolbypassrls))
 then raise exception 'GC requires the sync schema owner with full visibility' using errcode='42501'; end if;
end;
$$;

create function shoppingapp_sync.assert_v2_catalog(opened boolean) returns void
language plpgsql set search_path='' as $$
declare owner_oid oid; signature text; f oid;
begin
 select nspowner into strict owner_oid from pg_namespace where nspname='shoppingapp_sync';
 if to_regclass('shoppingapp_sync.late_purchase_admission') is null
 or to_regprocedure('shoppingapp_sync.legacy_replay_phase()') is null
 then raise exception '053 and 054 are required' using errcode='55000'; end if;
 foreach signature in array shoppingapp_sync.reviewed_v2_endpoints() loop
   f:=to_regprocedure(signature);
   if not exists(select from pg_proc p where p.oid=f and p.proowner=owner_oid
        and p.prosecdef and p.proconfig=array['search_path=""']::text[])
   or has_function_privilege('authenticated',f,'execute') is distinct from opened
   or has_function_privilege('anon',f,'execute') or has_function_privilege('service_role',f,'execute')
   then raise exception 'Unexpected v2 RPC catalog or ACL: %',signature using errcode='55000'; end if;
 end loop;
end;
$$;

create function shoppingapp_sync.assert_gc_collector() returns void
language plpgsql set search_path='' as $$
begin
 if not exists(select from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where p.oid='shoppingapp_sync.collect()'::regprocedure and p.proowner=n.nspowner
    and not p.prosecdef and p.proconfig=array['search_path=""']::text[]
    and md5(p.prosrc)='1c35de3b344dc0ced98948aadb1cae6b')
 or exists(select from unnest(array['anon','authenticated','service_role']) r
    where has_schema_privilege(r,'shoppingapp_sync','usage')
    or has_function_privilege(r,'shoppingapp_sync.collect()','execute'))
 then raise exception 'Collector catalog or ACL mismatch' using errcode='55000'; end if;
end;
$$;

create function shoppingapp_sync.run_evidence_gc() returns text
language plpgsql set search_path='' as $$
begin
 perform shoppingapp_sync.assert_gc_operator();
 if not pg_try_advisory_xact_lock(483155,1) then return 'busy'; end if;
 if not exists(select from shoppingapp_sync.evidence_gc_control where singleton and enabled)
 then return 'disabled'; end if;
 begin
   perform 1 from shoppingapp_sync.protocol where singleton and phase='v2' for share nowait;
   if not found then raise exception 'GC requires v2' using errcode='55000'; end if;
   perform shoppingapp_sync.assert_v2_catalog(true);
   perform shoppingapp_sync.assert_gc_collector();
   perform 1 from shoppingapp_sync.retention where singleton and days=90
      and complete_since<=clock_timestamp() for update nowait;
   if not found then raise exception 'Unexpected retention boundary' using errcode='55000'; end if;
   perform shoppingapp_sync.collect();
 exception when lock_not_available then
   -- Roll back the entire collection, including its completeness watermark.
   return 'busy';
 end;
 return 'collected';
end;
$$;

revoke all on function shoppingapp_sync.reviewed_v2_endpoints(),shoppingapp_sync.assert_gc_operator(),
 shoppingapp_sync.assert_v2_catalog(boolean),shoppingapp_sync.assert_gc_collector(),shoppingapp_sync.run_evidence_gc()
 from public,anon,authenticated,service_role;
commit;
