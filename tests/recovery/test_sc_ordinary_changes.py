"""SC-2 ordinary writer: run only after isolated 061. Real authenticated commits."""
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

from test_e4_sync_intent_concurrency import sql, wait_for


def uid():
    return str(uuid4())


def literal(value):
    return "'" + json.dumps(value, ensure_ascii=False).replace("'", "''") + "'::jsonb"


def operation(kind, lid, stamp, patch, iid=None):
    value = {"operation_id": uid(), "kind": kind, "list_id": lid,
             "changed_at": f"2030-01-01T00:00:{stamp:02d}Z", "patch": patch}
    if iid is not None:
        value["item_id"] = iid
    return value


def statement(owner, ops, version=3):
    return f"SELECT public.push_e4_account_changes_v3('{owner}',{version},{literal(ops)});"


def authenticated(owner, stmt, *, app="sc2-test", end="COMMIT", hold=False):
    return sql(f"""BEGIN; SET LOCAL ROLE authenticated;
      DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{owner}',true); END $$;
      {stmt}
      {'SELECT pg_sleep(2);' if hold else ''}
      {end};""", app)


def batch(owner, *ops, version=3):
    return json.loads(authenticated(owner, statement(owner, list(ops), version)))


def one(owner, op):
    result = batch(owner, op)
    assert result["status"] == "ok", result
    return result["results"][0]


def check(owner, op, expected, **fields):
    result = one(owner, op)
    if result["outcome"] == "error" and expected != "error":
        # Reproduce unexpected domain rejection under the private writer in
        # a rolled-back disposable fixture, without exposing SQLERRM to API.
        sql(f"""BEGIN;
          DO $ BEGIN PERFORM set_config('request.jwt.claim.sub','{owner}',true); END $;
          SELECT shoppingapp_sync.apply_sc_change('{owner}',{literal(op)});
          ROLLBACK;""")
    assert result["outcome"] == expected, result
    for key, value in fields.items():
        assert result.get(key) == value, result
    return result


def main():
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    a,b,legacy=uid(),uid(),uid()
    l1,l2,i1,i2,old_list,old_item=uid(),uid(),uid(),uid(),uid(),uid()
    # Establish actual legacy values before applying the forward migration.
    sql(f"""INSERT INTO auth.users(id) VALUES ('{legacy}');
      INSERT INTO public.shopping_lists(id,owner_id,name) VALUES ('{old_list}','{legacy}','Pre-SC');
      INSERT INTO public.shopping_items(id,list_id,name) VALUES ('{old_item}','{old_list}','Pre-SC item');""")
    old_l=sql(f"SELECT to_jsonb(l) FROM public.shopping_lists l WHERE id='{old_list}';")
    old_i=sql(f"SELECT to_jsonb(i) FROM public.shopping_items i WHERE id='{old_item}';")
    sql(Path("cloud/drafts/062_sc_ordinary_changes.sql").read_text())
    assert json.loads(sql(f"SELECT to_jsonb(l)-'field_changed_at' FROM public.shopping_lists l WHERE id='{old_list}';"))==json.loads(old_l)
    assert json.loads(sql(f"SELECT to_jsonb(i) FROM public.shopping_items i WHERE id='{old_item}';"))==json.loads(old_i)
    sig="public.push_e4_account_changes_v3(uuid,integer,jsonb)"
    assert sql(f"""SELECT has_function_privilege('authenticated','{sig}','execute')
      AND NOT has_function_privilege('anon','{sig}','execute')
      AND NOT has_function_privilege('service_role','{sig}','execute')
      AND NOT has_table_privilege('authenticated','shoppingapp_sync.sc_receipt','SELECT,INSERT,UPDATE,DELETE')
      AND NOT has_function_privilege('authenticated','shoppingapp_sync.apply_sc_change(uuid,jsonb)','execute');""")=="t"
    sql(f"INSERT INTO auth.users(id) VALUES ('{a}'),('{b}');")
    def cursor(owner=a):
        return sql(f"SELECT coalesce((SELECT event_position FROM shoppingapp_internal.account_feed_positions WHERE account_id='{owner}'),0);")
    def row(table,key):
        return json.loads(sql(f"SELECT to_jsonb(r) FROM public.{table} r WHERE id='{key}';"))
    def receipt_count():
        return sql(f"SELECT count(*) FROM shoppingapp_sync.sc_receipt WHERE owner_id='{a}';")
    def add(lid,iid,name,t=10,purchased=False,quantity=None,unit=None):
        return operation("item.add",lid,t,{"name":name,"purchased":purchased,"quantity":quantity,"unit":unit},iid)
    try:
        # The old stored timestamp is the lower bound, not an invented
        # migration-time client clock. A later real UTC change is accepted.
        old_edit=operation("list.update",old_list,10,{"name":"Too old"})
        old_edit["changed_at"]="2000-01-01T00:00:00Z"
        check(legacy,old_edit,"noop")
        old_mark=operation("item.update",old_list,10,{"purchased":True},old_item)
        old_mark["changed_at"]="2000-01-01T00:00:00Z"
        check(legacy,old_mark,"noop")
        check(legacy,operation("list.update",old_list,10,{"name":"New UTC"}),"applied")
        check(legacy,operation("item.update",old_list,10,{"purchased":True},old_item),"applied")
        # Whole incompatible envelope has no effect, even when first entry valid.
        first=operation("list.create",l1,10,{"name":"SC milk","symbol":"🛒"})
        before=(cursor(),receipt_count())
        assert batch(a,first,version=2)["status"]=="update_required"
        assert batch(a,first,{"operation_id":uid(),"kind":"add"})["status"]=="update_required"
        assert batch(a,first,42)["status"]=="update_required"
        assert (cursor(),receipt_count())==before
        assert sql(f"SELECT count(*) FROM public.shopping_lists WHERE id='{l1}';")=="0"

        created=check(a,first,"applied",list_id=l1)
        before=(cursor(),receipt_count())
        assert one(a,first)==created and (cursor(),receipt_count())==before
        altered={**first,"patch":{"name":"Not a replay","symbol":"🛒"}}
        check(a,altered,"error",code="22023")
        # A separate create with equivalent name converges to the same ID.
        same=operation("list.create",uid(),12,{"name":"sc MILK","symbol":"🍎"})
        check(a,same,"applied",list_id=l1)
        check(a,operation("list.create",l2,10,{"name":"SC other","symbol":"🧹"}),"applied",list_id=l2)
        assert row("shopping_lists",l1)["symbol"]=="🍎"
        check(a,operation("list.update",l1,14,{"name":"SC renamed"}),"applied")
        check(a,operation("list.update",l1,13,{"symbol":"🎁"}),"applied")
        before=cursor()
        check(a,operation("list.update",l1,14,{"name":"equal loses"}),"noop",reason="not_newer")
        check(a,operation("list.update",l1,15,{"name":" sc OTHER "}),"noop",reason="name_occupied")
        assert cursor()==before
        assert row("shopping_lists",l1)["name"]=="SC renamed" and row("shopping_lists",l1)["symbol"]=="🎁"

        check(a,add(l1,i1,"Milk",10,quantity=2,unit="l"),"applied",item_id=i1)
        # Later marking and earlier independent amount both survive; same-field
        # stale/equal do not. New equal-value write still advances its clock.
        check(a,operation("item.update",l1,14,{"purchased":True},i1),"applied")
        check(a,operation("item.update",l1,12,{"quantity":3,"unit":"l"},i1),"applied")
        check(a,operation("item.update",l1,13,{"purchased":False},i1),"noop")
        check(a,operation("item.update",l1,14,{"purchased":False},i1),"noop")
        check(a,operation("item.update",l1,16,{"quantity":3,"unit":"l"},i1),"applied")
        before=cursor()
        check(a,operation("item.update",l1,15,{"quantity":4,"unit":"l"},i1),"noop")
        assert cursor()==before
        r=row("shopping_items",i1)
        assert r["quantity"]==3 and r["purchased"] is True
        assert r["field_changed_at"]["amount"].startswith("2030-01-01T00:00:16")
        assert r["field_changed_at"]["purchased"].startswith("2030-01-01T00:00:14")
        check(a,add(l1,i2,"Bread",10),"applied")
        check(a,operation("item.update",l1,18,{"name":" bread "},i1),"noop",reason="name_occupied")
        check(a,add(l1,uid(),"  MILK  ",17,True,5,"l"),"applied",item_id=i1)
        assert row("shopping_items",i1)["quantity"]==5
        assert sql(f"SELECT count(*) FROM public.shopping_items WHERE list_id='{l1}' AND deleted_at IS NULL;")=="2"
        check(a,operation("item.delete",l1,16,{},i1),"noop")
        removed=operation("item.delete",l1,19,{},i1)
        check(a,removed,"applied")
        frozen=row("shopping_items",i1)
        before=cursor()
        check(a,operation("item.update",l1,20,{"purchased":False},i1),"noop",reason="item_terminal")
        check(a,add(l1,i1,"Milk",21),"noop",reason="item_terminal")
        check(a,operation("item.delete",l1,22,{},i1),"noop",reason="item_terminal")
        assert cursor()==before and row("shopping_items",i1)==frozen
        assert sql(f"""SELECT count(*) FROM shoppingapp_internal.account_feed_events
          WHERE account_id='{a}' AND entity_id='{i1}' AND deleted
            AND semantics->>'operation_id'='{removed["operation_id"]}' AND semantics->>'event_reason'='deleted';""")=="1"

        # Existing confirmed archive/tombstones are retained; source-only
        # evidence (without active row) cannot be materialized by this writer.
        aid,archived,archive_op=uid(),uid(),uid()
        sql(f"""INSERT INTO public.e4_archive_completions(id,owner_id,source_list_id,source_list_name,operation_id)
          VALUES ('{aid}','{a}','{l1}','SC archived','{archive_op}');
          INSERT INTO public.e4_archive_items(completion_id,ordinal,source_item_id,name)
          VALUES ('{aid}',0,'{archived}','Archived bread');""")
        archive_before=sql(f"SELECT to_jsonb(r) FROM public.e4_archive_items r WHERE completion_id='{aid}';")
        check(a,add(l1,archived,"Archived bread",22),"noop",reason="item_terminal")
        check(a,operation("item.delete",l1,23,{},archived),"noop",reason="item_terminal")
        assert sql(f"SELECT to_jsonb(r) FROM public.e4_archive_items r WHERE completion_id='{aid}';")==archive_before
        assert sql(f"SELECT count(*) FROM public.shopping_items WHERE id='{archived}';")=="0"
        sql(f"UPDATE public.shopping_lists SET deleted_at=clock_timestamp() WHERE id='{l2}';")
        before=cursor()
        check(a,operation("list.update",l2,24,{"name":"Never revived"}),"noop",reason="list_terminal")
        check(a,operation("list.create",l2,25,{"name":"Never revived","symbol":"🛒"}),"noop",reason="list_terminal")
        check(a,add(l2,uid(),"Never revived",25),"noop",reason="list_terminal")
        assert cursor()==before

        # No cross-account access. Independent valid command after a rejected
        # operation still executes. Exact replay of a no-op remains a no-op.
        foreign=uid()
        check(b,operation("list.create",foreign,10,{"name":"SC renamed","symbol":"🛒"}),"applied")
        snapshot=row("shopping_lists",foreign)
        bad=operation("list.update",foreign,30,{"name":"Steal"})
        valid=operation("list.update",l1,30,{"symbol":"🐾"})
        result=batch(a,bad,valid)["results"]
        assert [x["outcome"] for x in result]==["error","applied"] and result[0]["code"]=="42501"
        assert row("shopping_lists",foreign)==snapshot
        try:
            authenticated(a,statement(b,[valid]))
        except AssertionError as e:
            assert "Account session mismatch" in str(e)
        else:
            raise AssertionError("Mismatched account accepted")

        # Transaction rollback after writer returns includes all rows and feed.
        rollback_id=uid()
        before=(cursor(),receipt_count())
        authenticated(a,statement(a,[add(l1,rollback_id,"Rolled back",31)]),end="ROLLBACK")
        assert (cursor(),receipt_count())==before
        assert sql(f"SELECT count(*) FROM public.shopping_items WHERE id='{rollback_id}';")=="0"
        # Inject a failure at receipt insert, after the domain/feed writes, to
        # prove that per-operation subtransaction unwinds its entire effect.
        failure=add(l1,uid(),"Injected failure",31)
        sql(f"""CREATE FUNCTION shoppingapp_sync.sc_test_receipt_fail() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN IF NEW.operation_id='{failure["operation_id"]}' THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END $$;
          CREATE TRIGGER sc_test_receipt_fail BEFORE INSERT ON shoppingapp_sync.sc_receipt
          FOR EACH ROW EXECUTE FUNCTION shoppingapp_sync.sc_test_receipt_fail();""")
        try:
            before=(cursor(),receipt_count())
            check(a,failure,"error")
            assert (cursor(),receipt_count())==before
            assert sql(f"SELECT count(*) FROM public.shopping_items WHERE id='{failure['item_id']}';")=="0"
        finally:
            sql("DROP TRIGGER sc_test_receipt_fail ON shoppingapp_sync.sc_receipt; DROP FUNCTION shoppingapp_sync.sc_test_receipt_fail();")

        # Real concurrent authenticated commits. First holder is observed
        # sleeping after applying; second then blocks until it commits.
        def race(op1,op2):
            with ThreadPoolExecutor(max_workers=2) as pool:
                holder=pool.submit(authenticated,a,statement(a,[op1]),app="sc2-holder",hold=True)
                wait_for("sc2-holder","wait_event='PgSleep'")
                contender=pool.submit(authenticated,a,statement(a,[op2]),app="sc2-contender")
                wait_for("sc2-contender","wait_event_type='Lock'")
                holder.result()
                return json.loads(contender.result())["results"][0]
        r1,r2=uid(),uid()
        race1=operation("list.create",r1,40,{"name":"SC race","symbol":"🛒"})
        race2=operation("list.create",r2,40,{"name":"sc RACE","symbol":"🍎"})
        result=race(race1,race2)
        assert result["outcome"]=="noop" and result["list_id"]==r1
        assert row("shopping_lists",r1)["symbol"]=="🛒"
        assert sql(f"SELECT count(*) FROM public.shopping_lists WHERE owner_id='{a}' AND lower(name)='sc race' AND deleted_at IS NULL;")=="1"
        p1,p2=uid(),uid()
        result=race(add(r1,p1,"Coffee",41,True),add(r1,p2," coffee ",42,False))
        assert result["outcome"]=="applied" and result["item_id"]==p1
        assert row("shopping_items",p1)["purchased"] is False
        assert sql(f"SELECT count(*) FROM public.shopping_items WHERE list_id='{r1}' AND deleted_at IS NULL;")=="1"
        # A blocked account cannot send new work OR replay a receipt.
        sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{a}');")
        before=(cursor(),receipt_count())
        for op in (first,operation("list.update",l1,50,{"symbol":"🛒"})):
            try:
                authenticated(a,statement(a,[op]))
            except AssertionError as e:
                assert "Account unavailable" in str(e)
            else:
                raise AssertionError("Blocked account accepted")
        assert (cursor(),receipt_count())==before
        sql(f"SELECT shoppingapp_deletion.finish_one();")
        assert sql(f"SELECT count(*) FROM auth.users WHERE id='{a}';")=="0"
        assert receipt_count()=="0"
        assert row("shopping_lists",foreign)==snapshot
        print("SC-2: UTC LWW, uniqueness, terminal identity, replay, rollback, feed, ACL and concurrent commits passed",flush=True)
    finally:
        for owner in (a,b,legacy):
            if sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';")!="0":
                sql(f"""INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{owner}')
                  ON CONFLICT (account_id) DO NOTHING;
                  SELECT shoppingapp_deletion.finish_one();""")
                assert sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';")=="0"
    assert sql(f"SELECT count(*) FROM shoppingapp_sync.sc_receipt WHERE owner_id IN ('{a}','{b}','{legacy}');")=="0"


if __name__=="__main__":
    main()
