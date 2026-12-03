"""SC-5 history is an immutable historical write, not an active purchase."""
import json
import os
from pathlib import Path
from test_sc_ordinary_changes import uid, sql, authenticated, literal, operation, one

def main():
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    sql(Path("cloud/drafts/064_sc_archive_import.sql").read_text())
    a,b=uid(),uid()
    sql(f"INSERT INTO auth.users(id) VALUES ('{a}'),('{b}');")
    def call(actor,owner,op,snapshot,version=3):
        return json.loads(authenticated(actor,f"SELECT public.import_sc_archive_v3('{owner}',{version},'{op}',{literal(snapshot)});"))
    def denied(callback):
        try:
            callback()
        except AssertionError as error:
            assert "ERROR:" in str(error),error
        else:
            raise AssertionError("Unexpected successful import")
    def count(owner):
        return int(sql(f"SELECT count(*) FROM public.e4_archive_completions WHERE owner_id='{owner}';"))
    try:
        lid=uid()
        assert one(a,operation("list.create",lid,1,{"name":"SC5 active","symbol":"🛒"}))["outcome"]=="applied"
        key=uid()
        item={"name":"Milk","quantity":2,"unit":"л"}
        payload={"source_key":"batch:cycle1","source_list_id":uid(),"name":"Original history",
                 "completed_at":"2025-01-01T00:00:00.123Z","items":[item,item]}
        assert call(a,a,key,payload,2)["status"]=="update_required" and count(a)==0
        denied(lambda:call(b,a,key,payload))
        assert count(a)==0 and count(b)==0
        result=call(a,a,key,payload)
        assert result["status"]=="ok" and result["operation_id"]==key
        assert call(a,a,key,payload)==result and count(a)==1
        denied(lambda:call(a,a,key,{**payload,"name":"Changed"}))
        denied(lambda:call(a,a,uid(),payload))
        assert count(a)==1
        # Same item/name/time in another cycle must not be deduplicated.
        other=call(a,a,uid(),{**payload,"source_key":"batch:cycle2"})
        assert other["archive_id"]!=result["archive_id"] and count(a)==2
        denied(lambda:call(a,a,uid(),{**payload,"source_key":"invalid","items":[item,{**item,"quantity":1.2345}]}))
        assert count(a)==2
        assert sql(f"SELECT count(*) FROM public.e4_archive_items i JOIN public.e4_archive_completions c ON c.id=i.completion_id WHERE c.owner_id='{a}' AND i.source_item_id IS NULL;")=="4"
        assert sql(f"SELECT count(*) FROM public.shopping_items WHERE list_id='{lid}';")=="0"
        assert authenticated(b,f"SELECT count(*) FROM public.e4_archive_completions WHERE owner_id='{a}';")=="0"
        sig="public.import_sc_archive_v3(uuid,integer,uuid,jsonb)"
        assert sql(f"SELECT has_function_privilege('authenticated','{sig}','execute') AND NOT has_function_privilege('anon','{sig}','execute') AND NOT has_function_privilege('service_role','{sig}','execute');")=="t"
        print("SC-5: exact history replay, source identity, atomic validation, immutable independent cycles and A/B passed",flush=True)
    finally:
        for owner in (a,b):
            sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{owner}'); SELECT shoppingapp_deletion.finish_one();")
            assert sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';")=="0"

if __name__=="__main__":
    main()
