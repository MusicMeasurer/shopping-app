"""060: authenticated committed restore of empty lists from saved v2 intents."""
import json
import os
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

from test_e4_cloud_list_symbol import run_as, expect_failure
from test_e4_sync_intent_concurrency import sql


def lit(value):
    return "'" + value.replace("'", "''") + "'"


def args_json(value):
    return lit(json.dumps(value, ensure_ascii=False)) + "::jsonb"


def call(owner, name, args):
    return json.loads(run_as(owner, "SELECT public." + name + "(" + ",".join(args) + ");"))


def create(owner, name, kind="permanent", symbol="🍎"):
    return call(owner, "create_e4_list_equivalent_v2", [lit(str(uuid4())), lit(name), lit(kind), lit(symbol)])["list_id"]


def fixture(owner, name):
    source = create(owner, name)
    item = str(uuid4())
    run_as(owner, f"SELECT public.apply_item_change('{uuid4()}','{source}','add','{item}','Milk',true,null);")
    origin = call(owner, "capture_e4_list_origin_v2", [lit(source)])
    marker = origin["marker"]
    snap = origin["snapshot"]
    expected = {"name": snap["name"], "kind": snap["kind"],
                "items": {i["id"]: {k: v for k, v in i.items() if k not in ("id", "created_at")} for i in snap["items"]}}
    def apply(mode):
        nonce = str(uuid4())
        op = sql(f"SELECT shoppingapp_sync.operation_key('{owner}','{marker}','{nonce}');")
        body = {"nonce": nonce, "mode": mode, "source": {"list_id": source, "marker": marker},
                "expected": {"source": expected}, "item_dependencies": {}}
        return nonce, op, call(owner, "apply_e4_list_intent_v2", [lit(marker), lit(op), args_json(body)])
    _, _, removed = apply("delete_list")
    assert removed["state"] == "done", removed
    nonce, op, pending = apply("all_purchased")
    c = pending["conflicts"][0]
    assert c["subject_kind"] == "item", pending
    pending = call(owner, "resolve_e4_list_conflict_v2",
                   [lit(marker), lit(op), lit(nonce), lit(c["conflict_id"]), str(c["revision"]),
                    lit(str(uuid4())), lit("accept_current"), args_json({})])
    c = pending["conflicts"][0]
    assert c["subject_kind"] == "list" and "restore_list" in c["choices"], pending
    return source, marker, op, nonce, pending


def resolve(owner, fixture, conflict, details, nonce=None):
    _, marker, op, original_nonce, _ = fixture
    args = [lit(marker), lit(op), lit(original_nonce), lit(conflict["conflict_id"]), str(conflict["revision"]),
            lit(nonce or str(uuid4())), lit("restore_list"), args_json(details)]
    return call(owner, "resolve_e4_list_restore_v2", args)


def main():
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    sql(Path("cloud/drafts/060_e4_saved_list_restore.sql").read_text())
    owner, foreign = str(uuid4()), str(uuid4())
    sql(f"INSERT INTO auth.users(id) VALUES ('{owner}'),('{foreign}');")
    for mode in ("free", "equal", "keep_existing", "apply_incoming", "separate", "changed", "occupied"):
        f = fixture(owner, "Restore " + mode)
        source, marker, op, nonce, pending = f
        c = pending["conflicts"][0]
        before = sql(f"SELECT to_jsonb(l) FROM public.shopping_lists l WHERE id='{source}';")
        target = None
        before_items = None
        if mode != "free":
            target = create(owner, "Restore " + mode, "permanent" if mode == "equal" else "oneoff",
                            "🍎" if mode == "equal" else "🎁")
            run_as(owner, f"SELECT public.apply_item_change('{uuid4()}','{target}','add','{uuid4()}','Tea',false,null);")
            before_items = sql(f"SELECT jsonb_agg(to_jsonb(i)) FROM public.shopping_items i WHERE list_id='{target}';")
        other = create(foreign, "Restore " + mode)
        first = {"restore_version": 1, "action": "start"}
        first_nonce = str(uuid4())
        r = resolve(owner, f, c, first, first_nonce)
        if mode not in ("free", "equal"):
            review = r["conflicts"][0]
            assert review["revision"] > c["revision"] and review["restore_review"]["candidate"]["id"] == target
            assert not any(d["choice"] == "restore_list" for d in r["decisions"])
            assert r == resolve(owner, f, c, first, first_nonce)
            assert review["observed"] == c["observed"]
            candidate = review["restore_review"]["candidate"]
            choice = mode if mode in ("keep_existing", "apply_incoming", "separate") else "separate"
            detail = {"restore_version": 1, "action": choice, "expected": candidate}
            if choice == "separate":
                detail["new_name"] = "Restored " + mode
            if mode == "changed":
                run_as(owner, f"SELECT public.apply_e4_list_symbol_v2('{uuid4()}','{target}',{candidate['revision']},'🛒');")
            if mode == "occupied":
                occupied = create(owner, detail["new_name"])
            decision_nonce = str(uuid4())
            r = resolve(owner, f, review, detail, decision_nonce)
            if mode in ("changed", "occupied"):
                next_review = r["conflicts"][0]
                assert next_review["revision"] > review["revision"]
                assert next_review["restore_review"]["reason"] == mode
                if mode == "occupied":
                    run_as(owner, f"SELECT public.apply_e4_list_metadata('{uuid4()}','{occupied}',0,'Free later');")
                assert resolve(owner, f, review, detail, decision_nonce) == r
                detail = {"restore_version": 1, "action": "keep_existing",
                          "expected": next_review["restore_review"]["candidate"]}
                review, decision_nonce = next_review, str(uuid4())
                r = resolve(owner, f, review, detail, decision_nonce)
            assert resolve(owner, f, review, detail, decision_nonce) == r
        else:
            assert resolve(owner, f, c, first, first_nonce) == r
        assert r["state"] == "done", r
        d = next(d for d in r["decisions"] if d["choice"] == "restore_list")
        result = d["result"]
        if mode in ("free", "separate"):
            actual = result["new_list_id"]
            assert actual == d["new_list_id"] and actual != target and actual != other
            assert sql(f"SELECT count(*) FROM public.shopping_items WHERE list_id='{actual}';") == "0"
            assert result["restored_snapshot"]["symbol"] == "🍎"
        else:
            assert result["equivalent_list_id"] == target and target != other
            assert sql(f"SELECT count(*) FROM public.shopping_lists WHERE id='{d['new_list_id']}';") == "0"
            assert result["equivalent_snapshot"]["kind"] == ("permanent" if mode in ("equal", "apply_incoming") else "oneoff")
        if target:
            assert sql(f"SELECT jsonb_agg(to_jsonb(i)) FROM public.shopping_items i WHERE list_id='{target}';") == before_items
        assert sql(f"SELECT to_jsonb(l) FROM public.shopping_lists l WHERE id='{source}';") == before
        assert sql(f"SELECT count(*) FROM shoppingapp_sync.list_restore_observation WHERE owner_id='{owner}' AND operation_id='{op}';") == "0"
    # A formerly conflicting candidate may disappear, be replaced, or become
    # equivalent. The previous revision never regains authority.
    for mode in ("absent", "became_equal", "replaced"):
        f = fixture(owner, "Review " + mode)
        source, marker, op, nonce, pending = f
        c = pending["conflicts"][0]
        target = create(owner, "Review " + mode, "oneoff", "🎁")
        first = {"restore_version": 1, "action": "start"}
        start = resolve(owner, f, c, first)
        review = start["conflicts"][0]
        candidate = review["restore_review"]["candidate"]
        stale = {"restore_version": 1, "action": "apply_incoming", "expected": candidate}
        stale_nonce = str(uuid4())
        if mode == "became_equal":
            run_as(owner, f"SELECT public.apply_e4_list_metadata('{uuid4()}','{target}',0,null,'permanent');")
            run_as(owner, f"SELECT public.apply_e4_list_symbol_v2('{uuid4()}','{target}',1,'🍎');")
        else:
            run_as(owner, f"SELECT public.apply_e4_list_metadata('{uuid4()}','{target}',0,'Renamed {mode}');")
            if mode == "replaced":
                target = create(owner, "Review " + mode, "oneoff", "🧹")
        changed = resolve(owner, f, review, stale, stale_nonce)
        next_review = changed["conflicts"][0]
        actual = next_review["restore_review"]["candidate"]
        assert next_review["revision"] > review["revision"]
        assert next_review["restore_review"]["reason"] == "changed"
        assert resolve(owner, f, review, stale, stale_nonce) == changed
        if mode == "absent":
            assert actual is None
            action = "create"
        elif mode == "became_equal":
            assert actual["id"] == target and actual["symbol"] == "🍎"
            action = "adopt_equivalent"
        else:
            assert actual["id"] == target and actual["id"] != candidate["id"]
            action = "keep_existing"
        final = resolve(owner, f, next_review, {"restore_version": 1, "action": action, "expected": actual})
        assert final["state"] == "done"
        d = next(d for d in final["decisions"] if d["choice"] == "restore_list")
        assert ("new_list_id" if mode == "absent" else "equivalent_list_id") in d["result"]

    # Real concurrent independent create and saved-intent restoration: exactly
    # one physical list, whichever transaction gets the account fence first.
    f = fixture(owner, "Concurrent recovery")
    c = f[-1]["conflicts"][0]
    with ThreadPoolExecutor(max_workers=2) as pool:
        a = pool.submit(resolve, owner, f, c, {"restore_version": 1, "action": "start"})
        b = pool.submit(create, owner, "Concurrent recovery")
        recovered, created = a.result(), b.result()
    assert recovered["state"] == "done"
    d = next(d for d in recovered["decisions"] if d["choice"] == "restore_list")
    assert d["result"].get("equivalent_list_id", d["result"].get("new_list_id")) == created
    assert sql(f"SELECT count(*) FROM public.shopping_lists WHERE owner_id='{owner}' AND name='Concurrent recovery' AND deleted_at IS NULL;") == "1"

    f = fixture(owner, "Legacy guard")
    source, marker, op, nonce, pending = f
    c = pending["conflicts"][0]
    target = create(owner, "Legacy guard", "oneoff", "🎁")
    review = resolve(owner, f, c, {"restore_version": 1, "action": "start"})["conflicts"][0]
    cid, revision = review["conflict_id"], review["revision"]
    expect_failure(owner, f"SELECT public.resolve_e4_list_conflict_v2('{marker}','{op}','{nonce}','{cid}',{revision},'{uuid4()}','restore_list','{{}}');", "Versioned list restoration required")
    expect_failure(foreign, f"SELECT public.resolve_e4_list_restore_v2('{marker}','{op}','{nonce}','{cid}',{revision},'{uuid4()}','restore_list','{{\"restore_version\":1,\"action\":\"start\"}}');", "Invalid operation")
    assert sql(f"SELECT count(*) FROM shoppingapp_sync.list_result WHERE owner_id='{owner}' AND operation_id='{op}';") == "0"
    assert sql("SELECT enabled FROM shoppingapp_sync.evidence_gc_control;") == "f"
    for actor in (owner, foreign):
        sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{actor}'); SELECT shoppingapp_deletion.finish_one();")
        assert sql(f"SELECT count(*) FROM auth.users WHERE id='{actor}';") == "0"
    print("060_SAVED_LIST_RESTORE free/equal/three choices/stale/occupied, exact replay, no item or tombstone rewrite", flush=True)


if __name__ == "__main__":
    main()
