"""Bounded A5 storage/latency measurement on the disposable 049 schema.

Not a hosted load test, not a threshold or production quota. Never run on
managed Supabase. Synthetic rows exist only inside a rolled-back transaction.
"""
import json
import os
import time
import uuid
from test_e4_sync_intent_concurrency import sql

RPC_SAMPLE = 50
STORAGE_SAMPLE = 10000


def sizes(owner):
    return json.loads(sql(f"""
    SELECT json_build_object(
      'owner_rows',(SELECT count(*) FROM shoppingapp_sync.intent_fence WHERE owner_id='{owner}'),
      'heap_bytes',pg_relation_size('shoppingapp_sync.intent_fence'),
      'index_bytes',pg_indexes_size('shoppingapp_sync.intent_fence'),
      'total_bytes',pg_total_relation_size('shoppingapp_sync.intent_fence'));
    """))


def measure_fence_capacity(fixture):
    if (os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"}
            or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci"):
        raise RuntimeError("Only the disposable recovery database is allowed")
    assert sql("SELECT phase FROM shoppingapp_sync.protocol;") == "v2"
    owner = str(uuid.uuid4())
    sql(f"INSERT INTO auth.users(id) VALUES ('{owner}');")
    try:
        list_id, item, marker, expected = fixture("fence capacity", owner=owner)
        def literal(value):
            return "'" + str(value).replace("'", "''") + "'"

        # Real RPCs for a server-issued, live origin. One psql session, one
        # autocommit transaction per call; no HTTP/Auth overhead is measured.
        statements = []
        for _ in range(RPC_SAMPLE):
            nonce = str(uuid.uuid4())
            payload = {"nonce": nonce, "source": {"list_id": list_id, "marker": marker},
                       "mode": "all_purchased", "item_dependencies": {},
                       "expected": {"source": expected}}
            statements.append(
                f"SELECT public.fence_e4_list_intent_v2('{marker}',"
                f"shoppingapp_sync.operation_key('{owner}','{marker}','{nonce}'),"
                f"{literal(json.dumps(payload))}::jsonb)->>'status';")
        actor = f"DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{owner}',false); END $$;"
        started = time.monotonic()
        result = sql("SET statement_timeout='5s';\n" + actor + "\n" + "\n".join(statements))
        elapsed = time.monotonic() - started
        assert result.splitlines() == ["fenced"] * RPC_SAMPLE
        before = sizes(owner)
        assert before["owner_rows"] == RPC_SAMPLE
        assert sql(f"SELECT count(*) FROM public.shopping_items WHERE id='{item}' AND deleted_at IS NULL;") == "1"
        assert sql(f"SELECT count(*) FROM public.e4_archive_items WHERE source_item_id='{item}';") == "0"

        # Capacity sample of the actual relation and PK, not an API traffic
        # simulation. Roll back all synthetic rows even on assertion failure.
        after = json.loads(sql(f"""
        BEGIN;
        SET LOCAL statement_timeout='8s';
        INSERT INTO shoppingapp_sync.intent_fence(owner_id,operation_id,payload_digest)
        SELECT '{owner}',gen_random_uuid(),sha256(convert_to(gen_random_uuid()::text,'UTF8'))
        FROM generate_series(1,{STORAGE_SAMPLE});
        SELECT json_build_object(
          'owner_rows',(SELECT count(*) FROM shoppingapp_sync.intent_fence WHERE owner_id='{owner}'),
          'heap_bytes',pg_relation_size('shoppingapp_sync.intent_fence'),
          'index_bytes',pg_indexes_size('shoppingapp_sync.intent_fence'),
          'total_bytes',pg_total_relation_size('shoppingapp_sync.intent_fence'));
        ROLLBACK;
        """))
        assert after["owner_rows"] == RPC_SAMPLE + STORAGE_SAMPLE
        assert sizes(owner)["owner_rows"] == RPC_SAMPLE
        growth = after["total_bytes"] - before["total_bytes"]
        assert growth > 0
        print("A5_FENCE_CAPACITY " + json.dumps({
            "postgres": sql("SHOW server_version;"),
            "rpc_calls": RPC_SAMPLE,
            "rpc_wall_ms": round(elapsed * 1000, 3),
            "rpc_mean_wall_ms": round(elapsed * 1000 / RPC_SAMPLE, 3),
            "storage_sample_rows": STORAGE_SAMPLE,
            "before": before,
            "after": after,
            "growth_bytes": growth,
            "growth_bytes_per_row": round(growth / STORAGE_SAMPLE, 3),
            "limitations": "local autocommit psql, synthetic storage rows, not managed API or WAL"
        }, sort_keys=True), flush=True)
    finally:
        sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{owner}'); SELECT shoppingapp_deletion.finish_one();")
        assert sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';") == "0"
        assert sql(f"SELECT count(*) FROM shoppingapp_sync.intent_fence WHERE owner_id='{owner}';") == "0"
