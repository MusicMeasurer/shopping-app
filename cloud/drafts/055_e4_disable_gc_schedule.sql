-- Leave v2, the watermark and all stored evidence intact. Re-run the
-- checked installer after the defect is fixed and resumption is approved.
begin;
set local lock_timeout='500ms';
do $$
declare job_id bigint;
begin
 perform shoppingapp_sync.assert_gc_operator();
 perform pg_advisory_xact_lock(483155,1);
 if row_security_active('cron.job'::regclass) then raise exception 'Cron catalog is filtered'; end if;
 update shoppingapp_sync.evidence_gc_control set enabled=false where singleton;
 if not found then raise exception 'GC control row missing'; end if;
 select jobid into job_id from cron.job
 where jobname='shoppingapp-sync-evidence-gc' and username=current_user
   and database=current_database();
 if job_id is not null and not cron.unschedule(job_id) then raise exception 'Could not remove evidence GC job'; end if;
end;
$$;
commit;
