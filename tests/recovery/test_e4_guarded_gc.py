"""055 guard and operator transition tests for the disposable recovery database."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import perf_counter
from uuid import uuid4

from test_e4_sync_intent_concurrency import sql, wait_for


def draft(name):
    return Path(f"cloud/drafts/{name}.sql").read_text()


def body(name):
    text = draft(name)
    return text.split("begin;", 1)[1].rsplit("commit;", 1)[0]


def rehearse_cutover():
    # Keep the older capacity fixtures on their original schema for later tests.
    assert sql(f"""BEGIN;
      {body('053_e4_late_purchase_admission')}
      {body('055_e4_guarded_evidence_gc')}
      {body('055_e4_activate_v2')}
      SELECT phase FROM shoppingapp_sync.protocol;
      SELECT shoppingapp_sync.run_evidence_gc();
      ROLLBACK;""").splitlines()[-2:] == ["v2", "disabled"]
    assert sql("SELECT phase FROM shoppingapp_sync.protocol;") == "legacy"
    print("055_CUTOVER exact SQL applied atomically then rolled back in disposable fixture", flush=True)


def verify_guarded_gc():
    sql(draft("055_e4_guarded_evidence_gc"))
    assert sql("SELECT shoppingapp_sync.run_evidence_gc()") == "disabled"
    assert sql("""SELECT count(*) FROM unnest(array['anon','authenticated','service_role']) r
       WHERE has_function_privilege(r,'shoppingapp_sync.run_evidence_gc()','execute')""") == "0"
    sql("""DO $$ DECLARE signature text; BEGIN
      FOREACH signature IN ARRAY shoppingapp_sync.reviewed_v2_endpoints() LOOP
        EXECUTE format('grant execute on function %s to authenticated',signature);
      END LOOP; END $$;
      UPDATE shoppingapp_sync.evidence_gc_control SET enabled=true;""")

    for held in ("SELECT pg_advisory_xact_lock(483155,1);",
                 "SELECT 1 FROM shoppingapp_sync.retention FOR SHARE;"):
        with ThreadPoolExecutor(max_workers=1) as pool:
            worker = pool.submit(sql, f"BEGIN; {held} SELECT pg_sleep(1.7); COMMIT;", "gc055-holder")
            wait_for("gc055-holder", "wait_event='PgSleep'")
            assert sql("SELECT shoppingapp_sync.run_evidence_gc()") == "busy"
            worker.result()

    owner,marker,pending,terminal=map(str,(uuid4(),uuid4(),uuid4(),uuid4()))
    sql("UPDATE shoppingapp_sync.retention SET complete_since=clock_timestamp()-interval '120 days'")
    sql(f"""INSERT INTO auth.users(id) VALUES ('{owner}');
      INSERT INTO shoppingapp_sync.origin(owner_id,marker,list_id,snapshot,issued_at) VALUES
        ('{owner}','{marker}',gen_random_uuid(),'{{}}',clock_timestamp()-interval '91 days'),
        ('{owner}','{pending}',gen_random_uuid(),'{{}}',clock_timestamp()-interval '91 days');
      INSERT INTO shoppingapp_sync.intent(owner_id,operation_id,marker,payload,state,terminal_at) VALUES
        ('{owner}','{terminal}','{marker}','{{}}','cancelled',clock_timestamp()-interval '91 days'),
        ('{owner}','{pending}','{pending}','{{}}','pending',null);
      INSERT INTO shoppingapp_sync.origin(owner_id,list_id,snapshot,issued_at)
        SELECT '{owner}',gen_random_uuid(),'{{}}',clock_timestamp()-interval '91 days' FROM generate_series(1,1000);
      INSERT INTO shoppingapp_sync.origin(owner_id,list_id,snapshot,issued_at)
        VALUES ('{owner}',gen_random_uuid(),'{{}}',clock_timestamp()-interval '89 days');""")
    # Account deletion keeps its own lock order. If it has an uncommitted
    # cascade, the collector must roll back rather than advance its watermark.
    watermark=sql("SELECT complete_since FROM shoppingapp_sync.retention")
    with ThreadPoolExecutor(max_workers=1) as pool:
        deletion=pool.submit(sql,f"""BEGIN; INSERT INTO shoppingapp_deletion.tombstones(account_id)
          VALUES ('{owner}'); SELECT shoppingapp_deletion.finish_one(); SELECT pg_sleep(1.7); ROLLBACK;""","gc055-account")
        wait_for("gc055-account","wait_event='PgSleep'")
        assert sql("SET lock_timeout='250ms'; SELECT shoppingapp_sync.run_evidence_gc()")=="busy"
        assert sql("SELECT complete_since FROM shoppingapp_sync.retention")==watermark
        deletion.result()

    counts = """SELECT count(*) FROM shoppingapp_sync.intent_fence;
      SELECT count(*) FROM shoppingapp_sync.late_purchase_receipt;
      SELECT count(*) FROM public.e4_archive_completions;
      SELECT count(*) FROM shoppingapp_sync.intent WHERE terminal_at IS NULL
        AND NOT EXISTS (SELECT FROM shoppingapp_sync.intent_fence f
          WHERE (f.owner_id,f.operation_id)=(intent.owner_id,intent.operation_id));"""
    before = sql(counts)
    wal_start=sql("SELECT pg_current_wal_insert_lsn()")
    start = perf_counter()
    assert sql("SET lock_timeout='250ms'; SELECT shoppingapp_sync.run_evidence_gc()") == "collected"
    elapsed = (perf_counter()-start)*1000
    wal=sql(f"SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),'{wal_start}')")
    assert sql(counts) == before
    assert sql(f"SELECT count(*) FROM shoppingapp_sync.origin WHERE owner_id='{owner}'")=="2"
    assert sql(f"SELECT operation_id FROM shoppingapp_sync.intent WHERE owner_id='{owner}'")==pending
    sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{owner}'); SELECT shoppingapp_deletion.finish_one();")
    sql("UPDATE shoppingapp_sync.evidence_gc_control SET enabled=false;")
    assert sql("SELECT shoppingapp_sync.run_evidence_gc()") == "disabled"
    print(f"055_GC ACL, busy, permanent witnesses, unfinished intents, archive and disable verified; fixture=1000 expired origins; WAL={wal}B; wall={elapsed:.1f}ms", flush=True)
