"""056: actual COMMIT under authenticated, not a superuser or rolled-back RPC.

Run only after 055 in the disposable recovery database. The test reproduces
the managed PostgREST COMMIT failure, verifies the same request after the
forward fix, and proves an unreleased context is still rejected.
"""
import json
import os
from pathlib import Path
from uuid import uuid4

from test_e4_sync_intent_concurrency import sql


def expect_failure(script, fragments):
    try:
        sql(script)
    except AssertionError as error:
        assert all(fragment in str(error) for fragment in fragments), str(error)
    else:
        raise AssertionError("Expected COMMIT failure")


def verify_deferred_execution_commit(fixture):
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    owner, nonce = str(uuid4()), str(uuid4())
    sql(f"INSERT INTO auth.users(id) VALUES ('{owner}');")
    l, item, marker, expected = fixture("056 committed authenticated RPC", owner)
    op = sql(f"SELECT shoppingapp_sync.operation_key('{owner}','{marker}','{nonce}');")
    body = {"nonce": nonce, "mode": "all_purchased", "source": {"list_id": l, "marker": marker},
            "item_dependencies": {}, "expected": {"source": expected}}
    payload = json.dumps(body).replace("'", "''")
    rpc = f"""BEGIN; SET LOCAL ROLE authenticated;
      DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{owner}',true); END $$;
      SELECT public.apply_e4_list_intent_v2('{marker}','{op}','{payload}'::jsonb)->>'state';
      COMMIT;"""
    counts = f"""SELECT count(*) FROM shoppingapp_sync.intent WHERE owner_id='{owner}' AND operation_id='{op}';
      SELECT count(*) FROM public.e4_archive_items WHERE source_item_id='{item}';
      SELECT count(*) FROM shoppingapp_sync.execution_context WHERE owner_id='{owner}';
      SELECT count(*) FROM public.shopping_items WHERE id='{item}' AND deleted_at IS NULL;"""
    assert sql(counts).splitlines() == ["0","0","0","1"]
    expect_failure(rpc, ["permission denied for schema shoppingapp_sync", "ensure_execution_released"])
    assert sql(counts).splitlines() == ["0","0","0","1"]
    print("056_REPRO authenticated COMMIT fails; no domain or receipt effects survive", flush=True)

    sql(Path("cloud/drafts/056_e4_deferred_execution_commit.sql").read_text())
    assert sql(rpc) == "done"
    assert sql(counts).splitlines() == ["1","1","0","0"]
    assert sql(rpc) == "done"
    assert sql(counts).splitlines() == ["1","1","0","0"]

    # A trusted test fixture deliberately violates the invariant, then
    # returns to the real client role BEFORE COMMIT, as PostgREST does.
    expect_failure(f"""BEGIN;
      INSERT INTO shoppingapp_sync.execution_context(owner_id,operation_id,transaction_id,observed)
      VALUES ('{owner}','{op}',txid_current(),'{{}}');
      SET LOCAL ROLE authenticated;
      COMMIT;""", ["Execution context must be released before commit"])
    assert sql(counts).splitlines() == ["1","1","0","0"]
    assert sql("""SELECT count(*) FROM unnest(array['anon','authenticated','service_role']) r
      WHERE has_schema_privilege(r,'shoppingapp_sync','usage')
      OR has_function_privilege(r,'shoppingapp_sync.ensure_execution_released()','execute')
      OR has_table_privilege(r,'shoppingapp_sync.execution_context','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER');""") == "0"
    assert sql("SELECT phase FROM shoppingapp_sync.protocol;") == "v2"
    assert sql("SELECT enabled FROM shoppingapp_sync.evidence_gc_control;") == "f"
    sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{owner}'); SELECT shoppingapp_deletion.finish_one();")
    assert sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';") == "0"
    assert sql(f"SELECT count(*) FROM shoppingapp_sync.execution_context WHERE owner_id='{owner}';") == "0"
    print("056_COMMIT authenticated commit/replay, invariant rejection, private ACL and account cleanup verified", flush=True)
