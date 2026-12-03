"""SC-4 composition on the isolated 062 database. Never against managed lab."""
import os
from pathlib import Path
from test_sc_ordinary_changes import uid, operation, one, batch, sql

def main():
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    sql(Path("cloud/drafts/063_sc_composition.sql").read_text())
    a,b=uid(),uid()
    sql(f"INSERT INTO auth.users(id) VALUES ('{a}'),('{b}');")
    def create(name, owner=a):
        lid=uid()
        assert one(owner,operation("list.create",lid,1,{"name":name,"symbol":"🛒"}))["outcome"]=="applied"
        return lid
    def add(lid,name,t=2,marked=False):
        iid=uid()
        assert one(a,operation("item.add",lid,t,{"name":name,"purchased":marked,"quantity":1,"unit":"л"},iid))["outcome"]=="applied"
        return iid
    def finish(lid,mode,items,archived,t=10):
        return operation("list.complete",lid,t,{"mode":mode,"item_ids":items,"archive_ids":archived})
    def active(lid):
        return int(sql(f"SELECT count(*) FROM public.shopping_items WHERE list_id='{lid}' AND deleted_at IS NULL;"))
    def archives():
        return int(sql(f"SELECT count(*) FROM public.e4_archive_items i JOIN public.e4_archive_completions c ON c.id=i.completion_id WHERE c.owner_id='{a}';"))
    def list_alive(lid):
        return sql(f"SELECT deleted_at IS NULL FROM public.shopping_lists WHERE id='{lid}';")=="t"
    try:
        # Fixed composition, equal/later clocks, and an independent new purchase.
        l=create("SC4 mixed")
        i,j,k,n=add(l,"Marked",marked=True),add(l,"Unmarked"),add(l,"Newer",11,True),add(l,"Independent",3)
        op=finish(l,"marked_only",[i,j,k],[i,k])
        r=one(a,op)
        assert r["outcome"]=="applied" and {x["item_id"] for x in r["objects"]}=={i,j},r
        assert active(l)==2 and list_alive(l) and archives()==1
        assert sql(f"SELECT source_item_id FROM public.e4_archive_items WHERE completion_id='{r['archive_id']}';")==i
        before=sql(f"SELECT row_to_json(i) FROM public.e4_archive_items i WHERE completion_id='{r['archive_id']}';")
        assert one(a,op)==r and archives()==1 and active(l)==2
        assert one(a,finish(l,"all_purchased",[i],[i],12))["outcome"]=="noop"
        assert sql(f"SELECT row_to_json(i) FROM public.e4_archive_items i WHERE completion_id='{r['archive_id']}';")==before
        assert one(a,operation("item.update",l,12,{"name":"Resurrect"},i))["outcome"]=="noop"
        # Separate archive marked only, then complete without archive.
        assert one(a,finish(l,"archive_purchased",[k],[k],12))["outcome"]=="applied"
        assert active(l)==1 and archives()==2
        assert one(a,finish(l,"none_purchased",[n],[],12))["outcome"]=="applied"
        assert active(l)==0 and list_alive(l) and archives()==2
        z=add(l,"All mode",13)
        assert one(a,finish(l,"all_purchased",[z],[z],14))["outcome"]=="applied"
        assert active(l)==0 and archives()==3
        # A newer or equal purchase prevents the entire delete. Later delete
        # closes every active purchase and never creates archive entries.
        d=create("SC4 delete")
        x,y=add(d,"Old",3),add(d,"Equal",10)
        stale=operation("list.delete",d,10,{})
        assert one(a,stale)["outcome"]=="noop" and active(d)==2 and list_alive(d)
        delete=operation("list.delete",d,11,{})
        r=one(a,delete)
        assert r["outcome"]=="applied" and not list_alive(d) and active(d)==0 and archives()==3
        assert one(a,delete)==r
        assert one(a,finish(d,"all_purchased",[x,y],[x,y],12))["outcome"]=="noop"
        # Malformed composition rejects whole batch before any effect.
        q=create("SC4 invalid")
        v=add(q,"Keep")
        invalid=finish(q,"none_purchased",[v],[v])
        assert batch(a,operation("list.update",q,9,{"name":"Must not change"}),invalid)["status"]=="update_required"
        assert sql(f"SELECT name FROM public.shopping_lists WHERE id='{q}';")=="SC4 invalid"
        foreign=create("SC4 foreign",b)
        assert one(a,operation("list.delete",foreign,20,{}))["outcome"]=="error"
        assert list_alive(foreign)
        assert one(a,operation("list.delete",q,20,{}))["outcome"]=="applied"
        assert archives()==3
        assert sql("SELECT NOT has_function_privilege('authenticated','shoppingapp_sync.apply_sc_composition(uuid,jsonb)','execute');")=="t"
        print("SC-4: frozen composition, clocks, archive modes, replay, delete guard and account isolation passed",flush=True)
    finally:
        for owner in (a,b):
            if sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';")!="0":
                sql(f"""INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{owner}')
                  ON CONFLICT (account_id) DO NOTHING;
                  SELECT shoppingapp_deletion.finish_one();""")
                assert sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';")=="0"

if __name__=="__main__":
    main()
