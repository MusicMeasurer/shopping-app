"""Isolated test of the 048 foundation lock, not the future domain apply RPC."""
import os
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor

OWNER = "48000000-0000-4000-8000-000000000031"
LIST = "48000000-0000-4000-8000-000000000032"
PSQL = ["psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1"]


def sql(script, app="sync048-observer"):
    result = subprocess.run(
        PSQL, input=script, text=True, capture_output=True,
        env={**os.environ, "PGAPPNAME": app}, timeout=15,
    )
    if result.returncode:
        raise AssertionError(f"{app}: {result.stderr}")
    return result.stdout.strip()


def wait_for(app, predicate):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if sql(f"SELECT count(*) FROM pg_stat_activity WHERE application_name='{app}' AND {predicate};") == "1":
            return
        time.sleep(0.04)
    raise AssertionError(f"{app} did not reach {predicate}")


def main():
    if os.environ.get("PGHOST") not in {"localhost", "127.0.0.1"} or os.environ.get("PGDATABASE") != "shoppingapp_recovery_ci":
        raise RuntimeError("Only the disposable recovery database is allowed")
    sql(f"""
    INSERT INTO auth.users(id) VALUES ('{OWNER}');
    INSERT INTO public.shopping_lists(id,owner_id,name) VALUES ('{LIST}','{OWNER}','048 lock fixture');
    """)
    try:
        for first in ("cancel", "effect"):
            marker, nonce, op = sql(f"""
            DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{OWNER}',false); END $$;
            WITH snap AS (SELECT (shoppingapp_sync.capture_list('{LIST}')).marker AS marker),
            n AS (SELECT gen_random_uuid() AS nonce)
            SELECT marker,nonce,shoppingapp_sync.operation_key('{OWNER}',marker,nonce) FROM snap CROSS JOIN n;
            """).split("|")
            payload = f"jsonb_build_object('nonce','{nonce}'::uuid)"
            args = f"'{marker}'::uuid,'{op}'::uuid,{payload}"
            cancel = f"SELECT (shoppingapp_sync.cancel_zero_effect({args})).state;"
            # This fixture records the first effect under the same lock. It is
            # not evidence that archive/tombstone writers are implemented.
            effect = f"""
            DO $$ DECLARE prior shoppingapp_sync.intent; BEGIN
              prior := shoppingapp_sync.lock_intent({args});
              IF prior.state='pending' THEN
                UPDATE shoppingapp_sync.intent SET effects=1,state='partial'
                WHERE owner_id=prior.owner_id AND operation_id=prior.operation_id;
              END IF;
            END $$;
            """
            commands = {"cancel": cancel, "effect": effect}
            second = "effect" if first == "cancel" else "cancel"

            def run(which, hold=False):
                return sql(f"""
                SET statement_timeout='10s';
                BEGIN;
                DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{OWNER}',true); END $$;
                {commands[which]}
                {"SELECT pg_sleep(3);" if hold else ""}
                COMMIT;
                """, "sync048-" + which)

            with ThreadPoolExecutor(max_workers=2) as pool:
                holder = pool.submit(run, first, True)
                wait_for("sync048-" + first, "wait_event='PgSleep'")
                contender = pool.submit(run, second)
                wait_for("sync048-" + second, "wait_event_type='Lock' AND wait_event='advisory'")
                holder.result()
                contender.result()
            expected = "cancelled|0" if first == "cancel" else "partial|1"
            actual = sql(f"SELECT state,effects FROM shoppingapp_sync.intent WHERE owner_id='{OWNER}' AND operation_id='{op}';")
            assert actual == expected, (first, actual, expected)
            print(f"{first} first: concurrent contender serialized; {actual}", flush=True)
        # A real legacy writer must finish before the activation row can be
        # updated. Roll back the switch: this workflow is a preparation test.
        def legacy_writer():
            return sql(f"""
            SET statement_timeout='10s';
            BEGIN;
            DO $$ BEGIN PERFORM set_config('request.jwt.claim.sub','{OWNER}',true); END $$;
            SELECT public.complete_e4_list(gen_random_uuid(),'{LIST}',0,'delete_list');
            SELECT pg_sleep(3);
            COMMIT;
            """, "sync048-legacy-writer")

        def activation_rehearsal():
            return sql("""
            SET statement_timeout='10s';
            BEGIN;
            UPDATE shoppingapp_sync.protocol SET phase='v2' WHERE singleton;
            ROLLBACK;
            """, "sync048-activation")

        with ThreadPoolExecutor(max_workers=2) as pool:
            writer = pool.submit(legacy_writer)
            wait_for("sync048-legacy-writer", "wait_event='PgSleep'")
            switch = pool.submit(activation_rehearsal)
            wait_for("sync048-activation", "wait_event_type='Lock'")
            writer.result()
            switch.result()
        assert sql("SELECT phase FROM shoppingapp_sync.protocol WHERE singleton;") == "legacy"
        assert sql(f"SELECT count(*) FROM public.shopping_lists WHERE id='{LIST}' AND deleted_at IS NOT NULL;") == "1"
        print("Activation drained a real legacy writer before acquiring exclusive protocol lock", flush=True)
    finally:
        sql(f"DELETE FROM public.e4_completion_receipts WHERE owner_id='{OWNER}'; DELETE FROM public.shopping_lists WHERE id='{LIST}'; DELETE FROM auth.users WHERE id='{OWNER}';")


if __name__ == "__main__":
    main()
