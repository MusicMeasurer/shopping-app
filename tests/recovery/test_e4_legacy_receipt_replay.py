"""054: real legacy writers, cutover drain, and replay-only legacy APIs.

This deliberately switches the disposable database to v2 and leaves it there
for the existing 049-053 regression suite. Never run on managed Supabase.
"""
import json
import os
import uuid
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from test_e4_sync_intent_concurrency import sql, wait_for


def actor(owner, query):
    return sql(f"""SET ROLE authenticated;
      DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{owner}',false); END $$;
      {query}""")


def make_list(owner, name, item_name):
    l,i=str(uuid.uuid4()),str(uuid.uuid4())
    sql(f"INSERT INTO public.shopping_lists(id,owner_id,name,kind) VALUES ('{l}','{owner}','{name}','oneoff');")
    actor(owner,f"SELECT public.apply_item_change(gen_random_uuid(),'{l}','add','{i}','{item_name}',true,null);")
    rev=int(sql(f"SELECT revision FROM public.shopping_lists WHERE id='{l}';"))
    return l,i,rev,item_name


def completion(row, op=None, mode="all_purchased"):
    l,_,rev,_=row
    return f"public.complete_e4_list('{op or uuid.uuid4()}','{l}',{rev},'{mode}')"


def merging(source,target,op=None,payload=None):
    if payload is None:
        payload=[{"id":r[1],"name":r[3],"purchased":True,"quantity":None,"unit":None} for r in (source,target)]
    p=json.dumps(payload).replace("'","''")
    return f"public.merge_e4_personal_lists('{op or uuid.uuid4()}','{source[0]}','{target[0]}',{source[2]},{target[2]},'{p}'::jsonb)"


def denied(owner, expression, code, message):
    assert actor(owner,f"""DO $$ BEGIN PERFORM {expression};
      RAISE EXCEPTION 'Unexpected success';
      EXCEPTION WHEN SQLSTATE '{code}' THEN
        IF sqlerrm<>'{message}' THEN RAISE; END IF;
      END $$; SELECT 'blocked';""")=="blocked"


def snapshot(owner):
    # Independent state proof: no row, archive, revision, receipt or feed
    # mutation on replay/denial. Only generated test-account rows are read.
    return json.loads(sql(f"""
      SELECT jsonb_build_object(
        'lists',(SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.id),'[]') FROM public.shopping_lists l WHERE owner_id='{owner}'),
        'items',(SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]') FROM public.shopping_items i JOIN public.shopping_lists l ON l.id=i.list_id WHERE l.owner_id='{owner}'),
        'archives',(SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.id),'[]') FROM public.e4_archive_completions a WHERE owner_id='{owner}'),
        'archive_items',(SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.completion_id,i.ordinal),'[]') FROM public.e4_archive_items i JOIN public.e4_archive_completions a ON a.id=i.completion_id WHERE a.owner_id='{owner}'),
        'completion',(SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.operation_id),'[]') FROM public.e4_completion_receipts r WHERE owner_id='{owner}'),
        'ledger',(SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.operation_id),'[]') FROM public.e4_list_operations r WHERE actor_id='{owner}'),
        'feed',(SELECT event_position FROM shoppingapp_internal.account_feed_positions WHERE account_id='{owner}')
      );"""))


def verify_legacy_replay():
    if os.environ.get("PGHOST") not in {"localhost","127.0.0.1"} or os.environ.get("PGDATABASE")!="shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    assert sql("SELECT phase FROM shoppingapp_sync.protocol;")=="legacy"
    # The disposable recovery baseline does not yet load the already
    # deployed 035 read-only tombstone endpoint required by v21.
    sql(Path("cloud/drafts/035_e4_completion_tombstones.sql").read_text())
    sql(Path("cloud/drafts/054_e4_legacy_receipt_replay.sql").read_text())
    sql("SELECT shoppingapp_sync.assert_cutover_ready();")
    from test_e4_guarded_gc import rehearse_cutover
    rehearse_cutover()
    for role in ("anon","service_role","authenticated"):
        assert sql(f"SELECT has_function_privilege('{role}','shoppingapp_sync.legacy_replay_phase()','execute');")=="f"
        for sig in ("public.complete_e4_list(uuid,uuid,bigint,text)","public.merge_e4_personal_lists(uuid,uuid,uuid,bigint,bigint,jsonb)"):
            assert sql(f"SELECT has_function_privilege('{role}','{sig}','execute');")==("t" if role=="authenticated" else "f")
    a,b=str(uuid.uuid4()),str(uuid.uuid4())
    sql(f"INSERT INTO auth.users(id) VALUES ('{a}'),('{b}');")
    try:
        # Legacy functionality still works after installing 054.
        old=make_list(a,"054 historical completion","Milk")
        old_op=str(uuid.uuid4())
        complete=completion(old,old_op)
        cr=actor(a,f"SELECT {complete};")
        assert json.loads(cr)["item_count"]==1
        assert actor(a,f"SELECT {complete};")==cr
        source=make_list(a,"054 historical source","Bread")
        target=make_list(a,"054 historical target","Eggs")
        mop=str(uuid.uuid4())
        merge=merging(source,target,mop)
        mr=actor(a,f"SELECT {merge};")
        assert json.loads(mr)["source_id"]==source[0]
        assert actor(a,f"SELECT {merge};")==mr
        # The protocol update must wait for an in-flight legacy transaction,
        # including a merge that internally calls complete_e4_list.
        src2=make_list(a,"054 in flight source","Coffee")
        dst2=make_list(a,"054 in flight target","Tea")
        in_flight=merging(src2,dst2)
        untouched=make_list(a,"054 unknown completion","New")
        spare=make_list(a,"054 unknown merge target","Spare")
        def writer():
            return sql(f"""SET statement_timeout='10s'; BEGIN; SET LOCAL ROLE authenticated;
              DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{a}',true); END $$;
              SELECT {in_flight}; SELECT pg_sleep(2.5); COMMIT;""","legacy054-writer").splitlines()[0]
        def cutover():
            return sql("SET statement_timeout='10s'; UPDATE shoppingapp_sync.protocol SET phase='v2' WHERE singleton RETURNING phase;","legacy054-cutover")
        with ThreadPoolExecutor(max_workers=2) as pool:
            w=pool.submit(writer)
            wait_for("legacy054-writer","wait_event='PgSleep'")
            c=pool.submit(cutover)
            wait_for("legacy054-cutover","wait_event_type='Lock'")
            in_flight_receipt=w.result()
            assert c.result()=="v2"
        before=snapshot(a)
        assert actor(a,f"SELECT {complete};")==cr
        assert actor(a,f"SELECT {merge};")==mr
        assert actor(a,f"SELECT {in_flight};")==in_flight_receipt
        # Completion tombstone receipt RPC must remain usable by the old
        # coordinator after the oneoff list has gone.
        tombstones=actor(a,f"SELECT count(*) FROM public.read_e4_completion_tombstones('{old_op}');")
        assert tombstones=="1",tombstones
        for expression in (completion(untouched),merging(untouched,spare)):
            denied(a,expression,"55000","Legacy operation cannot execute after protocol transition")
        for expression in (complete,merge):
            denied(b,expression,"55000","Legacy operation cannot execute after protocol transition")
        denied(a,completion(old,old_op,"none_purchased"),"P0001","Operation ID payload mismatch")
        denied(a,merging(source,target,mop,[]),"P0001","Operation ID payload mismatch")
        assert snapshot(a)==before
        assert sql(f"SELECT count(*) FROM public.shopping_items WHERE id='{untouched[1]}' AND deleted_at IS NULL;")=="1"
        assert sql(f"SELECT count(*) FROM public.e4_archive_items WHERE source_item_id='{old[1]}';")=="1"
        try:
            sql("UPDATE shoppingapp_sync.protocol SET phase='legacy' WHERE singleton;")
        except AssertionError as error:
            assert "Legacy protocol cannot be re-enabled" in str(error)
        else:
            raise AssertionError("Downgrade succeeded")
        print("054_LEGACY_REPLAY legacy domain writes/cutover waits/known replay/unknown+foreign+mismatch/no effects/tombstone/downgrade/ACL verified",flush=True)
    finally:
        for owner in (a,b):
            sql(f"INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{owner}'); SELECT shoppingapp_deletion.finish_one();")
            assert sql(f"SELECT count(*) FROM auth.users WHERE id='{owner}';")=="0"
