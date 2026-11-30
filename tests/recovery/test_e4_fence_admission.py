"""A5 admission of permanent fences on the disposable database only."""
import json
import os
import uuid
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from test_e4_sync_intent_concurrency import sql, wait_for

TABLE = "shoppingapp_sync.fence_admission"


def actor(owner, query):
    return sql(f"DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{owner}',false); END $$; {query}")


def request(owner, origin):
    list_id, _, marker, expected = origin
    nonce = str(uuid.uuid4())
    op = sql(f"SELECT shoppingapp_sync.operation_key('{owner}','{marker}','{nonce}');")
    body = {"nonce": nonce, "source": {"list_id": list_id, "marker": marker},
            "mode": "all_purchased", "expected": {"source": expected}, "item_dependencies": {}}
    quoted = json.dumps(body).replace("'", "''")
    args = f"'{marker}','{op}','{quoted}'::jsonb"
    return op, args


def fence(owner, req):
    return json.loads(actor(owner, f"SELECT public.fence_e4_list_intent_v2({req[1]});"))


def denied(owner, req, reason):
    try:
        fence(owner, req)
    except AssertionError as error:
        assert reason in str(error), str(error)
    else:
        raise AssertionError("Expected quota denial")


def status():
    value = json.loads(sql("SELECT shoppingapp_sync.fence_capacity_status();"))
    assert value["used_count"] == value["actual_count"], value
    return value


def old_intent(owner, fixture):
    origin = fixture("verified recovery " + str(uuid.uuid4()), owner=owner)
    req = request(owner, origin)
    assert actor(owner, f"SELECT (shoppingapp_sync.lock_scoped_intent({req[1]})).state;") == "pending"
    sql(f"UPDATE shoppingapp_sync.origin SET issued_at=clock_timestamp()-interval '91 days' WHERE marker='{origin[2]}';")
    return req


def partial_intent(owner, fixture):
    origin = fixture("partial verified recovery", owner=owner)
    list_id, archived, _, _ = origin
    disputed = str(uuid.uuid4())
    marker, snapshot = actor(owner, f"""
      UPDATE public.shopping_lists SET kind='oneoff' WHERE id='{list_id}';
      DO $$ BEGIN PERFORM public.apply_item_change(gen_random_uuid(),'{list_id}','add','{disputed}','Tea',true,null); END $$;
      WITH s AS (SELECT shoppingapp_sync.capture_list('{list_id}') AS o)
      SELECT (o).marker,(o).snapshot FROM s;
    """).split("|", 1)
    original = json.loads(snapshot)
    expected = {"name": original["name"], "kind": original["kind"], "items": {
        x["id"]: {k: v for k, v in x.items() if k not in {"id", "created_at"}} for x in original["items"]
    }}
    req = request(owner, (list_id, archived, marker, expected))
    actor(owner, f"SELECT public.apply_e4_item_change(gen_random_uuid(),'{list_id}','update','{disputed}','Tea',true,1,2,'l');")
    receipt = json.loads(actor(owner, f"SELECT public.apply_e4_list_intent_v2({req[1]});"))
    assert receipt["state"] == "partial"
    sql(f"UPDATE shoppingapp_sync.origin SET issued_at=clock_timestamp()-interval '91 days' WHERE marker='{marker}';")
    return req, receipt, archived, disputed


def race_limit(first_owner, first, second_owner, second, reason):
    # Separate lists/operation locks: the capacity row is the only shared
    # exclusive lock on the new fence path, even for one account.
    def run(owner, req, app, hold):
        expression = f"SELECT public.fence_e4_list_intent_v2({req[1]})->>'status';"
        if not hold:
            expression = f"""DO $$ BEGIN PERFORM public.fence_e4_list_intent_v2({req[1]});
              RAISE EXCEPTION 'unexpected success'; EXCEPTION WHEN SQLSTATE '54000' THEN
              IF sqlerrm<>'{reason}' THEN RAISE; END IF; END $$; SELECT 'blocked';"""
        return sql(f"""SET statement_timeout='10s'; BEGIN;
          DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{owner}',true); END $$;
          {expression} {"SELECT pg_sleep(2.5);" if hold else ""} COMMIT;""", app).splitlines()[0]

    with ThreadPoolExecutor(max_workers=2) as pool:
        a = pool.submit(run, first_owner, first, "A5-holder", True)
        wait_for("A5-holder", "wait_event='PgSleep'")
        b = pool.submit(run, second_owner, second, "A5-contender", False)
        wait_for("A5-contender", "wait_event_type='Lock'")
        assert (a.result(), b.result()) == ("fenced", "blocked")


def delete_owner(owner):
    sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{owner}'); SELECT shoppingapp_deletion.finish_one();")
    assert sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';") == "0"
    assert sql(f"SELECT count(*) FROM shoppingapp_sync.intent_fence WHERE owner_id='{owner}';") == "0"


def verify_fence_admission(fixture):
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    owners = [str(uuid.uuid4()) for _ in range(3)]
    a, b, c = owners
    for owner in owners:
        sql(f"INSERT INTO auth.users(id) VALUES ('{owner}');")
    initial = int(sql("SELECT count(*) FROM shoppingapp_sync.intent_fence;"))
    try:
        origin = fixture("ordinary fence", owner=a)
        first = request(a, origin)
        proof = fence(a, first)
        assert proof["status"] == "fenced"
        # Preexisting proofs survive migration and initialize the counter.
        sql(Path("cloud/drafts/052_e4_fence_admission.sql").read_text())
        info = status()
        assert info["used_count"] == initial + 1
        assert [info[k] for k in ("total_regular", "total_limit", "owner_regular", "owner_limit", "day_regular", "day_limit")] == [7000,8000,200,250,20,25]
        for role in ("anon", "authenticated", "service_role"):
            assert sql(f"SELECT has_table_privilege('{role}','{TABLE}','select,insert,update,delete,truncate');") == "f"
            for fn in ("admit_new_fence()", "release_fence_capacity()", "fence_capacity_status()"):
                assert sql(f"SELECT has_function_privilege('{role}','shoppingapp_sync.{fn}','execute');") == "f"
            assert sql(f"SELECT has_function_privilege('{role}','public.fence_e4_list_intent_v2(uuid,uuid,jsonb)','execute');") == "f"
        sql("SELECT shoppingapp_sync.assert_cutover_ready();")
        # Small test-only thresholds exercise every boundary without load.
        sql(f"UPDATE {TABLE} SET total_regular={initial+100},total_limit={initial+110},owner_regular=3,owner_limit=4,day_regular=2,day_limit=3;")
        second = request(a, origin)
        third_origin = fixture("second ordinary scope", owner=a)
        third = request(a, third_origin)
        race_limit(a, second, a, third, "Fence account rate exhausted")
        denied(a, third, "Fence account rate exhausted")
        assert status()["used_count"] == initial + 2
        assert fence(a, first) == proof
        # A real retained nonterminal intent may use reserved capacity.
        retained = old_intent(a, fixture)
        retained_proof = fence(a, retained)
        assert retained_proof["status"] == "fenced" and retained_proof["receipt"]["state"] == "pending"
        denied(a, old_intent(a, fixture), "Fence account rate exhausted")
        sql(f"UPDATE shoppingapp_sync.intent_fence SET fenced_at=clock_timestamp()-interval '25 hours' WHERE owner_id='{a}' AND operation_id IN ('{first[0]}','{second[0]}');")
        # Rolling rate resets; regular lifetime cap still preserves reserve.
        denied(a, third, "Fence account capacity exhausted")
        retained2, partial, archived, disputed = partial_intent(a, fixture)
        partial_proof = fence(a, retained2)
        assert partial_proof["status"] == "fenced" and partial_proof["receipt"] == partial
        assert sql(f"SELECT count(*) FROM public.e4_archive_items WHERE source_item_id='{archived}';") == "1"
        assert sql(f"SELECT count(*) FROM public.e4_archive_items WHERE source_item_id='{disputed}';") == "0"
        denied(a, old_intent(a, fixture), "Fence account capacity exhausted")
        assert status()["used_count"] == initial + 4
        assert status()["warning"] is True
        # Known terminal receipt and immutable replay never need a new row.
        terminal_origin = fixture("terminal receipt", owner=a)
        terminal = request(a, terminal_origin)
        receipt = json.loads(actor(a, f"SELECT public.apply_e4_list_intent_v2({terminal[1]});"))
        assert receipt["state"] == "done"
        assert fence(a, terminal) == {"status": "receipt", "receipt": receipt}
        assert fence(a, retained) == retained_proof
        denied(b, first, "Invalid fence identity")
        try:
            actor(a, f"SELECT public.apply_e4_list_intent_v2({first[1]});")
        except AssertionError as error:
            assert "List intent is permanently fenced" in str(error), str(error)
        else:
            raise AssertionError("Previously fenced operation became executable")
        assert sql(f"SELECT count(*) FROM public.shopping_items WHERE id='{origin[1]}' AND deleted_at IS NULL;") == "1"
        assert sql(f"SELECT count(*) FROM public.e4_archive_items WHERE source_item_id='{origin[1]}';") == "0"

        # Competing owners cannot overrun global regular capacity. A
        # verified old intent uses the last reserved slot, not an arbitrary key.
        bo = fixture("global B", owner=b)
        co = fixture("global C", owner=c)
        br, cr = request(b, bo), request(c, co)
        sql(f"UPDATE {TABLE} SET total_regular={initial+5},total_limit={initial+6};")
        race_limit(b, br, c, cr, "Fence global capacity exhausted")
        assert status()["used_count"] == initial + 5
        denied(c, cr, "Fence global capacity exhausted")
        reserved = old_intent(c, fixture)
        assert fence(c, reserved)["status"] == "fenced"
        denied(b, old_intent(b, fixture), "Fence global capacity exhausted")
        assert status()["used_count"] == initial + 6
        assert fence(c, reserved)["status"] == "fenced"
        # GC keeps fences and does not decrement counters.
        sql("SELECT shoppingapp_sync.collect();")
        assert status()["used_count"] == initial + 6
        assert fence(a, retained)["status"] == "fenced"
        assert fence(a, retained2)["receipt"] == partial
        assert sql(f"SELECT count(*) FROM public.e4_archive_items WHERE source_item_id='{archived}';") == "1"
        delete_owner(a)
        assert status()["used_count"] == initial + 2
        assert fence(b, br)["status"] == "fenced"
        # The exact rejected key can be retried after capacity is available.
        assert fence(c, cr)["status"] == "fenced"
        assert status()["used_count"] == initial + 3
        # The rolling time limit alone must recover for the exact key.
        retry_rate = request(c, co)
        denied(c, retry_rate, "Fence account rate exhausted")
        sql(f"UPDATE shoppingapp_sync.intent_fence SET fenced_at=clock_timestamp()-interval '25 hours' WHERE owner_id='{c}';")
        assert fence(c, retry_rate)["status"] == "fenced"
        assert status()["used_count"] == initial + 4
        # A failed transaction cannot leak a capacity slot.
        rollback = request(b, bo)
        sql(f"""BEGIN; DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{b}',true); END $$;
          SELECT public.fence_e4_list_intent_v2({rollback[1]}); ROLLBACK;""")
        assert status()["used_count"] == initial + 4
        assert sql(f"SELECT count(*) FROM shoppingapp_sync.intent_fence WHERE operation_id='{rollback[0]}';") == "0"
        print("A5_FENCE_ADMISSION preexisting/ACL/rate/reset/account/reserve/partial/owner+global races/replay/GC/deletion/rollback verified", flush=True)
    finally:
        for owner in owners:
            if sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';") == "1":
                delete_owner(owner)
        # Do not mask an installation failure with a missing status function.
        if sql("SELECT to_regclass('shoppingapp_sync.fence_admission') IS NOT NULL;") == "t":
            assert status()["used_count"] == initial
            sql(f"UPDATE {TABLE} SET total_regular=7000,total_limit=8000,owner_regular=200,owner_limit=250,day_regular=20,day_limit=25;")
