"""057 server foundation: one forward migration rehearsal on disposable 056/v2.

The client integration and list-equivalence behavior are not tested here.
Run after existing SQL/WebKit acceptance, never on a managed database.
"""
import json
import os
from pathlib import Path
from uuid import uuid4

from test_e4_sync_intent_concurrency import sql


def run_as(owner, statement):
    return sql(f"""BEGIN; SET LOCAL ROLE authenticated;
      DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{owner}',true); END $$;
      {statement}
      COMMIT;""")


def expect_failure(owner, statement, fragment):
    try:
        run_as(owner, statement)
    except AssertionError as error:
        assert fragment in str(error), str(error)
    else:
        raise AssertionError("Unexpected successful symbol write")


def main():
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    a, b = str(uuid4()), str(uuid4())
    legacy_create, legacy_edit, pending_edit, new_create, new_edit = [str(uuid4()) for _ in range(5)]
    sql(f"INSERT INTO auth.users(id) VALUES ('{a}'),('{b}');")
    old = json.loads(run_as(a, f"SELECT public.create_e4_list('{legacy_create}','Продукты','permanent');"))
    lid = old["list_id"]
    ordinary = json.loads(run_as(a, f"SELECT public.create_e4_list('{uuid4()}','Other','oneoff');"))
    other = ordinary["list_id"]
    old_meta = json.loads(run_as(a, f"SELECT public.apply_e4_list_metadata('{legacy_edit}','{other}',0,'Other renamed');"))
    foreign = json.loads(run_as(b, f"SELECT public.create_e4_list('{uuid4()}','Продукты','permanent');"))["list_id"]
    def imported(owner, operation, snapshot, merge=True):
        payload = json.dumps(snapshot, ensure_ascii=False).replace("'", "''")
        rpc = "import_e4_profile_merge" if merge else "import_e4_guest_profile"
        return json.loads(run_as(owner, f"SELECT public.{rpc}('{operation}','{owner}','{payload}'::jsonb);"))
    old_import_op = str(uuid4())
    old_import_body = {"collisionMode":"separate","lists":[{"id":"old-local","name":"Old import","kind":"permanent","symbol":"🎁"}],"items":[],"archives":[]}
    old_import = imported(b, old_import_op, old_import_body)
    old_origin = json.loads(run_as(a, f"SELECT public.capture_e4_list_origin_v2('{lid}');"))
    before = sql(f"SELECT id,revision,updated_at FROM public.shopping_lists WHERE owner_id IN ('{a}','{b}') ORDER BY id;")
    cursor = sql(f"SELECT event_position FROM shoppingapp_internal.account_feed_positions WHERE account_id='{a}';")
    # New column/backfill emits one normal list feed row per active list.
    sql(Path("cloud/drafts/057_e4_cloud_list_symbol.sql").read_text())
    assert before == sql(f"SELECT id,revision,updated_at FROM public.shopping_lists WHERE owner_id IN ('{a}','{b}') ORDER BY id;")
    assert sql(f"SELECT symbol FROM public.shopping_lists WHERE id='{lid}';") == "🥬"
    assert sql(f"SELECT symbol FROM public.shopping_lists WHERE id='{other}';") == "🛒"
    assert sql(f"SELECT symbol FROM public.shopping_lists WHERE id='{foreign}';") == "🥬"
    assert sql(f"""SELECT count(*) FROM shoppingapp_internal.account_feed_events WHERE account_id='{a}'
      AND event_position>{cursor} AND entity='list' AND snapshot->>'symbol' IN ('🥬','🛒');""") == "2"
    assert json.loads(run_as(a, f"SELECT public.create_e4_list('{legacy_create}','Продукты','permanent');")) == old
    assert json.loads(run_as(a, f"SELECT public.apply_e4_list_metadata('{legacy_edit}','{other}',0,'Other renamed');")) == old_meta
    # A prepared, but not previously submitted, old metadata command keeps its revision.
    assert json.loads(run_as(a, f"SELECT public.apply_e4_list_metadata('{pending_edit}','{other}',1,'Other final');"))["revision"] == 2
    assert sql(f"SELECT snapshot::text FROM shoppingapp_sync.origin WHERE marker='{old_origin['marker']}';")
    old_saved = json.loads(sql(f"SELECT snapshot::text FROM shoppingapp_sync.origin WHERE marker='{old_origin['marker']}';"))
    assert old_saved == old_origin["snapshot"] and "symbol" not in old_saved
    fresh_origin = json.loads(run_as(a, f"SELECT public.capture_e4_list_origin_v2('{lid}');"))
    assert fresh_origin["snapshot"]["symbol"] == "🥬" and fresh_origin["marker"] != old_origin["marker"]

    created = json.loads(run_as(a, f"SELECT public.create_e4_list_symbol_v2('{new_create}','Fresh','permanent','🍎');"))
    fresh = created["list_id"]
    assert created["symbol"] == "🍎" and created["revision"] == 0
    assert json.loads(run_as(a, f"SELECT public.create_e4_list_symbol_v2('{new_create}','Fresh','permanent','🍎');")) == created
    expect_failure(a, f"SELECT public.create_e4_list_symbol_v2('{new_create}','Fresh','permanent','🐾');", "Operation ID payload mismatch")
    expect_failure(a, f"SELECT public.create_e4_list_symbol_v2('{uuid4()}','Fresh','permanent','🍎');", "List name already exists")
    expect_failure(a, f"SELECT public.create_e4_list_symbol_v2('{uuid4()}','Invalid','permanent','invalid');", "Invalid list creation")

    edited = json.loads(run_as(a, f"SELECT public.apply_e4_list_symbol_v2('{new_edit}','{fresh}',0,'🎒');"))
    assert edited["symbol"] == "🎒" and edited["revision"] == 1
    assert json.loads(run_as(a, f"SELECT public.apply_e4_list_symbol_v2('{new_edit}','{fresh}',0,'🎒');")) == edited
    expect_failure(a, f"SELECT public.apply_e4_list_symbol_v2('{new_edit}','{fresh}',0,'🐾');", "Operation ID payload mismatch")
    expect_failure(a, f"SELECT public.apply_e4_list_symbol_v2('{uuid4()}','{fresh}',0,'🐾');", "List revision conflict")
    expect_failure(b, f"SELECT public.apply_e4_list_symbol_v2('{uuid4()}','{fresh}',1,'🐾');", "List unavailable")
    expect_failure(a, f"UPDATE public.shopping_lists SET symbol='🐾' WHERE id='{fresh}';", "permission denied")
    expect_failure(a, f"SELECT public.apply_e4_list_symbol_v2('{uuid4()}','{fresh}',1,'invalid');", "Invalid list symbol mutation")

    assert imported(b, old_import_op, old_import_body) == old_import
    assert sql(f"SELECT symbol FROM public.shopping_lists WHERE id='{old_import['lists']['old-local']}';") == "🛒"
    new_import_op = str(uuid4())
    new_import_body = {"collisionMode":"separate","symbolVersion":1,"lists":[{"id":"new-local","name":"Fresh","kind":"oneoff","symbol":"🎁"}],"items":[],"archives":[]}
    new_import = imported(a,new_import_op,new_import_body)
    separate_id = new_import["lists"]["new-local"]
    assert sql(f"SELECT name,symbol FROM public.shopping_lists WHERE id='{separate_id}';") == "Fresh (2)|🎁"
    assert imported(a,new_import_op,new_import_body) == new_import
    merged = imported(a,str(uuid4()),{**new_import_body,"collisionMode":"merge"})
    assert merged["lists"]["new-local"] == fresh
    assert sql(f"SELECT symbol FROM public.shopping_lists WHERE id='{fresh}';") == "🎒"
    plain = imported(b,str(uuid4()),{"symbolVersion":1,"lists":[{"id":"plain","name":"Plain","kind":"permanent","symbol":"🍎"}],"items":[],"archives":[]},False)
    assert sql(f"SELECT symbol FROM public.shopping_lists WHERE id='{plain['lists']['plain']}';") == "🍎"

    # Old renaming cannot reset a later cloud symbol, even to the default-name list.
    run_as(a, f"SELECT public.apply_e4_list_metadata('{uuid4()}','{fresh}',1,'Fresh renamed');")
    assert sql(f"SELECT symbol FROM public.shopping_lists WHERE id='{fresh}';") == "🎒"
    assert sql(f"""SELECT snapshot->>'symbol' FROM shoppingapp_internal.account_feed_events
      WHERE account_id='{a}' AND entity_id='{fresh}' ORDER BY event_position DESC LIMIT 1;""") == "🎒"
    assert sql(f"SELECT count(*) FROM public.shopping_lists WHERE owner_id='{a}' AND name='Fresh renamed' AND deleted_at IS NULL;") == "1"
    assert sql(f"""SELECT count(*) FROM unnest(array['anon','service_role']) r
      WHERE has_function_privilege(r,'public.create_e4_list_symbol_v2(uuid,text,text,text)','execute')
       OR has_function_privilege(r,'public.apply_e4_list_symbol_v2(uuid,uuid,bigint,text)','execute');""") == "0"
    assert sql("SELECT enabled FROM shoppingapp_sync.evidence_gc_control;") == "f"
    assert sql("SELECT phase FROM shoppingapp_sync.protocol;") == "v2"
    for owner in (a, b):
        sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{owner}'); SELECT shoppingapp_deletion.finish_one();")
        assert sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';") == "0"
    print("057_SYMBOL_SERVER backfill/feed, old replay and prepared revision, new create/edit/import/replay, stale and foreign scope, ACL and cleanup verified", flush=True)


if __name__ == "__main__":
    main()
