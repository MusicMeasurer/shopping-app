-- Preparation only. No API grants or cutover on installation.
begin;
create schema shoppingapp_sync;
revoke all on schema shoppingapp_sync from public, anon, authenticated;

create table shoppingapp_sync.retention (
 singleton boolean primary key default true check (singleton),
 days integer not null default 90 check (days between 1 and 3650),
 complete_since timestamptz not null default statement_timestamp()
);
insert into shoppingapp_sync.retention default values;

create table shoppingapp_sync.origin (
 owner_id uuid not null references auth.users(id) on delete cascade,
 marker uuid not null default gen_random_uuid(),
 list_id uuid not null,
 issued_at timestamptz not null default statement_timestamp(),
 snapshot jsonb not null check (jsonb_typeof(snapshot) = 'object'),
 primary key(owner_id,marker)
);
create index origin_expiry on shoppingapp_sync.origin(issued_at);
create table shoppingapp_sync.intent (
 owner_id uuid not null,
 operation_id uuid not null,
 marker uuid not null,
 payload jsonb not null check (jsonb_typeof(payload) = 'object'),
 state text not null check (state in ('pending','conflict','partial','done','cancelled')),
 effects bigint not null default 0 check (effects >= 0),
 terminal_at timestamptz,
 primary key(owner_id,operation_id),
 foreign key(owner_id,marker) references shoppingapp_sync.origin on delete cascade,
 check ((terminal_at is not null) = (state in ('done','cancelled'))),
 check (state <> 'cancelled' or effects = 0),
 check (state <> 'partial' or effects > 0)
);
create index intent_origin on shoppingapp_sync.intent(owner_id,marker);
create table shoppingapp_sync.object_result (
 owner_id uuid not null,
 operation_id uuid not null,
 item_id uuid not null,
 base_version bigint not null check (base_version >= 0),
 final_version bigint not null check (final_version >= base_version),
 outcome text not null check (outcome in ('archived','deleted','preserved')),
 archive_id uuid,
 archive_ordinal bigint,
 primary key(owner_id,operation_id,item_id),
 foreign key(owner_id,operation_id) references shoppingapp_sync.intent on delete cascade,
 check ((outcome='archived') = (archive_id is not null)),
 check ((archive_id is null) = (archive_ordinal is null))
);
create index result_lookup on shoppingapp_sync.object_result(owner_id,item_id,base_version);
create table shoppingapp_sync.conflict (
 owner_id uuid not null,
 operation_id uuid not null,
 conflict_id uuid not null default gen_random_uuid(),
 revision bigint not null default 1 check (revision > 0),
 observed jsonb not null,
 primary key(owner_id,operation_id,conflict_id),
 foreign key(owner_id,operation_id) references shoppingapp_sync.intent on delete cascade
);
create table shoppingapp_sync.evidence_dependency (
 owner_id uuid not null,
 operation_id uuid not null,
 evidence_operation_id uuid not null,
 item_id uuid not null,
 primary key(owner_id,operation_id,evidence_operation_id,item_id),
 foreign key(owner_id,operation_id) references shoppingapp_sync.intent on delete cascade,
 foreign key(owner_id,evidence_operation_id,item_id) references shoppingapp_sync.object_result deferrable initially deferred
);
create index dependency_evidence on shoppingapp_sync.evidence_dependency(owner_id,evidence_operation_id,item_id);
alter table shoppingapp_sync.retention enable row level security;
alter table shoppingapp_sync.origin enable row level security;
alter table shoppingapp_sync.intent enable row level security;
alter table shoppingapp_sync.object_result enable row level security;
alter table shoppingapp_sync.conflict enable row level security;
alter table shoppingapp_sync.evidence_dependency enable row level security;
revoke all on all tables in schema shoppingapp_sync from public,anon,authenticated;

-- Internal entry point for the v2 read/queue path. An existing pending
-- operation always retains its first marker. Only fresh intentions can use
-- the result of a later read.
create index origin_list_read on shoppingapp_sync.origin(owner_id,list_id,issued_at desc);
create function shoppingapp_sync.capture_list(p_list uuid)
returns shoppingapp_sync.origin language plpgsql set search_path='' as $$
declare
 actor uuid := auth.uid();
 locked_list public.shopping_lists;
 result shoppingapp_sync.origin;
 policy shoppingapp_sync.retention;
 body jsonb;
begin
 if current_setting('transaction_isolation') <> 'read committed' then
   raise exception 'Operation requires READ COMMITTED' using errcode='0A000';
 end if;
 if actor is null then raise exception 'Account unavailable' using errcode='42501'; end if;
 perform pg_advisory_xact_lock_shared(shoppingapp_deletion.lock_key(actor));
 if not shoppingapp_deletion.account_is_active() or not exists(select from auth.users where id=actor) then
   raise exception 'Account unavailable' using errcode='42501';
 end if;
 select * into strict policy from shoppingapp_sync.retention where singleton for share;
 select * into locked_list from public.shopping_lists
 where owner_id=actor and id=p_list and deleted_at is null for update;
 if not found then raise exception 'List unavailable' using errcode='42501'; end if;
 select jsonb_build_object('kind',locked_list.kind,'name',locked_list.name,'revision',locked_list.revision,
  'items',coalesce(jsonb_agg(jsonb_build_object('id',i.id,'version',i.version,'name',i.name,
     'purchased',i.purchased,'quantity',i.quantity,'unit',i.unit) order by i.id),'[]'::jsonb))
 into body from public.shopping_items i where i.list_id=p_list and i.deleted_at is null;
 select * into result from shoppingapp_sync.origin where owner_id=actor and list_id=p_list
 and issued_at >= greatest(policy.complete_since,clock_timestamp()-make_interval(days=>policy.days))
 and snapshot=body order by issued_at desc limit 1;
 if not found then
   insert into shoppingapp_sync.origin(owner_id,list_id,snapshot,issued_at)
   values(actor,p_list,body,clock_timestamp()) returning * into result;
 end if;
 return result;
end;
$$;

-- Domain-separated 128-bit key. The 32 raw hexadecimal digits are cast to uuid.
-- A fresh snapshot therefore cannot renew the same operation after receipt GC.
create function shoppingapp_sync.operation_key(p_owner uuid,p_marker uuid,p_nonce uuid)
returns uuid language sql immutable strict parallel safe set search_path='' as $$
 select left(encode(sha256(convert_to('shoppingapp-list-v2:'||p_owner::text||':'||
   p_marker::text||':'||p_nonce::text,'UTF8')),'hex'),32)::uuid
$$;

-- Preserve both old and new expiration boundaries at a policy change, even
-- between daily GC runs. Extending retention cannot revive an expired origin.
create function shoppingapp_sync.enforce_boundary() returns trigger
language plpgsql set search_path='' as $$
begin
 new.complete_since := greatest(old.complete_since,new.complete_since,
   clock_timestamp()-make_interval(days=>least(old.days,new.days)));
 return new;
end;
$$;
create trigger sync_retention_monotonic before update on shoppingapp_sync.retention
for each row execute function shoppingapp_sync.enforce_boundary();

create function shoppingapp_sync.collect()
returns void language plpgsql set search_path='' as $$
declare boundary timestamptz;
begin
 update shoppingapp_sync.retention set complete_since=greatest(complete_since,
   clock_timestamp()-make_interval(days=>days)) where singleton returning complete_since into strict boundary;
 delete from shoppingapp_sync.intent i using shoppingapp_sync.origin o
 where (i.owner_id,i.marker)=(o.owner_id,o.marker) and o.issued_at<boundary and i.terminal_at<boundary
 and not exists(select from shoppingapp_sync.evidence_dependency d
   where (d.owner_id,d.evidence_operation_id)=(i.owner_id,i.operation_id))
 and not exists(select from shoppingapp_sync.conflict c
   where (c.owner_id,c.operation_id)=(i.owner_id,i.operation_id));
 delete from shoppingapp_sync.origin o where o.issued_at<boundary and not exists
   (select from shoppingapp_sync.intent i where (i.owner_id,i.marker)=(o.owner_id,o.marker));
end;
$$;

-- Both cancellation and execution must call this before touching domain data.
create function shoppingapp_sync.lock_intent(p_marker uuid,p_operation uuid,p_payload jsonb)
returns shoppingapp_sync.intent language plpgsql set search_path='' as $$
declare
 actor uuid := auth.uid();
 policy shoppingapp_sync.retention;
 source shoppingapp_sync.origin;
 prior shoppingapp_sync.intent;
begin
 if current_setting('transaction_isolation') <> 'read committed' then
   raise exception 'Operation requires READ COMMITTED' using errcode='0A000';
 end if;
 if actor is null or p_operation is null or p_marker is null or jsonb_typeof(p_payload) is distinct from 'object' then
   raise exception 'Invalid operation' using errcode='22023';
 end if;
 if p_operation is distinct from shoppingapp_sync.operation_key(actor,p_marker,(p_payload->>'nonce')::uuid) then
   raise exception 'Invalid origin binding';
 end if;
 perform pg_advisory_xact_lock_shared(shoppingapp_deletion.lock_key(actor));
 if not shoppingapp_deletion.account_is_active() or not exists(select from auth.users where id=actor) then
   raise exception 'Account unavailable' using errcode='42501';
 end if;
 select * into strict policy from shoppingapp_sync.retention where singleton for share;
 select * into source from shoppingapp_sync.origin where owner_id=actor and marker=p_marker for share;
 if not found then raise exception 'Origin unavailable'; end if;
 perform pg_advisory_xact_lock(hashtextextended(actor::text || ':' || p_operation::text,48));
 select * into prior from shoppingapp_sync.intent where owner_id=actor and operation_id=p_operation for update;
 if found then
   if prior.marker <> p_marker or prior.payload <> p_payload then raise exception 'Immutable operation mismatch'; end if;
   if prior.terminal_at is not null then return prior; end if;
 end if;
 if source.issued_at < greatest(policy.complete_since,clock_timestamp()-make_interval(days=>policy.days)) then
   raise exception 'Origin expired; reconciliation required';
 end if;
 if prior.operation_id is null then
   insert into shoppingapp_sync.intent(owner_id,operation_id,marker,payload,state)
      values(actor,p_operation,p_marker,p_payload,'pending') returning * into prior;
 end if;
 return prior;
end;
$$;

create function shoppingapp_sync.cancel_zero_effect(p_marker uuid,p_operation uuid,p_payload jsonb)
returns shoppingapp_sync.intent language plpgsql set search_path='' as $$
declare prior shoppingapp_sync.intent;
begin
 prior := shoppingapp_sync.lock_intent(p_marker,p_operation,p_payload);
 if prior.terminal_at is null and prior.effects=0 then
   update shoppingapp_sync.intent set state='cancelled', terminal_at=clock_timestamp()
    where owner_id=prior.owner_id and operation_id=prior.operation_id returning * into prior;
   delete from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=prior.operation_id;
   delete from shoppingapp_sync.evidence_dependency where owner_id=prior.owner_id and operation_id=prior.operation_id;
 end if;
 return prior;
end;
$$;
-- Read-only inspection is deliberately separate from claiming an operation.
-- Missing evidence means unknown, never proof that zero effects occurred.
create function shoppingapp_sync.inspect_intent(p_marker uuid,p_operation uuid,p_nonce uuid)
returns jsonb language plpgsql set search_path='' as $$
declare
 actor uuid := auth.uid();
 policy shoppingapp_sync.retention;
 prior shoppingapp_sync.intent;
begin
 if current_setting('transaction_isolation') <> 'read committed' then
   raise exception 'Operation requires READ COMMITTED' using errcode='0A000';
 end if;
 if actor is null or p_marker is null or p_operation is null or p_nonce is null
    or p_operation is distinct from shoppingapp_sync.operation_key(actor,p_marker,p_nonce) then
   raise exception 'Invalid operation' using errcode='22023';
 end if;
 perform pg_advisory_xact_lock_shared(shoppingapp_deletion.lock_key(actor));
 if not shoppingapp_deletion.account_is_active() or not exists(select from auth.users where id=actor) then
   raise exception 'Account unavailable' using errcode='42501';
 end if;
 select * into strict policy from shoppingapp_sync.retention where singleton for share;
 -- Use the same lock as apply/cancel; never observe a provisional claim as
 -- a durable receipt, and never reserve or create the missing operation.
 perform pg_advisory_xact_lock(hashtextextended(actor::text || ':' || p_operation::text,48));
 select * into prior from shoppingapp_sync.intent
 where owner_id=actor and operation_id=p_operation and marker=p_marker;
 if not found then return jsonb_build_object('operation_id',p_operation,'state','unknown'); end if;
 return jsonb_build_object('operation_id',prior.operation_id,'state',prior.state,
   'effects',prior.effects,'terminal_at',prior.terminal_at);
end;
$$;

-- Candidate API contracts; keep execute revoked until the atomic protocol
-- cutover. No public claim/apply/cancel endpoint before payload validation and
-- real effect writers are implemented. The private relation is not exposed.
create function public.capture_e4_list_origin_v2(p_list uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare source shoppingapp_sync.origin;
begin
 source := shoppingapp_sync.capture_list(p_list);
 return jsonb_build_object('marker',source.marker,'owner_id',source.owner_id,
   'list_id',source.list_id,'issued_at',source.issued_at,'snapshot',source.snapshot);
end;
$$;
create function public.inspect_e4_list_intent_v2(p_marker uuid,p_operation uuid,p_nonce uuid)
returns jsonb language sql security definer set search_path='' as $$
 select shoppingapp_sync.inspect_intent(p_marker,p_operation,p_nonce)
$$;
revoke all on function public.capture_e4_list_origin_v2(uuid),
 public.inspect_e4_list_intent_v2(uuid,uuid,uuid) from public,anon,authenticated,service_role;
revoke all on schema shoppingapp_sync from service_role;
revoke all on all tables in schema shoppingapp_sync from service_role;
revoke all on all functions in schema shoppingapp_sync from public,anon,authenticated,service_role;
commit;
