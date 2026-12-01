"""059 first server slice: real authenticated transactions, disposable 058/v2."""
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

from test_e4_cloud_list_symbol import run_as, expect_failure
from test_e4_sync_intent_concurrency import sql


def lit(value):
    return "'" + value.replace("'", "''") + "'"


def call(owner, name, args):
    return json.loads(run_as(owner, "SELECT public." + name + "(" + ",".join(args) + ");"))


def create(owner, op, name, kind="permanent", symbol="🛒"):
    return call(owner, "create_e4_list_equivalent_v2", [lit(op), lit(name), lit(kind), lit(symbol)])


def inspect(owner, op):
    return call(owner, "inspect_e4_list_creation_conflict_v2", [lit(op)])


def resolve(owner, op, conflict, candidate, choice, name=None):
    return call(owner, "resolve_e4_list_creation_conflict_v2", [
        lit(op), lit(conflict), lit(json.dumps(candidate, ensure_ascii=False)) + "::jsonb",
        lit(choice), lit(name) if name is not None else "null"])


def fails(fn, fragment):
    try:
        fn()
    except AssertionError as error:
        assert fragment in str(error), str(error)
    else:
        raise AssertionError("Unexpected successful conflicting list operation")


def main():
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    sql(Path("cloud/drafts/059_e4_list_equivalence.sql").read_text())
    a, b = str(uuid4()), str(uuid4())
    sql(f"INSERT INTO auth.users(id) VALUES ('{a}'),('{b}');")
    root_op = str(uuid4())
    root = create(a, root_op, "Продукты", symbol="🥬")
    lid = root["list_id"]
    assert root["outcome"] == "created"
    assert create(a, root_op, "Продукты", symbol="🥬") == root
    fails(lambda: create(a, root_op, "Other"), "Operation ID payload mismatch")
    assert create(a, str(uuid4()), "  продукты  ", symbol="🥬")["list_id"] == lid
    assert create(a, str(uuid4()), "Продукты", symbol="🥬")["outcome"] == "equivalent"
    assert create(b, str(uuid4()), "Продукты", symbol="🥬")["list_id"] != lid
    assert sql(f"SELECT count(*) FROM public.shopping_lists WHERE owner_id='{a}' AND deleted_at IS NULL;") == "1"
    # Same-name concurrent creation: exactly one physical list.
    ops = [str(uuid4()), str(uuid4())]
    with ThreadPoolExecutor(max_workers=2) as pool:
        races = list(pool.map(lambda op: create(a, op, "Race"), ops))
    assert {r["outcome"] for r in races} == {"created", "equivalent"}
    assert races[0]["list_id"] == races[1]["list_id"]
    # Kind only, symbol only, both: no write until an explicit choice.
    for kind, symbol in [("oneoff", "🥬"), ("permanent", "🍎"), ("oneoff", "🍎")]:
        op = str(uuid4())
        c = create(a, op, "Продукты", kind, symbol)
        assert c["outcome"] == "conflict" and c["list_id"] == lid
        assert create(a, op, "Продукты", kind, symbol) == c
        assert inspect(a, op)["candidate"] == c["candidate"]
        assert sql(f"SELECT kind,symbol,revision FROM public.shopping_lists WHERE id='{lid}';") == "permanent|🥬|0"
        fails(lambda: inspect(b, op), "List conflict unavailable")
        fails(lambda: resolve(b, str(uuid4()), op, c["candidate"], "keep_existing"), "List conflict unavailable")
    keep_root = str(uuid4())
    keep = create(a, keep_root, "Продукты", "oneoff", "🍎")
    keep_op = str(uuid4())
    kept = resolve(a, keep_op, keep_root, keep["candidate"], "keep_existing")
    assert kept["outcome"] == "adopted" and kept["list_id"] == lid and kept["symbol"] == "🥬"
    assert resolve(a, keep_op, keep_root, keep["candidate"], "keep_existing") == kept
    assert inspect(a, keep_root)["final"] == kept
    fails(lambda: resolve(a, str(uuid4()), keep_root, keep["candidate"], "apply_incoming"), "already resolved")
    fails(lambda: resolve(a, keep_op, keep_root, keep["candidate"], "apply_incoming"), "payload mismatch")
    # Stale decision after normal metadata write, then fresh explicit apply.
    apply_root = str(uuid4())
    original = create(a, apply_root, "Продукты", "oneoff", "🎁")
    run_as(a, f"SELECT public.apply_e4_list_sort_v2('{uuid4()}','{lid}','quantity-desc');")
    run_as(a, f"SELECT public.apply_e4_list_symbol_v2('{uuid4()}','{lid}',0,'🧹');")
    stale_op = str(uuid4())
    rejected = resolve(a, stale_op, apply_root, original["candidate"], "apply_incoming")
    assert rejected["outcome"] == "rejected" and rejected["reason"] == "changed"
    current = inspect(a, apply_root)["candidate"]
    assert current == rejected["candidate"]
    assert resolve(a, stale_op, apply_root, original["candidate"], "apply_incoming") == rejected
    fails(lambda: resolve(a, stale_op, apply_root, current, "apply_incoming"), "payload mismatch")
    applied = resolve(a, str(uuid4()), apply_root, current, "apply_incoming")
    assert applied["list_id"] == lid and applied["kind"] == "oneoff" and applied["symbol"] == "🎁"
    assert applied["sort_mode"] == "quantity-desc" and applied["revision"] == 2
    # Separate choice retains both and requires a different, free name.
    sep_root = str(uuid4())
    sep = create(a, sep_root, "Продукты", "permanent", "🍎")
    fails(lambda: resolve(a, str(uuid4()), sep_root, sep["candidate"], "separate", " продукты "), "must be different")
    occupied_id = create(a, str(uuid4()), "Occupied")["list_id"]
    occupied_op = str(uuid4())
    occupied = resolve(a, occupied_op, sep_root, sep["candidate"], "separate", "Occupied")
    assert occupied["outcome"] == "rejected" and occupied["reason"] == "occupied"
    assert inspect(a, sep_root)["candidate"] == sep["candidate"]
    # Free the alternate: a delayed request must still return rejection.
    run_as(a, f"SELECT public.apply_e4_list_metadata('{uuid4()}','{occupied_id}',0,'Free later');")
    assert resolve(a, occupied_op, sep_root, sep["candidate"], "separate", "Occupied") == occupied
    assert sql(f"SELECT count(*) FROM public.shopping_lists WHERE owner_id='{a}' AND name='Occupied' AND deleted_at IS NULL;") == "0"
    expect_failure(a, f"SELECT public.create_e4_list_symbol_v2('{occupied_op}','Occupied','oneoff','🎁');", "payload mismatch")
    separate = resolve(a, str(uuid4()), sep_root, sep["candidate"], "separate", "Продукты (2)")
    assert resolve(a, occupied_op, sep_root, sep["candidate"], "separate", "Occupied") == occupied
    assert separate["outcome"] == "created" and separate["list_id"] != lid and separate["symbol"] == "🍎"
    assert sql(f"SELECT kind,symbol,revision FROM public.shopping_lists WHERE id='{lid}';") == "oneoff|🎁|2"
    # A conflict can become equivalent or absent. Review must explicitly
    # establish the new state; the old creation receipt never changes.
    change_root = str(uuid4())
    change = create(a, change_root, "Race", "oneoff", "🛒")
    race_id = races[0]["list_id"]
    run_as(a, f"SELECT public.apply_e4_list_metadata('{uuid4()}','{race_id}',0,null,'oneoff');")
    now = inspect(a, change_root)["candidate"]
    assert resolve(a, str(uuid4()), change_root, now, "adopt_equivalent")["outcome"] == "equivalent"
    assert create(a, change_root, "Race", "oneoff", "🛒") == change
    gone_root = str(uuid4())
    gone = create(a, gone_root, "Race", "permanent", "🛒")
    run_as(a, f"SELECT public.apply_e4_list_metadata('{uuid4()}','{race_id}',1,'Moved name');")
    assert inspect(a, gone_root)["candidate"] is None
    gone_rejected = resolve(a, str(uuid4()), gone_root, gone["candidate"], "keep_existing")
    assert gone_rejected["outcome"] == "rejected" and gone_rejected["candidate"] is None
    assert resolve(a, str(uuid4()), gone_root, None, "create")["outcome"] == "created"
    # Old create RPC still rejects occupied names; the new contract reserves
    # its operation UUID against accidental legacy dispatch.
    expect_failure(a, f"SELECT public.create_e4_list_symbol_v2('{uuid4()}','Продукты','oneoff','🎁');", "List name already exists")
    expect_failure(a, f"SELECT public.create_e4_list_symbol_v2('{root_op}','Продукты','permanent','🥬');", "Operation ID payload mismatch")
    assert sql("""SELECT count(*) FROM unnest(array['anon','service_role']) r
      WHERE has_function_privilege(r,'public.create_e4_list_equivalent_v2(uuid,text,text,text)','execute')
       OR has_function_privilege(r,'public.inspect_e4_list_creation_conflict_v2(uuid)','execute')
       OR has_function_privilege(r,'public.resolve_e4_list_creation_conflict_v2(uuid,uuid,jsonb,text,text)','execute');""") == "0"
    assert sql("SELECT enabled FROM shoppingapp_sync.evidence_gc_control;") == "f"
    for owner in (a,b):
        sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{owner}'); SELECT shoppingapp_deletion.finish_one();")
        assert sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';") == "0"
        assert sql(f"SELECT count(*) FROM shoppingapp_sync.list_creation_receipt WHERE owner_id='{owner}';") == "0"
    print("059_LIST_EQUIVALENCE create, concurrency, matrix, decision, stale/replay, isolation and cleanup verified", flush=True)


if __name__ == "__main__":
    main()
