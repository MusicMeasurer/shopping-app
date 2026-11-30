-- Separately approved operation, only after device/queue readiness.
-- This transition is irreversible. It leaves GC disabled.
begin;
set local lock_timeout='5s';
do $$
declare signature text; expected_body text;
begin
 perform shoppingapp_sync.assert_gc_operator();
 perform 1 from shoppingapp_sync.protocol where singleton and phase='legacy' for update;
 if not found then raise exception 'Cutover requires legacy phase'; end if;
 perform shoppingapp_sync.assert_cutover_ready();
 perform shoppingapp_sync.assert_v2_catalog(false);
 perform shoppingapp_sync.assert_gc_collector();
 if not exists(select from shoppingapp_sync.evidence_gc_control where singleton and not enabled)
 then raise exception 'GC must be disabled before cutover'; end if;
 if not exists(select from pg_proc where oid='shoppingapp_sync.legacy_replay_phase()'::regprocedure
   and not prosecdef and proconfig=array['search_path=""']::text[]
   and md5(prosrc)='fb1bee67dfe564ecd4a454b373bd57e4')
 then raise exception 'Unexpected legacy replay phase helper'; end if;
 foreach signature in array array['public.complete_e4_list(uuid,uuid,bigint,text)',
 'public.merge_e4_personal_lists(uuid,uuid,uuid,bigint,bigint,jsonb)'] loop
   expected_body:=case when signature like 'public.complete%' then 'f2e06ee79070346732a90dd5b8f243ac'
     else '57f11fd58a5200855af01d311a7a6dad' end;
   if not exists(select from pg_proc p join pg_namespace n on n.nspname='shoppingapp_sync'
     where p.oid=to_regprocedure(signature) and p.proowner=n.nspowner and prosecdef
     and proconfig=array['search_path=""']::text[]
     and md5(prosrc)=expected_body)
   or not has_function_privilege('authenticated',signature,'execute')
   or has_function_privilege('anon',signature,'execute') or has_function_privilege('service_role',signature,'execute')
   then raise exception 'Legacy replay wrapper failed preflight: %',signature; end if;
 end loop;
 foreach signature in array shoppingapp_sync.reviewed_v2_endpoints() loop
   execute format('grant execute on function %s to authenticated',signature);
 end loop;
 update shoppingapp_sync.protocol set phase='v2' where singleton;
 perform shoppingapp_sync.assert_v2_catalog(true);
end;
$$;
notify pgrst,'reload schema';
commit;
