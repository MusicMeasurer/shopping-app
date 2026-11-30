-- READ ONLY. Operator preflight for the separately authorised v2 GC schedule.
-- A true result is NOT cutover approval, proof of drained clients, or a scheduler test.
-- Run on the selected lab only. Missing objects/errors are failures, not permission to proceed.
-- The live collector must match 049 (which supersedes the body in 048).
with context as (
  select
    (select phase from shoppingapp_sync.protocol where singleton) as phase,
    current_user::text as scheduler,
    session_user::text as session_actor,
    current_setting('cron.timezone',true) as timezone,
    current_setting('cron.database_name',true) as cron_database,
    current_database()::text as database,
    (select extversion from pg_extension where extname='pg_cron') as cron_version,
    (select nspowner from pg_namespace where nspname='shoppingapp_sync') as sync_owner,
    to_regprocedure('shoppingapp_sync.collect()') as collector,
    to_regprocedure('cron.schedule(text,text,text)') as schedule_rpc
), expected_v2(signature) as (values
    ('public.capture_e4_list_origin_v2(uuid)'),
    ('public.capture_e4_merge_origins_v2(uuid,uuid)'),
    ('public.inspect_e4_list_intent_v2(uuid,uuid,uuid)'),
    ('public.inspect_e4_list_receipt_v2(uuid,uuid,uuid)'),
    ('public.inspect_e4_removal_v2(uuid,uuid,uuid)'),
    ('public.apply_e4_list_intent_v2(uuid,uuid,jsonb)'),
    ('public.cancel_e4_list_intent_v2(uuid,uuid,jsonb)'),
    ('public.resolve_e4_list_conflict_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)'),
    ('public.fence_e4_list_intent_v2(uuid,uuid,jsonb)'),
    ('public.add_e4_late_purchase_v2(uuid,uuid,uuid,text,boolean,numeric,text,timestamptz)')
), checks(name,ok) as (
  select 'phase_v2', phase='v2' from context
  union all select '053_054_objects_present',
    to_regclass('shoppingapp_sync.late_purchase_admission') is not null
    and to_regprocedure('shoppingapp_sync.legacy_replay_phase()') is not null
  union all select 'collector_049_body_and_security',
    exists(select from pg_proc p where p.oid=c.collector and p.proowner=c.sync_owner
      and md5(p.prosrc)='1c35de3b344dc0ced98948aadb1cae6b'
      and not p.prosecdef and p.proconfig=array['search_path=""']::text[])
    from context c
  union all select 'collector_closed_to_client_roles',
    not exists(select from unnest(array['anon','authenticated','service_role']) r
      where coalesce(has_function_privilege(r,c.collector,'execute'),true)
         or coalesce(has_schema_privilege(r,'shoppingapp_sync','usage'),true))
    from context c
  union all select 'trusted_scheduler_and_catalog_visibility',
    c.scheduler=c.session_actor and c.scheduler=pg_get_userbyid(c.sync_owner)
    and exists(select from pg_roles where rolname=c.scheduler and (rolsuper or rolbypassrls))
    and not row_security_active('cron.job'::regclass)
    and has_table_privilege(c.scheduler,'cron.job','select')
    and has_function_privilege(c.scheduler,c.collector,'execute')
    from context c
  union all select 'cron_available_in_target_database',
    cron_version is not null and cron_database=database and timezone in ('UTC','GMT','Etc/UTC','Etc/GMT')
    and schedule_rpc is not null and has_function_privilege(scheduler,schedule_rpc,'execute')
    from context
  union all select 'no_existing_gc_job_or_direct_collector_command',
    not exists(select from cron.job
      where jobname='shoppingapp-sync-evidence-gc'
        or position('shoppingapp_sync.collect' in regexp_replace(lower(replace(command,'"','')),'[[:space:]]','','g'))>0)
  union all select 'v2_authenticated_rpc_acl',
    not exists(select from expected_v2 e
      left join pg_proc p on p.oid=to_regprocedure(e.signature)
      where p.oid is null or p.proowner is distinct from c.sync_owner
        or not p.prosecdef or p.proconfig is distinct from array['search_path=""']::text[]
        or not has_function_privilege('authenticated',p.oid,'execute')
        or has_function_privilege('anon',p.oid,'execute')
        or has_function_privilege('service_role',p.oid,'execute'))
    from context c
)
select jsonb_build_object(
  'phase', (select phase from context),
  'scheduler', (select scheduler from context),
  'cron_timezone', (select timezone from context),
  'cron_version', (select cron_version from context),
  'schedule_utc', '31 3 * * *',
  'schedule_preconditions_met', coalesce(bool_and(ok is true),false),
  'checks', jsonb_object_agg(name,ok is true),
  'blockers', coalesce(jsonb_agg(name order by name) filter(where ok is not true),'[]'::jsonb)
) as schedule_preflight from checks;
