-- Operator script for a separately approved post-cutover action.
begin;
set local lock_timeout='500ms';
set local statement_timeout='5s';
do $$
declare
 job_command constant text:='SET lock_timeout = ''250ms''; SET statement_timeout = ''5s''; SELECT shoppingapp_sync.run_evidence_gc()';
begin
 perform shoppingapp_sync.assert_gc_operator();
 perform pg_advisory_xact_lock(483155,1);
 perform 1 from shoppingapp_sync.protocol where singleton and phase='v2' for share;
 if not found then raise exception 'Schedule requires v2'; end if;
 perform shoppingapp_sync.assert_v2_catalog(true);
 if current_setting('cron.database_name',true) is distinct from current_database()
 or coalesce(current_setting('cron.timezone',true),'') not in ('UTC','GMT','Etc/UTC','Etc/GMT')
 or current_setting('cron.use_background_workers',true) is distinct from 'off'
 or not exists(select from pg_extension where extname='pg_cron' and extversion='1.6.4')
 or row_security_active('cron.job'::regclass)
 or not has_function_privilege(current_user,'cron.schedule(text,text,text)','execute')
 or not has_function_privilege(current_user,'cron.unschedule(bigint)','execute')
 then raise exception 'Unexpected scheduler configuration'; end if;
 perform shoppingapp_sync.assert_gc_collector();
 if exists(select from unnest(array['anon','authenticated','service_role']) r
      where has_function_privilege(r,'shoppingapp_sync.run_evidence_gc()','execute'))
 or not exists(select from shoppingapp_sync.retention where singleton and days=90 and complete_since<=clock_timestamp())
 then raise exception 'Unexpected collector configuration'; end if;
 if exists(select from cron.job where jobname='shoppingapp-sync-evidence-gc'
   or regexp_replace(lower(replace(command,'"','')),'[[:space:]]','','g')
     ~ 'shoppingapp_sync\.(collect|run_evidence_gc)\(')
 then raise exception 'An evidence GC job already exists'; end if;
 update shoppingapp_sync.evidence_gc_control set enabled=true where singleton;
 if not found then raise exception 'GC control row missing'; end if;
 perform cron.schedule('shoppingapp-sync-evidence-gc','31 3 * * *',job_command);
end;
$$;
commit;
