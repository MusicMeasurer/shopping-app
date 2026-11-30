"""Execute late-purchase checks in the disposable v2 recovery database."""
import json
import uuid
from test_e4_sync_intent_concurrency import sql


def verify_late_purchase(owner, fixture, race):
    def invoke(command, account=owner):
        return sql(f"""
        DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{account}',false); END $$;
        {command}
        """)

    def add(list_id, operation, item, quantity=2):
        return f"SELECT public.add_e4_late_purchase_v2('{operation}','{list_id}','{item}',' Tea ',false,{quantity},'l','2026-01-01Z');"

    def plain(list_id, item, operation=None):
        return f"SELECT public.apply_e4_item_change('{operation or uuid.uuid4()}','{list_id}','add','{item}','tea',false,null,2,'l');"

    assert sql("""
      SELECT count(*) FROM (VALUES ('anon'),('authenticated'),('service_role')) r(role_name)
      WHERE has_function_privilege(role_name,'public.add_e4_late_purchase_v2(uuid,uuid,uuid,text,boolean,numeric,text,timestamptz)','EXECUTE')
         OR has_table_privilege(role_name,'shoppingapp_sync.late_purchase_receipt','SELECT');
    """) == "0"

    list_id, _, _, _ = fixture("ordinary first")
    ordinary_id, reserved_id, op = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    request = add(list_id, op, reserved_id)
    _, recovered = race(plain(list_id, ordinary_id), request, "late-ordinary-first")
    assert json.loads(recovered)["outcome"] == "equivalent"
    assert json.loads(recovered)["equivalent_item_id"] == str(ordinary_id)
    assert sql(f"SELECT count(*) FROM public.shopping_items WHERE id='{reserved_id}'") == "0"
    replay = invoke(request)
    assert json.loads(replay) == json.loads(recovered)
    changed = add(list_id, op, reserved_id, 3)
    invoke(f"""DO $$ BEGIN PERFORM {changed.removeprefix('SELECT ')}
      RAISE EXCEPTION 'expected rejection';
      EXCEPTION WHEN SQLSTATE '22023' THEN
        IF SQLERRM<>'Operation ID payload mismatch' THEN RAISE; END IF;
      END $$;
    """)

    # Ordinary writers cannot consume the reservation behind the special RPC.
    invoke(plain(list_id, reserved_id, op).replace("SELECT ", "DO $$ BEGIN PERFORM ", 1)[:-1] + """;
      RAISE EXCEPTION 'expected rejection';
      EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'Operation ID payload mismatch' THEN RAISE; END IF; END $$;
    """)
    other = "62000000-0000-4000-8000-000000000002"
    invoke(request.replace("SELECT ", "DO $$ BEGIN PERFORM ", 1)[:-1] + """;
      RAISE EXCEPTION 'expected rejection'; EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END $$;
    """, other)
    # The historical receipt survives an edit and deletion of the equivalent item.
    invoke(f"SELECT public.apply_e4_item_change(gen_random_uuid(),'{list_id}','update','{ordinary_id}',null,null,1,3,'l');")
    assert invoke(request) == replay
    invoke(f"SELECT public.apply_item_change(gen_random_uuid(),'{list_id}','delete','{ordinary_id}',null,null,2);")
    assert invoke(request) == replay
    assert sql(f"SELECT count(*) FROM public.shopping_items WHERE id='{reserved_id}' OR (id='{ordinary_id}' AND deleted_at IS NULL)") == "0"

    for reverse in (False, True):
        list_id, baseline, _, _ = fixture(f"late pair {reverse}")
        left, right, op_left, op_right = [uuid.uuid4() for _ in range(4)]
        if reverse:
            left, right, op_left, op_right = right, left, op_right, op_left
        first, second = race(add(list_id, op_left, left), add(list_id, op_right, right), f"late-pair-{reverse}")
        a, b = json.loads(first), json.loads(second)
        assert a["outcome"] == "added" and b["outcome"] == "equivalent"
        assert "equivalent_item_id" not in a and b["equivalent_item_id"] == str(left)
        assert a["list_revision"] == b["list_revision"]
        assert sql(f"SELECT count(*) FROM public.shopping_items WHERE id IN ('{left}','{right}')") == "1"
        assert sql(f"SELECT count(*) FROM shoppingapp_sync.item_effect WHERE effect_operation_id='{op_right}'") == "0"
        assert sql(f"SELECT count(*) FROM public.e4_archive_items WHERE source_item_id IN ('{baseline}','{left}','{right}')") == "0"
        assert json.loads(invoke(add(list_id, op_left, left))) == a
        assert json.loads(invoke(add(list_id, op_right, right))) == b

    distinct = uuid.uuid4()
    result = json.loads(invoke(add(list_id, uuid.uuid4(), distinct, 3)))
    assert result["outcome"] == "added"
    assert sql(f"SELECT count(*) FROM public.shopping_items WHERE list_id='{list_id}' AND public.e4_item_name_key(name)='tea'") == "2"

    # An independent ordinary add which obtains the lock after a recovery
    # retains its existing writer semantics and becomes a name conflict.
    list_id, _, _, _ = fixture("recovery first")
    recovered_id, ordinary_id = uuid.uuid4(), uuid.uuid4()
    first, _ = race(add(list_id, uuid.uuid4(), recovered_id), plain(list_id, ordinary_id), "late-ordinary-second")
    assert json.loads(first)["outcome"] == "added"
    assert sql(f"SELECT count(*) FROM public.shopping_items WHERE id IN ('{recovered_id}','{ordinary_id}')") == "2"
    print("051: actual list lock, equivalent and distinct adds, immutable replay, owner and ACL verified", flush=True)
