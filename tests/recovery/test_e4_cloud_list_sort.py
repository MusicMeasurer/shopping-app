"""058 cloud sort preference on disposable 057/v2, not a managed project."""
import json
import os
from pathlib import Path
from uuid import uuid4

from test_e4_cloud_list_symbol import run_as, expect_failure
from test_e4_sync_intent_concurrency import sql


def main():
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    a, b = str(uuid4()), str(uuid4())
    sql(f"INSERT INTO auth.users(id) VALUES ('{a}'),('{b}');")
    lid = json.loads(run_as(a, f"SELECT public.create_e4_list_symbol_v2('{uuid4()}','Sort','permanent','🍎');"))["list_id"]
    other = json.loads(run_as(a, f"SELECT public.create_e4_list_symbol_v2('{uuid4()}','Other','permanent','🛒');"))["list_id"]
    foreign = json.loads(run_as(b, f"SELECT public.create_e4_list_symbol_v2('{uuid4()}','Sort','permanent','🛒');"))["list_id"]
    before = sql(f"SELECT revision,updated_at,symbol FROM public.shopping_lists WHERE id='{lid}';")
    origin = json.loads(run_as(a, f"SELECT public.capture_e4_list_origin_v2('{lid}');"))
    sql(Path("cloud/drafts/058_e4_cloud_list_sort.sql").read_text())
    assert before == sql(f"SELECT revision,updated_at,symbol FROM public.shopping_lists WHERE id='{lid}';")
    assert sql(f"SELECT sort_mode,sort_revision FROM public.shopping_lists WHERE id='{lid}';") == "recent|0"
    def change(owner, operation, list_id, mode):
        return json.loads(run_as(owner, f"SELECT public.apply_e4_list_sort_v2('{operation}','{list_id}','{mode}');"))
    first, second = str(uuid4()), str(uuid4())
    one = change(a,first,lid,"name-asc")
    assert one["sort_mode"] == "name-asc" and one["sort_revision"] == 1
    assert one["owner_id"] == a and one["list_id"] == lid and one["operation_id"] == first
    two = change(a,second,lid,"quantity-desc")
    assert two["sort_mode"] == "quantity-desc" and two["sort_revision"] == 2
    assert before == sql(f"SELECT revision,updated_at,symbol FROM public.shopping_lists WHERE id='{lid}';")
    current_origin = json.loads(run_as(a, f"SELECT public.capture_e4_list_origin_v2('{lid}');"))
    assert current_origin["marker"] == origin["marker"] and current_origin["snapshot"] == origin["snapshot"]
    cursor = sql(f"SELECT event_position FROM shoppingapp_internal.account_feed_positions WHERE account_id='{a}';")
    assert change(a,first,lid,"name-asc") == one
    assert change(a,str(uuid4()),lid,"quantity-desc")["sort_revision"] == 2
    assert sql(f"SELECT event_position FROM shoppingapp_internal.account_feed_positions WHERE account_id='{a}';") == cursor
    assert sql(f"SELECT sort_mode,sort_revision FROM public.shopping_lists WHERE id='{lid}';") == "quantity-desc|2"
    assert sql(f"SELECT sort_mode,sort_revision FROM public.shopping_lists WHERE id='{other}';") == "recent|0"
    assert sql(f"SELECT sort_mode,sort_revision FROM public.shopping_lists WHERE id='{foreign}';") == "recent|0"
    assert sql(f"""SELECT (snapshot->>'sort_mode')||'|'||(snapshot->>'sort_revision')
      FROM shoppingapp_internal.account_feed_events WHERE account_id='{a}' AND entity_id='{lid}'
      ORDER BY event_position DESC LIMIT 1;""") == "quantity-desc|2"
    snapshot = json.loads(run_as(a, f"SELECT public.snapshot_e4_account_changes('{a}');"))
    assert next(row for row in snapshot["lists"] if row["id"] == lid)["sort_mode"] == "quantity-desc"
    expect_failure(a, f"SELECT public.apply_e4_list_sort_v2('{first}','{lid}','recent');", "Operation ID payload mismatch")
    expect_failure(b, f"SELECT public.apply_e4_list_sort_v2('{uuid4()}','{lid}','name-desc');", "List unavailable")
    expect_failure(a, f"SELECT public.apply_e4_list_sort_v2('{uuid4()}','{lid}','invalid');", "Invalid list sort preference")
    expect_failure(a, f"UPDATE public.shopping_lists SET sort_mode='recent' WHERE id='{lid}';", "permission denied")
    assert sql("SELECT count(*) FROM unnest(array['anon','service_role']) r WHERE has_function_privilege(r,'public.apply_e4_list_sort_v2(uuid,uuid,text)','execute');") == "0"
    # Sort does not invalidate already prepared ordinary metadata revision.
    renamed = json.loads(run_as(a, f"SELECT public.apply_e4_list_metadata('{uuid4()}','{lid}',0,'Sort renamed');"))
    assert renamed["revision"] == 1
    assert sql(f"SELECT sort_mode,sort_revision FROM public.shopping_lists WHERE id='{lid}';") == "quantity-desc|2"
    sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{a}');")
    expect_failure(a, f"SELECT public.apply_e4_list_sort_v2('{uuid4()}','{lid}','recent');", "Account unavailable")
    sql("SELECT shoppingapp_deletion.finish_one();")
    sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{b}'); SELECT shoppingapp_deletion.finish_one();")
    for owner in (a,b):
        assert sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';") == "0"
        assert sql(f"SELECT count(*) FROM public.e4_list_operations WHERE actor_id='{owner}';") == "0"
    assert sql("SELECT enabled FROM shoppingapp_sync.evidence_gc_control;") == "f"
    print("058_SORT_SERVER default, independent revision/origin, replay, feed, ACL and cleanup verified", flush=True)


if __name__ == "__main__":
    main()
