"""Independent sessions against the disposable schema, after the 048 tests."""
import json
import os
import uuid
from functools import partial

from test_e4_sync_apply_concurrency import archive_count, fixture as make_fixture, race as race_as
from test_e4_sync_intent_concurrency import sql

OWNER = "49000000-0000-4000-8000-000000000203"
fixture = partial(make_fixture, owner=OWNER)
race = partial(race_as, owner=OWNER)

RPC = "public.fence_e4_list_intent_v2(uuid,uuid,jsonb)"
OTHER = "49000000-0000-4000-8000-000000000202"


def args(origin, target=None):
    source, _, marker, projection = origin
    nonce = str(uuid.uuid4())
    key = sql(f"SELECT shoppingapp_sync.operation_key('{OWNER}','{marker}','{nonce}');")
    payload = {"nonce": nonce, "source": {"list_id": source, "marker": marker}, "mode": "all_purchased",
               "expected": {"source": projection}, "item_dependencies": {}}
    if target:
        dest, _, dest_marker, dest_projection = target
        payload.update(mode="merge", target={"list_id": dest, "marker": dest_marker}, merge_choices={})
        payload["expected"]["target"] = dest_projection
    return key, nonce, payload


def wire(key, payload):
    return f"'{payload['source']['marker']}','{key}','{json.dumps(payload).replace(chr(39), chr(39)*2)}'::jsonb"


def actor(statement, owner=OWNER):
    return sql(f"DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{owner}',false); END $$; {statement}")


def rejected(statement, reason, owner=OWNER):
    try:
        actor(statement, owner)
    except AssertionError as error:
        assert reason in str(error), str(error)
    else:
        raise AssertionError("Unexpected success")


def fence(key, payload):
    return json.loads(actor(f"SELECT public.fence_e4_list_intent_v2({wire(key,payload)});"))


def main():
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only the disposable recovery database is allowed")
    assert sql("SELECT phase FROM shoppingapp_sync.protocol;") == "v2"
    for role in ("anon", "authenticated", "service_role"):
        assert sql(f"SELECT has_function_privilege('{role}','{RPC}','EXECUTE');") == "f"
        assert sql(f"SELECT has_table_privilege('{role}','shoppingapp_sync.intent_fence','SELECT');") == "f"
    # The previous 048 matrix has already exercised the legacy phase. This
    # independent fixture runs only after its disposable v2 phase switch.
    sql(f"INSERT INTO auth.users(id) VALUES ('{OWNER}'),('{OTHER}');")
    before_apply = fixture("fence-first")
    key, nonce, body = args(before_apply)
    call = wire(key, body)
    fence_rpc = f"SELECT public.fence_e4_list_intent_v2({call})->>'status';"
    apply_rpc = f"SELECT public.apply_e4_list_intent_v2({call})->>'state';"
    # Catch only the dedicated fence rejection in the contender transaction.
    blocked_apply = f"""DO $$ BEGIN PERFORM public.apply_e4_list_intent_v2({call});
      RAISE EXCEPTION 'unexpected success'; EXCEPTION WHEN SQLSTATE '55000' THEN
      IF sqlerrm<>'List intent is permanently fenced' THEN RAISE; END IF; END $$; SELECT 'blocked';"""
    assert race(fence_rpc, blocked_apply, "049-fence-first") == ("fenced", "blocked")
    proof = fence(key, body)
    assert proof["receipt"] == {"operation_id": key, "state": "unknown"}
    assert archive_count(before_apply[1]) == 0
    assert fence(key, body) == proof
    rejected(fence_rpc, "Invalid fence identity", OTHER)
    rejected(f"SELECT public.cancel_e4_list_intent_v2({call});", "List intent is permanently fenced")
    marker = body["source"]["marker"]
    rejected(f"SELECT shoppingapp_sync.lock_existing_intent('{marker}','{key}','{nonce}');",
             "List intent is permanently fenced")
    changed = {**body, "mode": "none_purchased"}
    rejected(f"SELECT public.fence_e4_list_intent_v2({wire(key,changed)});", "Immutable operation mismatch")

    after_apply = fixture("apply-first")
    key2, _, body2 = args(after_apply)
    call2 = wire(key2, body2)
    assert race(f"SELECT public.apply_e4_list_intent_v2({call2})->>'state';",
                f"SELECT public.fence_e4_list_intent_v2({call2})->>'status';", "049-apply-first") == ("done", "receipt")
    assert fence(key2, body2)["receipt"]["state"] == "done"
    assert archive_count(after_apply[1]) == 1

    source, target = fixture("merge-source"), fixture("merge-target")
    merged_key, _, merge = args(source,target)
    merged_call = wire(merged_key, merge)
    actor(f"SELECT (shoppingapp_sync.lock_scoped_intent({merged_call})).state;")
    assert fence(merged_key, merge)["status"] == "receipt"
    bad_key, _, bad_merge = args(source,target)
    bad_merge["target"]["list_id"] = str(uuid.uuid4())
    rejected(f"SELECT public.fence_e4_list_intent_v2({wire(bad_key,bad_merge)});", "Origin scope unavailable")
    sql(f"UPDATE shoppingapp_sync.origin SET issued_at=clock_timestamp()-interval '91 days' WHERE marker='{target[2]}';")
    merge_proof = fence(merged_key, merge)
    assert merge_proof["target"]["marker"] == target[2] and merge_proof["receipt"]["state"] == "pending"
    rejected(f"SELECT public.apply_e4_list_intent_v2({merged_call});", "List intent is permanently fenced")
    # Freeze a real partial receipt without calling it cancelled or touching
    # the purchase archive. Resolve must also respect the parent fence.
    partial_list, archived_item, _, _ = fixture("partial")
    conflicted_item = str(uuid.uuid4())
    partial_marker, current = actor(f"""
      UPDATE public.shopping_lists SET kind='oneoff' WHERE id='{partial_list}';
      DO $$ BEGIN PERFORM public.apply_item_change(gen_random_uuid(),'{partial_list}','add','{conflicted_item}','Tea',true,null); END $$;
      WITH s AS (SELECT shoppingapp_sync.capture_list('{partial_list}') AS o)
      SELECT (o).marker,(o).snapshot FROM s;
    """).split("|",1)
    current = json.loads(current)
    projected = {"name": current["name"], "kind": current["kind"], "items": {
        x["id"]: {k: v for k, v in x.items() if k not in {"id", "created_at"}} for x in current["items"]
    }}
    partial_key, partial_nonce, partial_body = args((partial_list, archived_item, partial_marker, projected))
    partial_call = wire(partial_key, partial_body)
    actor(f"SELECT public.apply_e4_item_change(gen_random_uuid(),'{partial_list}','update','{conflicted_item}','Tea',true,1,2,'l');")
    partial_receipt = json.loads(actor(f"SELECT public.apply_e4_list_intent_v2({partial_call});"))
    assert partial_receipt["state"] == "partial"
    assert fence(partial_key, partial_body)["status"] == "receipt"
    sql(f"UPDATE shoppingapp_sync.origin SET issued_at=clock_timestamp()-interval '91 days' WHERE marker='{partial_marker}';")
    assert fence(partial_key, partial_body)["receipt"] == partial_receipt
    conflict = next(c for c in partial_receipt["conflicts"] if c["subject_id"] == conflicted_item)
    rejected(f"""SELECT public.resolve_e4_list_conflict_v2('{partial_marker}','{partial_key}','{partial_nonce}',
      '{conflict['conflict_id']}',{conflict['revision']},gen_random_uuid(),'archive','{{}}');""",
      "List intent is permanently fenced")
    assert archive_count(archived_item) == 1 and archive_count(conflicted_item) == 0

    # Advance real GC while fence commits. A retained proof remains
    # authoritative after both origins and the obsolete empty intent vanish.
    sql(f"""UPDATE shoppingapp_sync.origin SET issued_at=clock_timestamp()-interval '110 days'
       WHERE marker IN ('{source[2]}','{target[2]}','{before_apply[2]}','{after_apply[2]}');
       UPDATE shoppingapp_sync.intent_fence SET fenced_at=clock_timestamp()-interval '110 days' WHERE operation_id='{merged_key}';
       UPDATE shoppingapp_sync.intent SET terminal_at=clock_timestamp()-interval '110 days' WHERE operation_id='{key2}';
       """)
    assert race(f"SELECT public.fence_e4_list_intent_v2({merged_call})->>'status';",
                "SELECT shoppingapp_sync.collect(); SELECT 'collected';", "049-fence-gc") == ("fenced", "collected")
    assert fence(merged_key,merge)["receipt"] == {"operation_id":merged_key,"state":"unknown"}
    assert fence(key,body) == proof
    assert fence(key2,body2)["receipt"] == {"operation_id":key2,"state":"unknown"}
    assert archive_count(after_apply[1]) == 1
    rejected(apply_rpc, "List intent is permanently fenced")
    sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{OWNER}'); SELECT shoppingapp_deletion.finish_one();")
    assert sql(f"SELECT count(*) FROM shoppingapp_sync.intent_fence WHERE owner_id='{OWNER}';") == "0"
    assert sql(f"SELECT count(*) FROM auth.users WHERE id='{OTHER}';") == "1"
    print("049: apply/fence/GC serialization, both merge origins, replay, archive, ACL and deletion verified", flush=True)
