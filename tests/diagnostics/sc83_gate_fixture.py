"""Synthetic SC-8.3 fence mechanism only. Never connects to managed databases."""
import os
import subprocess
import time

assert os.environ.get("PGHOST") == "127.0.0.1"
assert os.environ.get("PGDATABASE") == "sc83_disposable"
assert os.environ.get("PGPASSWORD") == "ci-only-disposable"


def cmd(role, statement):
    return ["psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
            "-U", role, "-c", statement]


def sql(role, statement, error=None):
    p = subprocess.run(cmd(role, statement), text=True, capture_output=True, timeout=15)
    if error is not None:
        assert p.returncode != 0 and error in p.stderr, (p.returncode, p.stderr)
    else:
        assert p.returncode == 0, p.stderr
    return p.stdout.strip()


def start(role, statement, app):
    return subprocess.Popen(cmd(role, statement), text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, env={**os.environ, "PGAPPNAME": app})


def wait_for(app, condition):
    for _ in range(50):
        value = sql("postgres", f"SELECT pid FROM pg_stat_activity WHERE application_name='{app}' AND {condition};")
        if value:
            return int(value)
        time.sleep(0.1)
    raise AssertionError(f"Fixture session failed to reach {condition}")


sql("postgres", """
CREATE ROLE sc83_operator LOGIN PASSWORD 'ci-only-disposable' NOSUPERUSER;
GRANT pg_signal_backend TO sc83_operator;
CREATE ROLE sc83_api LOGIN PASSWORD 'ci-only-disposable' NOSUPERUSER;
CREATE ROLE sc83_auth LOGIN PASSWORD 'ci-only-disposable' NOSUPERUSER;
CREATE SCHEMA app AUTHORIZATION sc83_operator;
CREATE SCHEMA auth AUTHORIZATION sc83_auth;
SET ROLE sc83_auth;
CREATE TABLE auth.users(id integer PRIMARY KEY);
INSERT INTO auth.users VALUES(1),(2);
GRANT USAGE ON SCHEMA auth TO sc83_operator;
GRANT REFERENCES ON auth.users TO sc83_operator;
RESET ROLE;
SET ROLE sc83_operator;
CREATE TABLE app.items(id integer PRIMARY KEY, owner_id integer REFERENCES auth.users ON DELETE CASCADE);
INSERT INTO app.items VALUES(1,1);
CREATE FUNCTION app.legacy_write() RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(83625);
  INSERT INTO app.items VALUES(2,1);
END
$fn$;
REVOKE ALL ON FUNCTION app.legacy_write() FROM PUBLIC;
GRANT USAGE ON SCHEMA app TO sc83_api;
GRANT EXECUTE ON FUNCTION app.legacy_write() TO sc83_api;
GRANT INSERT ON app.items TO sc83_api;
RESET ROLE;
""")
holder = start("postgres", "SELECT pg_advisory_lock(83625); SELECT pg_sleep(60);", "sc83-fixture-holder")
old = None
try:
    holder_pid = wait_for("sc83-fixture-holder", "wait_event='PgSleep'")
    old = start("sc83_api", "SELECT app.legacy_write();", "sc83-fixture-old")
    old_pid = wait_for("sc83-fixture-old", "wait_event_type='Lock' AND wait_event='advisory'")
    sql("sc83_operator", """
    BEGIN;
    SET LOCAL lock_timeout='3s';
    CREATE FUNCTION app.maintenance_guard() RETURNS trigger LANGUAGE plpgsql
    SET search_path=pg_catalog AS $fn$
    BEGIN
      IF session_user <> 'sc83_operator' OR
        current_setting('shoppingapp.maintenance_operator', true) IS DISTINCT FROM 'on' THEN
        RAISE EXCEPTION 'SC maintenance' USING ERRCODE='55000';
      END IF;
      IF TG_LEVEL='STATEMENT' THEN RETURN NULL; END IF;
      IF TG_OP='DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END
    $fn$;
    REVOKE ALL ON FUNCTION app.maintenance_guard() FROM PUBLIC;
    CREATE TRIGGER sc83_gate_statement BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
      ON app.items FOR EACH STATEMENT EXECUTE FUNCTION app.maintenance_guard();
    CREATE TRIGGER sc83_gate_row BEFORE INSERT OR UPDATE OR DELETE
      ON app.items FOR EACH ROW EXECUTE FUNCTION app.maintenance_guard();
    REVOKE EXECUTE ON FUNCTION app.legacy_write() FROM sc83_api;
    COMMIT;
    """)
    sql("sc83_api", "SELECT app.legacy_write();", error="permission denied")
    sql("sc83_api", "INSERT INTO app.items VALUES(3,1);", error="SC maintenance")
    sql("sc83_auth", "DELETE FROM auth.users WHERE id=1;", error="SC maintenance")
    sql("sc83_operator", "INSERT INTO app.items VALUES(3,1);", error="SC maintenance")
    print("PASS committed gate blocks new legacy RPC, direct DML, Auth cascade and non-opt-in owner")
    assert sql("sc83_operator", f"SELECT pg_terminate_backend(pid,5000) FROM pg_stat_activity WHERE pid={old_pid} AND usename='sc83_api' AND application_name='sc83-fixture-old';") == "t"
    old.communicate(timeout=10)
    assert old.returncode != 0
    assert sql("postgres", f"SELECT count(*) FROM pg_stat_activity WHERE pid={old_pid};") == "0"
    assert sql("postgres", f"SELECT pg_terminate_backend({holder_pid},5000);") == "t"
    holder.communicate(timeout=10)
    assert sql("sc83_operator", "SELECT count(*) FROM app.items;") == "1"
    print("PASS pre-admitted waiting old RPC drained; no effect")
    sql("sc83_operator", """
    BEGIN; SET LOCAL shoppingapp.maintenance_operator='on';
    INSERT INTO app.items VALUES(3,1);
    SELECT 1/0;
    COMMIT;
    """, error="division by zero")
    assert sql("sc83_operator", "SELECT count(*) FROM app.items;") == "1"
    sql("sc83_api", "INSERT INTO app.items VALUES(3,1);", error="SC maintenance")
    print("PASS failed migration rolled back, gate remains committed")
    sql("sc83_operator", """
    BEGIN;
    SET LOCAL shoppingapp.maintenance_operator='on';
    INSERT INTO app.items VALUES(3,1);
    CREATE OR REPLACE FUNCTION app.legacy_write() RETURNS void LANGUAGE plpgsql
      SET search_path=pg_catalog AS $fn$ BEGIN RAISE EXCEPTION 'retired'; END $fn$;
    REVOKE ALL ON FUNCTION app.legacy_write() FROM PUBLIC,sc83_api;
    CREATE FUNCTION app.new_write() RETURNS void LANGUAGE plpgsql SECURITY DEFINER
      SET search_path=pg_catalog AS $fn$ BEGIN INSERT INTO app.items VALUES(4,1); END $fn$;
    REVOKE ALL ON FUNCTION app.new_write() FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION app.new_write() TO sc83_api;
    REVOKE INSERT ON app.items FROM sc83_api;
    DROP TRIGGER sc83_gate_statement ON app.items;
    DROP TRIGGER sc83_gate_row ON app.items;
    DROP FUNCTION app.maintenance_guard();
    COMMIT;
    """)
    sql("sc83_api", "SELECT app.legacy_write();", error="permission denied")
    sql("sc83_api", "INSERT INTO app.items VALUES(5,1);", error="permission denied")
    sql("sc83_api", "SELECT app.new_write();")
    assert sql("sc83_operator", "SELECT array_agg(id ORDER BY id) FROM app.items;") == "{1,3,4}"
    sql("sc83_auth", "DELETE FROM auth.users WHERE id=1;")
    assert sql("sc83_operator", "SELECT count(*) FROM app.items;") == "0"
    print("PASS atomic release: only new writer admitted, Auth cascade restored")
finally:
    for p in (old,holder):
        if p is not None and p.poll() is None:
            p.kill()
            p.communicate()
