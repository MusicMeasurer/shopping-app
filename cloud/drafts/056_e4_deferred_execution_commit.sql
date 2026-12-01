-- Forward-only fix after the first real v2 HTTP COMMIT failed (42501).
-- The deferred constraint runs after the public SECURITY DEFINER writer has
-- returned, with the caller's role. Keep the invariant and private ACLs:
-- only the internal, argument-free trigger gets its schema owner's context.
begin;
set local lock_timeout='5s';

do $$
declare f oid:='shoppingapp_sync.ensure_execution_released()'::regprocedure;
begin
 perform shoppingapp_sync.assert_gc_operator();
 perform 1 from shoppingapp_sync.protocol where singleton and phase='v2' for update;
 if not found then raise exception '056 requires active v2'; end if;
 perform shoppingapp_sync.assert_v2_catalog(true);
 perform shoppingapp_sync.assert_gc_collector();
 if not exists(select from shoppingapp_sync.evidence_gc_control where singleton and not enabled)
 then raise exception '056 requires GC disabled'; end if;
 if exists(select from shoppingapp_sync.execution_context)
 then raise exception 'Unexpected execution context before 056'; end if;
 if not exists(select from pg_proc p
   join pg_namespace n on n.oid=p.pronamespace
   join pg_class c on c.oid='shoppingapp_sync.execution_context'::regclass
   where p.oid=f and p.proowner=n.nspowner and c.relowner=n.nspowner
   and c.relrowsecurity and not p.prosecdef
   and p.prorettype='pg_catalog.trigger'::regtype
   and p.proconfig=array['search_path=""']::text[]
   and md5(p.prosrc)='7edb82ee09a8a3791ca10da9864dbc17')
 then raise exception 'Unexpected 056 trigger owner/body/configuration'; end if;
 if (select count(*) from pg_trigger where tgfoid=f)<>1
 or not exists(select from pg_trigger where tgfoid=f
   and tgrelid='shoppingapp_sync.execution_context'::regclass
   and tgname='sync_execution_release' and tgtype=21
   and tgconstraint<>0 and tgdeferrable and tginitdeferred and tgenabled='O')
 then raise exception 'Unexpected 056 deferred constraint trigger'; end if;
 if exists(select from unnest(array['anon','authenticated','service_role']) r
   where has_schema_privilege(r,'shoppingapp_sync','usage')
   or has_function_privilege(r,f,'execute')
   or has_table_privilege(r,'shoppingapp_sync.execution_context','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
 then raise exception 'Private 056 ACL mismatch'; end if;
end;
$$;

alter function shoppingapp_sync.ensure_execution_released() security definer;

do $$
declare f oid:='shoppingapp_sync.ensure_execution_released()'::regprocedure;
begin
 if not exists(select from pg_proc p where p.oid=f and p.prosecdef
   and p.proconfig=array['search_path=""']::text[]
   and md5(p.prosrc)='7edb82ee09a8a3791ca10da9864dbc17')
 or exists(select from unnest(array['anon','authenticated','service_role']) r
   where has_schema_privilege(r,'shoppingapp_sync','usage')
   or has_function_privilege(r,f,'execute')
   or has_table_privilege(r,'shoppingapp_sync.execution_context','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
 then raise exception '056 postflight mismatch'; end if;
 perform shoppingapp_sync.assert_v2_catalog(true);
 perform shoppingapp_sync.assert_gc_collector();
end;
$$;
commit;
