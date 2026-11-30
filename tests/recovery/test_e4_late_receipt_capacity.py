"""Bounded 051 measurement on CI PostgreSQL; never a hosted load test.

Use actual RPCs, not fabricated persistent receipts. All fixtures belong to
a disposable account, then are removed by the normal account cleanup.
"""
import json
import os
import time
import uuid
from test_e4_sync_intent_concurrency import sql

TABLES = {
    "late": ("shoppingapp_sync.late_purchase_receipt", "owner_id"),
    "ordinary": ("public.item_operations", "actor_id"),
    "list": ("public.e4_list_operations", "actor_id"),
}
EQUIVALENT_SAMPLE = 1000
ADDED_SAMPLE = 100


def measure_late_purchase_capacity(fixture):
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    assert sql("SELECT phase FROM shoppingapp_sync.protocol;") == "v2"
    owner = str(uuid.uuid4())
    sql(f"INSERT INTO auth.users(id) VALUES ('{owner}');")
    actor = f"DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{owner}',false); END $$;"
    def query(statement):
        return sql(actor + "\n" + statement)
    def sizes():
        values = []
        for label, (table, key) in TABLES.items():
            values += [f"'{label}',(SELECT json_build_object('rows',count(*),"
                f"'tuple_bytes',coalesce(sum(pg_column_size(t)),0),"
                f"'total_bytes',pg_total_relation_size('{table}')) FROM {table} t WHERE {key}='{owner}')"]
        return json.loads(sql("SELECT json_build_object(" + ",".join(values) + ");"))
    def command(list_id, op, item, name, purchased):
        return f"SELECT public.add_e4_late_purchase_v2('{op}','{list_id}','{item}','{name}',{str(purchased).lower()},null,null,'2026-01-01Z')->>'outcome';"
    def batch(commands, expected):
        start = time.monotonic()
        result = query("SET statement_timeout='5s';\n" + "\n".join(commands))
        elapsed = (time.monotonic() - start) * 1000
        assert result.splitlines() == [expected] * len(commands)
        return round(elapsed, 3)
    def growth(before, after, count):
        return {k: {"rows": after[k]["rows"]-before[k]["rows"],
                    "tuple_bytes_per_call": round((after[k]["tuple_bytes"]-before[k]["tuple_bytes"])/count,3),
                    "relation_growth_bytes_per_call": round((after[k]["total_bytes"]-before[k]["total_bytes"])/count,3)}
                for k in TABLES}
    try:
        l, item, marker, expected = fixture("late capacity", owner=owner)
        before = sizes()
        commands = [command(l,uuid.uuid4(),uuid.uuid4(),"Milk",True) for _ in range(EQUIVALENT_SAMPLE)]
        # Fixture Milk is purchased; matching all attributes must avoid a new item.
        equivalent_ms = batch(commands, "equivalent")
        equivalent = sizes()
        equiv_growth = growth(before,equivalent,EQUIVALENT_SAMPLE)
        assert [equiv_growth[k]["rows"] for k in TABLES] == [EQUIVALENT_SAMPLE,EQUIVALENT_SAMPLE,0]
        assert sql(f"SELECT count(*) FROM public.shopping_items WHERE list_id='{l}' AND deleted_at IS NULL;") == "1"
        replay_ms = batch(commands[:50], "equivalent")
        assert sizes() == equivalent
        # Each distinct purchase is a real ordinary add as well as a late receipt.
        new_commands = [command(l,uuid.uuid4(),uuid.uuid4(),f"Capacity item {i}",False) for i in range(ADDED_SAMPLE)]
        added_ms = batch(new_commands, "added")
        added = sizes()
        added_growth = growth(equivalent,added,ADDED_SAMPLE)
        assert [added_growth[k]["rows"] for k in TABLES] == [ADDED_SAMPLE,ADDED_SAMPLE,ADDED_SAMPLE]
        assert sql(f"SELECT count(*) FROM public.shopping_items WHERE list_id='{l}' AND deleted_at IS NULL;") == str(ADDED_SAMPLE+1)
        assert sql(f"SELECT count(*) FROM public.e4_archive_items WHERE source_item_id='{item}';") == "0"
        print("V2_LATE_RECEIPT_CAPACITY " + json.dumps({
          "postgres":sql("SHOW server_version;"), "equivalent_calls":EQUIVALENT_SAMPLE,
          "added_calls":ADDED_SAMPLE,"equivalent_wall_ms":equivalent_ms,"added_wall_ms":added_ms,
          "replay_50_wall_ms":replay_ms,"equivalent_growth":equiv_growth,"added_growth":added_growth,
          "before":before,"after_equivalent":equivalent,"after_added":added,
          "limitations":"disposable PostgreSQL autocommit psql; tuple bytes exclude overhead; relation growth may reuse pages; excludes domain/feed/WAL/HTTP"
        },sort_keys=True),flush=True)
    finally:
        sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{owner}'); SELECT shoppingapp_deletion.finish_one();")
        assert sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';") == "0"
        for table,key in TABLES.values():
            assert sql(f"SELECT count(*) FROM {table} WHERE {key}='{owner}';") == "0"
