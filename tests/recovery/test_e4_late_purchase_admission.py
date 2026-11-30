"""053: actual late purchase admission in disposable PostgreSQL."""
import json
import os
import uuid
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from test_e4_sync_intent_concurrency import sql, wait_for

TABLE="shoppingapp_sync.late_purchase_admission"


def actor(owner, query):
    return sql(f"DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{owner}',false); END $$; {query}")


def request(list_id, name="Milk", purchased=True):
    op,item=str(uuid.uuid4()),str(uuid.uuid4())
    args=f"'{op}','{list_id}','{item}','{name}',{str(purchased).lower()},null,null,'2026-01-01Z'"
    return op,item,args


def call(owner, req):
    return json.loads(actor(owner, f"SELECT public.add_e4_late_purchase_v2({req[2]});"))


def status():
    value=json.loads(sql("SELECT shoppingapp_sync.late_purchase_capacity_status();"))
    assert value["actual_count"]==value["used_count"],value
    return value


def no_effect(owner, req):
    op,item,_=req
    assert sql(f"SELECT count(*) FROM public.shopping_items WHERE id='{item}';")=="0"
    for table,key in (("public.item_operations","actor_id"),("public.e4_list_operations","actor_id"),
                      ("shoppingapp_sync.late_purchase_receipt","owner_id")):
        assert sql(f"SELECT count(*) FROM {table} WHERE {key}='{owner}' AND operation_id='{op}';")=="0",table
    assert sql(f"SELECT count(*) FROM shoppingapp_sync.item_effect WHERE owner_id='{owner}' AND effect_operation_id='{op}';")=="0"


def denied(owner, req, reason):
    assert actor(owner, f"""DO $$ BEGIN PERFORM public.add_e4_late_purchase_v2({req[2]});
      RAISE EXCEPTION 'unexpected success'; EXCEPTION WHEN SQLSTATE '54000' THEN
      IF sqlerrm<>'{reason}' THEN RAISE; END IF; END $$; SELECT 'blocked';""")=="blocked"
    no_effect(owner,req)


def race(a, first, b, second, reason):
    def run(owner, req, app, hold):
        expression=f"SELECT public.add_e4_late_purchase_v2({req[2]})->>'outcome';"
        if not hold:
            expression=f"""DO $$ BEGIN PERFORM public.add_e4_late_purchase_v2({req[2]});
              RAISE EXCEPTION 'unexpected success'; EXCEPTION WHEN SQLSTATE '54000' THEN
              IF sqlerrm<>'{reason}' THEN RAISE; END IF; END $$; SELECT 'blocked';"""
        return sql(f"""SET statement_timeout='10s'; BEGIN;
          DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{owner}',true); END $$;
          {expression} {"SELECT pg_sleep(2.5);" if hold else ""} COMMIT;""",app).splitlines()[0]
    with ThreadPoolExecutor(max_workers=2) as pool:
        x=pool.submit(run,a,first,"late053-holder",True)
        wait_for("late053-holder","wait_event='PgSleep'")
        y=pool.submit(run,b,second,"late053-contender",False)
        wait_for("late053-contender","wait_event_type='Lock'")
        assert (x.result(),y.result())==("equivalent","blocked")
    no_effect(b,second)


def verify_late_admission(fixture):
    if os.environ.get("PGHOST") not in {"localhost","127.0.0.1"} or os.environ.get("PGDATABASE")!="shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    owners=[str(uuid.uuid4()) for _ in range(3)]
    a,b,c=owners
    for owner in owners:
        sql(f"INSERT INTO auth.users(id) VALUES ('{owner}');")
    initial=int(sql("SELECT count(*) FROM shoppingapp_sync.late_purchase_receipt;"))
    try:
        l=fixture("053 A",owner=a)[0]
        l2=fixture("053 A second",owner=a)[0]
        lb=fixture("053 B",owner=b)[0]
        lc=fixture("053 C",owner=c)[0]
        first=request(l)
        proof=call(a,first)
        assert proof["outcome"]=="equivalent"
        sql(Path("cloud/drafts/053_e4_late_purchase_admission.sql").read_text())
        info=status()
        assert info["used_count"]==initial+1
        assert [info[k] for k in ("total_limit","owner_limit","day_limit")]==[8000,500,100]
        for role in ("anon","authenticated","service_role"):
            assert sql(f"SELECT has_table_privilege('{role}','{TABLE}','select,insert,update,delete,truncate');")=="f"
            for fn in ("admit_new_late_purchase()","release_late_purchase_capacity()","late_purchase_capacity_status()"):
                assert sql(f"SELECT has_function_privilege('{role}','shoppingapp_sync.{fn}','execute');")=="f"
        sql("SELECT shoppingapp_sync.assert_cutover_ready();")
        sql(f"UPDATE {TABLE} SET total_limit={initial+10},owner_limit=3,day_limit=2;")
        second=request(l)
        third=request(l2,"New purchase",False)
        race(a,second,a,third,"Late purchase account rate exhausted")
        assert status()["used_count"]==initial+2
        assert call(a,first)==proof
        # A refused actual add must not change list revision or feed/ledger.
        revision=sql(f"SELECT revision FROM public.shopping_lists WHERE id='{l2}';")
        denied(a,third,"Late purchase account rate exhausted")
        assert sql(f"SELECT revision FROM public.shopping_lists WHERE id='{l2}';")==revision
        sql(f"UPDATE shoppingapp_sync.late_purchase_receipt SET recorded_at=clock_timestamp()-interval '25 hours' WHERE owner_id='{a}';")
        assert call(a,third)["outcome"]=="added"
        assert status()["used_count"]==initial+3
        denied(a,request(l),"Late purchase account capacity exhausted")
        assert call(a,first)==proof
        # Different accounts race for a single remaining global slot.
        sql(f"UPDATE {TABLE} SET total_limit={initial+4};")
        br,cr=request(lb),request(lc)
        race(b,br,c,cr,"Late purchase global capacity exhausted")
        assert status()["used_count"]==initial+4
        denied(c,cr,"Late purchase global capacity exhausted")
        assert call(a,first)==proof
        sql("SELECT shoppingapp_sync.collect();")
        assert call(a,first)==proof and status()["used_count"]==initial+4
        sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{a}'); SELECT shoppingapp_deletion.finish_one();")
        assert status()["used_count"]==initial+1
        assert call(c,cr)["outcome"]=="equivalent"
        assert status()["used_count"]==initial+2
        rollback=request(lc,"Rollback purchase",False)
        sql(f"""BEGIN; DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{c}',true); END $$;
          SELECT public.add_e4_late_purchase_v2({rollback[2]}); ROLLBACK;""")
        no_effect(c,rollback)
        assert status()["used_count"]==initial+2
        print("053_LATE_ADMISSION seed/ACL/owner+global races/rate reset/added rollback/replay/GC/deletion verified",flush=True)
    finally:
        for owner in owners:
            if sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';")=="1":
                sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{owner}'); SELECT shoppingapp_deletion.finish_one();")
        if sql("SELECT to_regclass('shoppingapp_sync.late_purchase_admission') IS NOT NULL;")=="t":
            assert status()["used_count"]==initial
            sql(f"UPDATE {TABLE} SET total_limit=8000,owner_limit=500,day_limit=100;")
