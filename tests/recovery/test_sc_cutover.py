"""SC-7 cutover and exact replay on a disposable 064 PostgreSQL database."""
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from test_sc_ordinary_changes import authenticated, batch, literal, one, operation, sql, uid, wait_for


def rejects(call, reason):
    try:
        call()
    except AssertionError as error:
        assert reason in str(error), error
    else:
        raise AssertionError(f"Expected refusal: {reason}")


def main():
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only disposable recovery database is allowed")
    migration = Path("cloud/drafts/065_sc_close_legacy_writers.sql").read_text()
    account, other, lid, merge_source, item, complete, merge = [uid() for _ in range(7)]
    symbol = "🛒"
    completion_receipt = {"operation_id": complete, "list_id": lid, "mode": "marked_only"}
    merge_receipt = {"operation_id": merge, "source_id": merge_source, "target_id": lid}
    legacy_batch = "public.push_e4_account_changes(uuid,jsonb)"
    sql(f"""INSERT INTO auth.users(id) VALUES ('{account}'),('{other}');
      INSERT INTO public.shopping_lists(id,owner_id,name)
        VALUES ('{lid}','{account}','SC-7 history'),('{merge_source}','{account}','SC-7 source');
      INSERT INTO public.e4_completion_receipts(owner_id,operation_id,list_id,payload_hash,result)
        VALUES ('{account}','{complete}','{lid}',md5(jsonb_build_array('{lid}'::uuid,42,'marked_only')::text),
          {literal(completion_receipt)});
      INSERT INTO public.e4_list_operations(actor_id,operation_id,list_id,payload_hash,result)
        VALUES ('{account}','{merge}','{lid}',md5(jsonb_build_array('personal-list-merge','{merge_source}'::uuid,
          '{lid}'::uuid,9,42,'[]'::jsonb)::text),{literal(merge_receipt)});""")

    def snapshot():
        return sql(f"""SELECT jsonb_build_array(
          (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM public.shopping_lists l WHERE l.owner_id='{account}'),
          (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM public.shopping_items i
             JOIN public.shopping_lists l ON l.id=i.list_id WHERE l.owner_id='{account}'),
          (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM public.e4_archive_completions a WHERE a.owner_id='{account}'),
          (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.completion_id,i.ordinal) FROM public.e4_archive_items i
             JOIN public.e4_archive_completions a ON a.id=i.completion_id WHERE a.owner_id='{account}'),
          (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.operation_id) FROM shoppingapp_sync.sc_receipt r WHERE r.owner_id='{account}'),
          (SELECT to_jsonb(p) FROM shoppingapp_internal.account_feed_positions p WHERE p.account_id='{account}'),
          (SELECT to_jsonb(c) FROM public.e4_completion_receipts c WHERE c.operation_id='{complete}'),
          (SELECT to_jsonb(m) FROM public.e4_list_operations m WHERE m.operation_id='{merge}')
        );""")

    def history_completion(key=complete, rev=42, who=account):
        return json.loads(authenticated(who, f"SELECT public.complete_e4_list('{key}','{lid}',{rev},'marked_only');"))

    def history_merge(key=merge, revision=42):
        return json.loads(authenticated(account,
            f"SELECT public.merge_e4_personal_lists('{key}','{merge_source}','{lid}',9,{revision},'[]');"))

    try:
        original = snapshot()
        with ThreadPoolExecutor() as pool:
            lock = pool.submit(sql, "BEGIN; LOCK public.shopping_lists IN ROW EXCLUSIVE MODE; SELECT pg_sleep(3); COMMIT;", "sc7-lock-fixture")
            wait_for("sc7-lock-fixture", "wait_event='PgSleep'")
            rejects(lambda: sql(migration), "could not obtain lock")
            lock.result()
        assert sql(f"SELECT has_function_privilege('authenticated','{legacy_batch}','EXECUTE');") == "t"

        # Unexpected catalog entries must roll back every retirement and ACL change.
        sql("CREATE FUNCTION public.sc7_catalog_fixture() RETURNS int LANGUAGE sql AS 'SELECT 1';")
        try:
            rejects(lambda: sql(migration), "Unexpected callable application routine: public.sc7_catalog_fixture")
            assert sql(f"SELECT has_function_privilege('authenticated','{legacy_batch}','EXECUTE');") == "t"
            assert sql("SELECT to_regprocedure('shoppingapp_sync.sc_retired_rpcs()') IS NULL;") == "t"
            assert snapshot() == original
        finally:
            sql("DROP FUNCTION public.sc7_catalog_fixture();")

        # A nonterminal intent must stop cutover without consuming evidence.
        unfinished = uid()
        marker = sql(f"""DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{account}',false); END $$;
          SELECT (shoppingapp_sync.capture_list('{lid}')).marker;""")
        sql(f"""INSERT INTO shoppingapp_sync.intent(owner_id,operation_id,marker,payload,state)
          VALUES ('{account}','{unfinished}','{marker}','{{}}','pending');""")
        rejects(lambda: sql(migration), "Unfinished legacy intent")
        assert sql(f"SELECT state FROM shoppingapp_sync.intent WHERE operation_id='{unfinished}';") == "pending"
        assert sql(f"SELECT has_function_privilege('authenticated','{legacy_batch}','EXECUTE');") == "t"
        sql(f"""UPDATE shoppingapp_sync.intent SET state='cancelled', terminal_at=clock_timestamp()
          WHERE owner_id='{account}' AND operation_id='{unfinished}';""")

        sql(migration)
        assert sql("SELECT shoppingapp_sync.assert_sc_write_surface();") == ""
        assert sql("""SELECT count(*) FROM unnest(shoppingapp_sync.sc_retired_rpcs()) f
          CROSS JOIN unnest(ARRAY['anon','authenticated','service_role']) r
          WHERE has_function_privilege(r,f,'EXECUTE');""") == "0"
        assert sql("SELECT phase='v2' FROM shoppingapp_sync.protocol;") == "t"
        assert sql("SELECT NOT enabled FROM shoppingapp_sync.evidence_gc_control;") == "t"
        assert snapshot() == original

        valid = operation("item.add", lid, 37,
            {"name": "SC-7 purchase", "quantity": 1, "unit": None, "purchased": False}, item)
        old = {"kind": "cloud-add", "operationId": uid(), "item": {"id": uid()}}
        for _ in range(2):
            for ver in (1, 2, 9, "null"):
                assert batch(account, valid, version=ver) == {"status": "update_required", "results": []}
            for commands in ((valid, old), (old, valid)):
                assert batch(account, *commands) == {"status": "update_required", "results": []}
            rejects(lambda: authenticated(account, f"SELECT public.push_e4_account_changes('{account}','[]');"), "permission denied")
            rejects(lambda: authenticated(account, f"SELECT public.create_e4_list('{uid()}','SC-7 old','permanent');"), "permission denied")
            rejects(lambda: authenticated(account, f"UPDATE public.shopping_lists SET name='wrong' WHERE id='{lid}';"), "permission denied")
            rejects(lambda: sql("BEGIN; SET LOCAL ROLE service_role; SELECT public.siri_add_item(NULL,NULL,NULL,NULL); COMMIT;"), "permission denied")
            rejects(lambda: sql(f"SELECT public.push_e4_account_changes('{account}','[]');"), "Legacy synchronization is retired")
            rejects(lambda: history_completion(uid()), "No matching historical completion receipt")
            rejects(lambda: history_merge(uid()), "No matching historical merge receipt")
            assert snapshot() == original

        assert history_completion() == completion_receipt
        assert history_merge() == merge_receipt
        rejects(lambda: history_completion(rev=43), "No matching historical completion receipt")
        rejects(lambda: history_completion(who=other), "No matching historical completion receipt")
        rejects(lambda: history_merge(revision=43), "No matching historical merge receipt")

        accepted = one(account, valid)
        assert accepted["outcome"] == "applied", accepted
        after_purchase = snapshot()
        assert one(account, valid) == accepted
        assert snapshot() == after_purchase
        rejects(lambda: authenticated(other,
            f"SELECT public.push_e4_account_changes_v3('{account}',3,{literal([valid])});"), "Account session mismatch")

        historical = {"source_key": "SC-7 historic import", "source_list_id": lid, "name": "SC-7 archive",
            "completed_at": "2025-01-01T00:00:00.000Z", "items": [{"name": "Historical", "quantity": None, "unit": None}]}
        archive_key = uid()
        imported = f"SELECT public.import_sc_archive_v3('{account}',3,'{archive_key}',{literal(historical)});"
        assert json.loads(authenticated(account, imported.replace(",3,", ",2,"))) == {"status": "update_required"}
        assert snapshot() == after_purchase
        archive = authenticated(account, imported)
        assert json.loads(archive)["status"] == "ok"
        assert authenticated(account, imported) == archive
        assert authenticated(other, f"SELECT count(*) FROM public.e4_archive_completions WHERE owner_id='{account}';") == "0"
        feed = json.loads(authenticated(account, f"SELECT public.snapshot_e4_account_changes('{account}');"))
        assert [row["id"] for row in feed["items"]] == [item]
        print("SC-7: atomic cutover, grant inventory, rejected batches, historical replay, active v3, archive, feed and RLS passed")
    finally:
        sql(f"""INSERT INTO shoppingapp_deletion.tombstones(account_id) VALUES ('{account}')
          ON CONFLICT (account_id) DO NOTHING;
          SET ROLE service_role;
          SELECT public.process_account_deletions();
          RESET ROLE;""")
        assert sql(f"SELECT count(*) FROM auth.users WHERE id='{account}';") == "0"
        assert sql(f"SELECT count(*) FROM auth.users WHERE id='{other}';") == "1"
        assert sql(f"SELECT count(*) FROM shoppingapp_sync.sc_receipt WHERE owner_id='{account}';") == "0"
        sql(f"DELETE FROM auth.users WHERE id='{other}';")
        print("SC-7: account deletion worker preserved the independent account")


if __name__ == "__main__":
    main()
