"""Diagnostic only; no managed target or actual data."""
import os
import re
import subprocess
from pathlib import Path
from uuid import uuid4

assert os.environ.get("PGHOST") == "127.0.0.1"
assert os.environ.get("PGDATABASE") == "shoppingapp_recovery_ci"
assert os.environ.get("PGPASSWORD") == "ci-only-disposable"

SCHEMAS = "('public','shoppingapp_internal','shoppingapp_sync','shoppingapp_deletion','shoppingapp_registration')"
API_ROLES = "ARRAY['anon','authenticated','service_role']"
PRED = f"n.nspname IN {SCHEMAS} AND p.prorettype NOT IN ('pg_catalog.trigger'::regtype,'pg_catalog.event_trigger'::regtype) AND p.prokind='f' AND NOT EXISTS(SELECT FROM pg_depend d WHERE d.classid='pg_catalog.pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')"
REL = f"n.nspname IN {SCHEMAS} AND c.relkind IN ('r','p')"


def sql(statement, role="postgres", error=None):
    p = subprocess.run(["psql","-X","-qAt","-w","-v","ON_ERROR_STOP=1","-U",role],
                       input=statement,text=True,capture_output=True,timeout=60)
    if error is not None:
        assert p.returncode and error in p.stderr, (p.returncode,p.stderr)
    else:
        assert p.returncode == 0,p.stderr
    return p.stdout.strip()


def capture(table):
    return f"""
    SET LOCAL search_path='';
    CREATE TABLE gate.{table} AS
      SELECT p.oid::regprocedure::text AS signature,
        CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END AS grantee,
        a.grantor=p.proowner AS owned_grant, a.is_grantable
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE {PRED} AND a.grantee<>p.proowner;
    DO $gate$ BEGIN
      IF EXISTS(SELECT FROM gate.{table} WHERE NOT owned_grant OR is_grantable OR grantee NOT IN ('PUBLIC','anon','authenticated','service_role'))
      THEN RAISE EXCEPTION 'Unexpected routine grant; refuse to change'; END IF;
    END $gate$;
    """


def grants(table, restore=False):
    verb = "GRANT" if restore else "REVOKE"
    direction = "TO" if restore else "FROM"
    return f"""DO $gate$ DECLARE g record; BEGIN
    FOR g IN SELECT * FROM gate.{table} ORDER BY signature,grantee LOOP
      EXECUTE format('{verb} EXECUTE ON FUNCTION %s {direction} %s',g.signature,g.grantee);
    END LOOP;
    END $gate$;"""


def closed():
    return f"""DO $gate$ BEGIN
    IF EXISTS(SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE {PRED} AND EXISTS(SELECT FROM unnest({API_ROLES}) r
        WHERE has_schema_privilege(r,n.oid,'USAGE') AND has_function_privilege(r,p.oid,'EXECUTE')))
    THEN RAISE EXCEPTION 'Callable application routine remains'; END IF;
    END $gate$;"""


def guards(remove=False):
    if remove:
        action = """EXECUTE format('DROP TRIGGER sc83_gate_statement ON %s',t.rel);
                    EXECUTE format('DROP TRIGGER sc83_gate_row ON %s',t.rel);"""
    else:
        action = """IF NOT EXISTS(SELECT FROM pg_trigger WHERE tgrelid=t.oid AND tgname='sc83_gate_statement') THEN
          EXECUTE format('CREATE TRIGGER sc83_gate_statement BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION gate.guard()',t.rel);
          EXECUTE format('ALTER TABLE %s ENABLE ALWAYS TRIGGER sc83_gate_statement',t.rel);
          EXECUTE format('CREATE TRIGGER sc83_gate_row BEFORE INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION gate.guard()',t.rel);
          EXECUTE format('ALTER TABLE %s ENABLE ALWAYS TRIGGER sc83_gate_row',t.rel);
        END IF;"""
    return f"""SET LOCAL search_path='';
    DO $gate$ DECLARE t record; BEGIN
      FOR t IN SELECT c.oid,c.oid::regclass AS rel FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE {REL} ORDER BY c.oid LOOP
        {action}
      END LOOP;
    END $gate$;"""


def acl():
    return sql(f"""SET search_path=''; SELECT coalesce(jsonb_agg(jsonb_build_array(signature,grantee,grantor,is_grantable) ORDER BY signature,grantee,grantor),'[]'::jsonb)
      FROM (SELECT p.oid::regprocedure::text AS signature,a.grantee AS grantee,a.grantor AS grantor,a.is_grantable
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE {PRED}) x;""")


assert sql("SELECT phase='v2' FROM shoppingapp_sync.protocol;") == "t"
assert sql("SELECT NOT enabled FROM shoppingapp_sync.evidence_gc_control;") == "t"
owner,lid,iid = [str(uuid4()) for _ in range(3)]
sql(f"""
ALTER ROLE authenticator PASSWORD 'ci-only-disposable';
GRANT authenticated TO authenticator;
INSERT INTO auth.users(id) VALUES('{owner}');
INSERT INTO public.shopping_lists(id,owner_id,name) VALUES('{lid}','{owner}','SC83 fixture');
INSERT INTO public.shopping_items(id,list_id,name) VALUES('{iid}','{lid}','Original purchase');
""")
def original_rows():
    return sql(f"""SELECT jsonb_build_array(
       (SELECT to_jsonb(l)-'field_changed_at' FROM public.shopping_lists l WHERE id='{lid}'),
       (SELECT to_jsonb(i)-'field_changed_at' FROM public.shopping_items i WHERE id='{iid}'));""")
original=original_rows()
original_acl=acl()
legacy=f"SET ROLE authenticated; SET request.jwt.claim.sub='{owner}'; SELECT public.create_e4_list('{uuid4()}','SC83 forbidden','permanent');"

gate_head="""
BEGIN;
CREATE SCHEMA gate;
REVOKE ALL ON SCHEMA gate FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION gate.guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $fn$
BEGIN
 IF session_user <> 'postgres' OR current_setting('shoppingapp.sc83_operator',true) IS DISTINCT FROM 'on'
 THEN RAISE EXCEPTION 'SC83 maintenance' USING ERRCODE='55000'; END IF;
 IF TG_LEVEL='STATEMENT' THEN RETURN NULL; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION gate.guard() FROM PUBLIC,anon,authenticated,service_role;
"""
install=gate_head+capture("before_acl")+grants("before_acl")+guards()+closed()+"COMMIT;"
sql(install)
sql(legacy,"authenticator",error="permission denied")
sql(f"UPDATE public.shopping_lists SET name='blocked' WHERE id='{lid}';",error="SC83 maintenance")
assert original_rows()==original
assert sql(f"""SELECT count(*)=2*(SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE {REL})
  FROM pg_trigger WHERE tgname IN ('sc83_gate_row','sc83_gate_statement') AND tgenabled='A';""")=="t"
print("PASS entire 061 application schema gated and legacy ACL closed",flush=True)
# Cancellation must restore every routine ACL without altering user rows.
sql("BEGIN;"+grants("before_acl",True)+guards(True)+"DROP SCHEMA gate CASCADE; COMMIT;")
assert acl()==original_acl and original_rows()==original
print("PASS cancellation restores exact original routine ACL",flush=True)
sql(install)

# 062 has a strict v2 ACL preflight. Reopen original ACL only inside the
# uncommitted migration transaction; reclose the final ACL before COMMIT.
bodies=[]
for path in ["062_sc_ordinary_changes.sql","063_sc_composition.sql","064_sc_archive_import.sql","065_sc_close_legacy_writers.sql"]:
    raw=Path("cloud/drafts",path).read_text()
    assert len(re.findall(r"^begin;\s*$",raw,re.M|re.I))==1
    assert len(re.findall(r"^commit;\s*$",raw,re.M|re.I))==1
    bodies.append(re.sub(r"^(begin|commit);\s*$","",raw,flags=re.M|re.I))
prefix="BEGIN; SET LOCAL shoppingapp.sc83_operator='on'; SET LOCAL lock_timeout='5s';"+grants("before_acl",True)
sql(prefix+bodies[0]+"\nSELECT 1/0; COMMIT;",error="division by zero")
assert sql("SELECT to_regclass('shoppingapp_sync.sc_receipt') IS NULL;")=="t"
sql(legacy,"authenticator",error="permission denied")
assert original_rows()==original
print("PASS actual 062 failure rolls back while the committed gate stays closed",flush=True)
sql(prefix+"\n".join(bodies)+capture("after_acl")+grants("after_acl")+guards()+closed()+"SET CONSTRAINTS ALL IMMEDIATE; COMMIT;")
assert original_rows()==original
assert sql("SELECT to_regclass('shoppingapp_sync.sc_receipt') IS NOT NULL AND NOT enabled FROM shoppingapp_sync.evidence_gc_control;")=="t"
sql(legacy,"authenticator",error="permission denied")
sql(f"UPDATE public.shopping_lists SET name='blocked' WHERE id='{lid}';",error="SC83 maintenance")
print("PASS exact 062–065 atomically committed, writes still closed, data and GC preserved",flush=True)
sql("BEGIN;"+grants("after_acl",True)+guards(True)+"DROP SCHEMA gate CASCADE; SELECT shoppingapp_sync.assert_sc_write_surface(); COMMIT;")
sql(legacy,"authenticator",error="permission denied")
assert sql("SELECT count(*) FROM pg_trigger WHERE tgname IN ('sc83_gate_row','sc83_gate_statement');")=="0"
assert sql("SELECT has_function_privilege('authenticated','public.push_e4_account_changes_v3(uuid,integer,jsonb)','execute');")=="t"
assert original_rows()==original
print("PASS release restores reviewed final grants, no temporary triggers, old writer still retired",flush=True)
