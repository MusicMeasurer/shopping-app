-- Preparation only. No API grants or cutover on installation.
begin;
create schema shoppingapp_sync;
revoke all on schema shoppingapp_sync from public, anon, authenticated;

-- A transactional, irreversible gate for legacy destructive list writers.
-- Preparation leaves legacy available. Only the future reviewed cutover may
-- grant new mutation RPCs and move the singleton to v2 in the same transaction.
create table shoppingapp_sync.protocol (
 singleton boolean primary key default true check(singleton),
 phase text not null default 'legacy' check(phase in ('legacy','v2'))
);
insert into shoppingapp_sync.protocol default values;
alter table shoppingapp_sync.protocol enable row level security;
revoke all on shoppingapp_sync.protocol from public,anon,authenticated,service_role;

create function shoppingapp_sync.prevent_protocol_downgrade() returns trigger
language plpgsql set search_path='' as $$
begin
 if old.phase='v2' and new.phase is distinct from 'v2' then
   raise exception 'Legacy protocol cannot be re-enabled' using errcode='55000';
 end if;
 return new;
end;
$$;
create trigger sync_protocol_monotonic before update on shoppingapp_sync.protocol
for each row execute function shoppingapp_sync.prevent_protocol_downgrade();

-- Order: account deletion fence, protocol share, retention share (v2),
-- operation lock, sorted domain locks. Switching the singleton takes an
-- exclusive row lock and drains any transaction already holding a share.
create function shoppingapp_sync.require_protocol(p_expected text) returns void
language plpgsql set search_path='' as $$
declare
 actor uuid := auth.uid();
 actual text;
begin
 if actor is null then raise exception 'Account unavailable' using errcode='42501'; end if;
 perform pg_advisory_xact_lock_shared(shoppingapp_deletion.lock_key(actor));
 if not shoppingapp_deletion.account_is_active() or not exists(select from auth.users where id=actor) then
   raise exception 'Account unavailable' using errcode='42501';
 end if;
 select phase into strict actual from shoppingapp_sync.protocol where singleton for share;
 if actual is distinct from p_expected then
   raise exception 'Incompatible synchronization protocol' using errcode='55000';
 end if;
end;
$$;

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
-- The primary origin is already an FK of intent. A merge must additionally
-- retain its exact target origin for the lifetime of the parent receipt.
create table shoppingapp_sync.intent_plan (
 owner_id uuid not null,
 operation_id uuid not null,
 plan jsonb not null check(jsonb_typeof(plan)='object'),
 primary key(owner_id,operation_id),
 foreign key(owner_id,operation_id) references shoppingapp_sync.intent on delete cascade
);
alter table shoppingapp_sync.intent_plan enable row level security;
create table shoppingapp_sync.intent_target (
 owner_id uuid not null,
 operation_id uuid not null,
 marker uuid not null,
 primary key(owner_id,operation_id),
 foreign key(owner_id,operation_id) references shoppingapp_sync.intent on delete cascade,
 foreign key(owner_id,marker) references shoppingapp_sync.origin deferrable initially deferred
);
create index sync_intent_target_marker on shoppingapp_sync.intent_target(owner_id,marker);
alter table shoppingapp_sync.intent_target enable row level security;
create table shoppingapp_sync.object_result (
 owner_id uuid not null,
 operation_id uuid not null,
 item_id uuid not null,
 list_id uuid not null,
 base_version bigint not null check (base_version >= 0),
 final_version bigint not null check (final_version >= base_version),
 outcome text not null check (outcome in ('archived','deleted','preserved','moved','reconciled')),
 base_snapshot jsonb not null check(jsonb_typeof(base_snapshot)='object'),
 final_snapshot jsonb not null check(jsonb_typeof(final_snapshot)='object'),
 provenance text not null check(provenance in ('applied','equivalent','archive_priority','resolved')),
 archive_id uuid,
 archive_ordinal bigint,
 destination_list_id uuid,
 destination_item_id uuid,
 recorded_at timestamptz not null default clock_timestamp(),
 primary key(owner_id,operation_id,item_id),
 foreign key(owner_id,operation_id) references shoppingapp_sync.intent on delete cascade,
 check ((outcome='archived') = (archive_id is not null)),
 check ((archive_id is null) = (archive_ordinal is null)),
 check ((outcome='moved') = (destination_item_id is not null)),
 check ((destination_item_id is null) = (destination_list_id is null)),
 check (destination_item_id is null or destination_item_id<>item_id)
);
create index result_lookup on shoppingapp_sync.object_result(owner_id,item_id,base_version);
-- Service-only list outcome. The domain list and archive can outlive
-- (or be deleted independently of) the service receipt.
create table shoppingapp_sync.list_result (
 owner_id uuid not null,
 operation_id uuid not null,
 list_id uuid not null,
 base_revision bigint not null check(base_revision>=0),
 final_revision bigint not null check(final_revision>=base_revision),
 outcome text not null check(outcome in ('preserved','deleted','merged','reconciled')),
 target_list_id uuid,
 final_snapshot jsonb not null check(jsonb_typeof(final_snapshot)='object'),
 provenance text not null default 'applied' check(provenance in ('applied','equivalent','resolved')),
 primary key(owner_id,operation_id,list_id),
 foreign key(owner_id,operation_id) references shoppingapp_sync.intent on delete cascade,
 check ((outcome='merged')=(target_list_id is not null)),
 check (target_list_id is null or target_list_id<>list_id)
);
-- One current version per disputed object; list-level disputes use the
-- list ID itself with subject_kind=list. Conflict IDs remain stable.
create table shoppingapp_sync.list_evidence_dependency (
 owner_id uuid not null,
 operation_id uuid not null,
 evidence_operation_id uuid not null,
 list_id uuid not null,
 primary key(owner_id,operation_id,evidence_operation_id,list_id),
 foreign key(owner_id,operation_id) references shoppingapp_sync.intent on delete cascade,
 foreign key(owner_id,evidence_operation_id,list_id) references shoppingapp_sync.list_result deferrable initially deferred
);
create index sync_list_evidence_lookup on shoppingapp_sync.list_evidence_dependency(owner_id,evidence_operation_id,list_id);
alter table shoppingapp_sync.list_evidence_dependency enable row level security;

-- A private before-write witness exists only within an executing transaction.
-- A deferred constraint prevents a caller from accidentally committing it.
create table shoppingapp_sync.execution_context (
 owner_id uuid not null,
 operation_id uuid not null,
 transaction_id bigint not null,
 decision_id uuid,
 observed jsonb not null check(jsonb_typeof(observed)='object'),
 primary key(owner_id,operation_id),
 foreign key(owner_id,operation_id) references shoppingapp_sync.intent on delete cascade
);
alter table shoppingapp_sync.execution_context enable row level security;
create table shoppingapp_sync.conflict (
 owner_id uuid not null,
 operation_id uuid not null,
 conflict_id uuid not null default gen_random_uuid(),
 revision bigint not null default 1 check (revision > 0),
 list_id uuid not null,
 subject_kind text not null check(subject_kind in ('item','list')),
 subject_id uuid not null,
 observed jsonb not null check(jsonb_typeof(observed)='object'),
 choices jsonb not null check(jsonb_typeof(choices)='array'),
 primary key(owner_id,operation_id,conflict_id),
 unique(owner_id,operation_id,list_id,subject_kind,subject_id),
 foreign key(owner_id,operation_id) references shoppingapp_sync.intent on delete cascade
);
-- A decision receipt is keyed by a domain-separated stable decision ID.
-- Reservation of a new recovery UUID is not success. Actual domain writes
-- and a terminal receipt will be committed together by the 4.2/4.3 writer.
create table shoppingapp_sync.decision (
 owner_id uuid not null,
 operation_id uuid not null,
 decision_id uuid not null,
 conflict_id uuid not null,
 conflict_revision bigint not null check(conflict_revision>0),
 choice text not null,
 details jsonb not null default '{}'::jsonb check(jsonb_typeof(details)='object'),
 new_list_id uuid,
 new_item_id uuid,
 result jsonb,
 primary key(owner_id,operation_id,decision_id),
 foreign key(owner_id,operation_id) references shoppingapp_sync.intent on delete cascade,
 check ((choice='restore_list')=(new_list_id is not null)),
 check ((choice='restore_purchase')=(new_item_id is not null)),
 check (result is null or jsonb_typeof(result)='object')
);
alter table shoppingapp_sync.list_result enable row level security;
alter table shoppingapp_sync.decision enable row level security;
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
-- Proven effects of actual ordinary item mutations, never reconstructed
-- from historic receipts. No FK to domain rows: tombstones and evidence have
-- different lifetimes. Account deletion owns the cleanup.
create table shoppingapp_sync.item_effect (
 owner_id uuid not null references auth.users(id) on delete cascade,
 effect_operation_id uuid not null,
 list_id uuid not null,
 item_id uuid not null,
 action text not null check(action in ('add','update','delete')),
 before_version bigint,
 after_version bigint not null check(after_version>0),
 list_revision bigint not null check(list_revision>0),
 recorded_at timestamptz not null default clock_timestamp(),
 snapshot jsonb not null check(jsonb_typeof(snapshot)='object'),
 primary key(owner_id,effect_operation_id),
 unique(owner_id,list_id,item_id,after_version),
 check ((action='add' and before_version is null and after_version=1)
    or (action in ('update','delete') and before_version is not null
        and before_version>0 and after_version=before_version+1))
);
create index sync_item_effect_expiry on shoppingapp_sync.item_effect(recorded_at);
create table shoppingapp_sync.item_effect_dependency (
 owner_id uuid not null,
 operation_id uuid not null,
 effect_operation_id uuid not null,
 primary key(owner_id,operation_id,effect_operation_id),
 foreign key(owner_id,operation_id) references shoppingapp_sync.intent on delete cascade,
 foreign key(owner_id,effect_operation_id) references shoppingapp_sync.item_effect deferrable initially deferred
);
create index sync_item_effect_dependency_lookup on shoppingapp_sync.item_effect_dependency(owner_id,effect_operation_id);
alter table shoppingapp_sync.item_effect enable row level security;
alter table shoppingapp_sync.item_effect_dependency enable row level security;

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
 if exists(select from public.list_members where list_id=p_list and user_id<>actor)
 then raise exception 'Personal lists required' using errcode='42501'; end if;
 select jsonb_build_object('kind',locked_list.kind,'name',locked_list.name,'revision',locked_list.revision,
  'items',coalesce(jsonb_agg(jsonb_build_object('id',i.id,'version',i.version,'name',i.name,
     'purchased',i.purchased,'quantity',i.quantity,'unit',i.unit,'created_at',i.created_at) order by i.id),'[]'::jsonb))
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
   where (c.owner_id,c.operation_id)=(i.owner_id,i.operation_id))
 and not exists(select from shoppingapp_sync.list_evidence_dependency d
   where (d.owner_id,d.evidence_operation_id)=(i.owner_id,i.operation_id));
 delete from shoppingapp_sync.origin o where o.issued_at<boundary and not exists
   (select from shoppingapp_sync.intent i where (i.owner_id,i.marker)=(o.owner_id,o.marker))
 and not exists(select from shoppingapp_sync.intent_target t where (t.owner_id,t.marker)=(o.owner_id,o.marker));
 delete from shoppingapp_sync.item_effect e where e.recorded_at<boundary and not exists
   (select from shoppingapp_sync.item_effect_dependency d
    where (d.owner_id,d.effect_operation_id)=(e.owner_id,e.effect_operation_id));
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

create function shoppingapp_sync.cancel_locked(prior shoppingapp_sync.intent)
returns shoppingapp_sync.intent language plpgsql set search_path='' as $$
begin
 if prior.terminal_at is null and prior.effects=0 then
   update shoppingapp_sync.intent set state='cancelled', terminal_at=clock_timestamp()
    where owner_id=prior.owner_id and operation_id=prior.operation_id returning * into prior;
   delete from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=prior.operation_id;
   delete from shoppingapp_sync.decision where owner_id=prior.owner_id and operation_id=prior.operation_id and result is null;
   delete from shoppingapp_sync.evidence_dependency where owner_id=prior.owner_id and operation_id=prior.operation_id;
   delete from shoppingapp_sync.list_evidence_dependency where owner_id=prior.owner_id and operation_id=prior.operation_id;
   delete from shoppingapp_sync.execution_context where owner_id=prior.owner_id and operation_id=prior.operation_id;
   delete from shoppingapp_sync.item_effect_dependency where owner_id=prior.owner_id and operation_id=prior.operation_id;
 end if;
 return prior;
end;
$$;
create function shoppingapp_sync.cancel_zero_effect(p_marker uuid,p_operation uuid,p_payload jsonb)
returns shoppingapp_sync.intent language plpgsql set search_path='' as $$
begin
 return shoppingapp_sync.cancel_locked(shoppingapp_sync.lock_intent(p_marker,p_operation,p_payload));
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

-- Exact scope and freshness proof for every origin referenced by a new
-- mutation. Terminal receipts are read separately even when origin is old.
-- Future writers must validate each source/target before domain effects.
create function shoppingapp_sync.require_fresh_origin(p_marker uuid,p_list uuid)
returns shoppingapp_sync.origin language plpgsql set search_path='' as $$
declare
 actor uuid := auth.uid();
 policy shoppingapp_sync.retention;
 source shoppingapp_sync.origin;
begin
 if current_setting('transaction_isolation') <> 'read committed' then
   raise exception 'Operation requires READ COMMITTED' using errcode='0A000';
 end if;
 perform shoppingapp_sync.require_protocol('v2');
 select * into strict policy from shoppingapp_sync.retention where singleton for share;
 select * into source from shoppingapp_sync.origin
  where owner_id=actor and marker=p_marker and list_id=p_list for share;
 if not found then raise exception 'Origin scope unavailable' using errcode='42501'; end if;
 if source.issued_at < greatest(policy.complete_since,clock_timestamp()-make_interval(days=>policy.days)) then
   raise exception 'Origin expired; reconciliation required' using errcode='55000';
 end if;
 return source;
end;
$$;

create function shoppingapp_sync.origin_envelope(source shoppingapp_sync.origin)
returns jsonb language sql immutable strict set search_path='' as $$
 select jsonb_build_object('marker',source.marker,'owner_id',source.owner_id,
   'list_id',source.list_id,'issued_at',source.issued_at,'snapshot',source.snapshot)
$$;

-- Candidate API contracts; keep execute revoked until the atomic protocol
-- cutover. No public claim/apply/cancel endpoint before payload validation and
-- real effect writers are implemented. The private relation is not exposed.
create function public.capture_e4_list_origin_v2(p_list uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare source shoppingapp_sync.origin;
begin
 perform shoppingapp_sync.require_protocol('v2');
 source := shoppingapp_sync.capture_list(p_list);
 return shoppingapp_sync.origin_envelope(source);
end;
$$;

-- Capture both lists in a single transaction. The first list remains locked
-- while the second is captured; sorted UUID order matches existing merge.
-- No partial envelope can escape a failed capture of either list.
create function public.capture_e4_merge_origins_v2(p_source uuid,p_target uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 source shoppingapp_sync.origin;
 target shoppingapp_sync.origin;
begin
 if p_source is null or p_target is null or p_source=p_target then
   raise exception 'Invalid merge scope' using errcode='22023';
 end if;
 perform shoppingapp_sync.require_protocol('v2');
 if p_source<p_target then
   source := shoppingapp_sync.capture_list(p_source);
   target := shoppingapp_sync.capture_list(p_target);
 else
   target := shoppingapp_sync.capture_list(p_target);
   source := shoppingapp_sync.capture_list(p_source);
 end if;
 if exists(select from public.list_members where list_id in (p_source,p_target) and user_id<>auth.uid()) then
   raise exception 'Personal lists required' using errcode='42501';
 end if;
 return jsonb_build_object('source',shoppingapp_sync.origin_envelope(source),
   'target',shoppingapp_sync.origin_envelope(target));
end;
$$;
create function public.inspect_e4_list_intent_v2(p_marker uuid,p_operation uuid,p_nonce uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
 perform shoppingapp_sync.require_protocol('v2');
 return shoppingapp_sync.inspect_intent(p_marker,p_operation,p_nonce);
end;
$$;
-- Private scoped envelope for the future destructive writers. All scope,
-- mode and dependency IDs belong to the same immutable payload. Object
-- outcome/choice validation remains a separate contract before any apply.
create function shoppingapp_sync.lock_scoped_intent(p_marker uuid,p_operation uuid,p_payload jsonb)
returns shoppingapp_sync.intent language plpgsql set search_path='' as $$
declare
 prior shoppingapp_sync.intent;
 primary_origin shoppingapp_sync.origin;
 target_origin shoppingapp_sync.origin;
 source_list uuid;
 target_list uuid;
 target_marker uuid;
 mode_now text;
 dep record;
 item_dep record;
 step jsonb;
 seen uuid[];
 step_id uuid;
 saved_target uuid;
begin
 perform shoppingapp_sync.require_protocol('v2');
 if jsonb_typeof(p_payload) is distinct from 'object'
 or p_payload - array['nonce','mode','source','target','item_dependencies','expected','merge_choices'] <> '{}'::jsonb
 or jsonb_typeof(p_payload->'nonce') is distinct from 'string'
 or jsonb_typeof(p_payload->'mode') is distinct from 'string'
 or jsonb_typeof(p_payload->'source') is distinct from 'object'
 or (p_payload->'source') - array['list_id','marker'] <> '{}'::jsonb
 or jsonb_typeof(p_payload->'source'->'list_id') is distinct from 'string'
 or jsonb_typeof(p_payload->'source'->'marker') is distinct from 'string'
 or jsonb_typeof(p_payload->'item_dependencies') is distinct from 'object'
 then raise exception 'Invalid scoped intent payload' using errcode='22023'; end if;
 mode_now := p_payload->>'mode';
 source_list := (p_payload->'source'->>'list_id')::uuid;
 if source_list::text is distinct from p_payload->'source'->>'list_id'
 or p_marker::text is distinct from p_payload->'source'->>'marker'
 or (p_payload->>'nonce')::uuid::text is distinct from p_payload->>'nonce'
 or mode_now not in ('marked_only','all_purchased','none_purchased','archive_purchased','delete_list','merge')
 then raise exception 'Invalid scoped intent identity' using errcode='22023'; end if;
 if mode_now='merge' then
   if jsonb_typeof(p_payload->'target') is distinct from 'object'
   or (p_payload->'target') - array['list_id','marker'] <> '{}'::jsonb
   or jsonb_typeof(p_payload->'target'->'list_id') is distinct from 'string'
   or jsonb_typeof(p_payload->'target'->'marker') is distinct from 'string'
   then raise exception 'Invalid merge target' using errcode='22023'; end if;
   target_list := (p_payload->'target'->>'list_id')::uuid;
   target_marker := (p_payload->'target'->>'marker')::uuid;
   if target_list::text is distinct from p_payload->'target'->>'list_id'
   or target_marker::text is distinct from p_payload->'target'->>'marker'
   or target_list=source_list or target_marker=p_marker
   then raise exception 'Invalid merge target' using errcode='22023'; end if;
 elsif p_payload ? 'target' then
   raise exception 'Unexpected merge target' using errcode='22023';
 end if;
 -- Scope dependency keys by list, then item; reject unknown lists and
 -- malformed/duplicate step IDs rather than silently ignoring them.
 for dep in select key,value from jsonb_each(p_payload->'item_dependencies') loop
   if dep.key is distinct from source_list::text and dep.key is distinct from target_list::text
   or jsonb_typeof(dep.value) is distinct from 'object'
   then raise exception 'Invalid dependency scope' using errcode='22023'; end if;
   for item_dep in select key,value from jsonb_each(dep.value) loop
     if item_dep.key::uuid::text is distinct from item_dep.key
     or jsonb_typeof(item_dep.value) is distinct from 'array'
     then raise exception 'Invalid item dependency' using errcode='22023'; end if;
     if jsonb_array_length(item_dep.value)=0 then
       raise exception 'Empty dependency chain' using errcode='22023'; end if;
     seen := array[]::uuid[];
     for step in select value from jsonb_array_elements(item_dep.value) loop
       if jsonb_typeof(step) is distinct from 'string' then
         raise exception 'Invalid dependency identifier' using errcode='22023'; end if;
       step_id := (step#>>'{}')::uuid;
       if step_id::text is distinct from step#>>'{}' or step_id=any(seen) then
         raise exception 'Invalid or duplicate dependency identifier' using errcode='22023'; end if;
       seen := array_append(seen,step_id);
     end loop;
   end loop;
 end loop;
 prior := shoppingapp_sync.lock_intent(p_marker,p_operation,p_payload);
 select * into strict primary_origin from shoppingapp_sync.origin
 where owner_id=prior.owner_id and marker=prior.marker;
 if primary_origin.list_id is distinct from source_list then
   raise exception 'Origin scope unavailable' using errcode='42501'; end if;
 select marker into saved_target from shoppingapp_sync.intent_target
 where owner_id=prior.owner_id and operation_id=prior.operation_id;
 if prior.terminal_at is not null then
   -- Terminal replay uses the saved scope and immutable payload, not a
   -- newly captured origin. The FK retains the target until parent GC.
   if saved_target is distinct from target_marker then
     raise exception 'Stored intent scope mismatch' using errcode='55000'; end if;
   return prior;
 end if;
 if target_marker is not null then
   target_origin := shoppingapp_sync.require_fresh_origin(target_marker,target_list);
   if saved_target is not null and saved_target is distinct from target_marker then
     raise exception 'Stored intent scope mismatch' using errcode='55000'; end if;
   insert into shoppingapp_sync.intent_target(owner_id,operation_id,marker)
     values(prior.owner_id,prior.operation_id,target_origin.marker) on conflict do nothing;
 elsif saved_target is not null then
   raise exception 'Stored intent scope mismatch' using errcode='55000';
 end if;
 return prior;
end;
$$;

-- Called only by the actual mutation branch of the three reviewed writers.
-- The writer still holds its list lock. Do not acquire retention/protocol
-- locks here: the collector does not need domain locks and a fresh insert
-- is not eligible for collection. Replay branches never call this helper.
create function shoppingapp_sync.record_item_effect(p_operation uuid,p_list uuid,p_item uuid,
 p_action text,p_before bigint,p_after bigint,p_revision bigint)
returns void language plpgsql set search_path='' as $$
declare
 actor uuid := auth.uid();
 actual public.shopping_items;
 receipt public.item_operations;
begin
 -- Do not extend the personal-list contract to a member's shared writes.
 if not exists(select from public.shopping_lists where id=p_list and owner_id=actor
    and revision=p_revision and deleted_at is null) then
   return;
 end if;
 select * into strict actual from public.shopping_items where id=p_item and list_id=p_list;
 select * into strict receipt from public.item_operations where actor_id=actor and operation_id=p_operation;
 if receipt.list_id is distinct from p_list
 or receipt.result->>'operation_id' is distinct from p_operation::text
 or (receipt.result->>'list_revision')::bigint is distinct from p_revision
 or (receipt.result->>'item_version')::bigint is distinct from p_after
 or actual.version is distinct from p_after
 or (actual.deleted_at is not null) is distinct from (p_action='delete')
 then raise exception 'Item effect does not match committed mutation'; end if;
 insert into shoppingapp_sync.item_effect(owner_id,effect_operation_id,list_id,item_id,
    action,before_version,after_version,list_revision,snapshot)
 values(actor,p_operation,p_list,p_item,p_action,p_before,p_after,p_revision,
    jsonb_build_object('id',actual.id,'version',actual.version,'name',actual.name,
      'purchased',actual.purchased,'quantity',actual.quantity,'unit',actual.unit,
      'created_at',actual.created_at,'deleted',actual.deleted_at is not null));
end;
$$;

-- Common proof engine. Only private callers pass a locked intent and its
-- server-owned origin. The result is a proven snapshot, not an apply grant.
create function shoppingapp_sync.prove_item_chain(prior shoppingapp_sync.intent,
 source shoppingapp_sync.origin,p_item uuid,steps jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
 effect shoppingapp_sync.item_effect;
 step jsonb;
 previous jsonb;
 last_revision bigint;
begin
 if prior.terminal_at is not null or p_item is null
 or prior.owner_id is distinct from source.owner_id then
   raise exception 'Dependency intent unavailable' using errcode='55000'; end if;
 if jsonb_typeof(steps) is distinct from 'array' then
   raise exception 'Missing declared item dependencies' using errcode='22023';
 end if;
 if jsonb_array_length(steps)=0 then
   raise exception 'Empty dependency chain' using errcode='22023';
 end if;
 select value into previous from jsonb_array_elements(source.snapshot->'items')
 where value->>'id'=p_item::text;
 last_revision := (source.snapshot->>'revision')::bigint;
 if last_revision is null then raise exception 'Invalid origin snapshot'; end if;
 for step in select value from jsonb_array_elements(steps) loop
   if jsonb_typeof(step) is distinct from 'string' then
     raise exception 'Invalid dependency identifier' using errcode='22023';
   end if;
   select * into effect from shoppingapp_sync.item_effect
   where owner_id=prior.owner_id and effect_operation_id=(step#>>'{}')::uuid
     and list_id=source.list_id and item_id=p_item;
   if not found or effect.recorded_at<source.issued_at or effect.list_revision<=last_revision
     or effect.before_version is distinct from (previous->>'version')::bigint
     or coalesce((previous->>'deleted')::boolean,false)
     or (previous is null and effect.action<>'add')
     or (previous is not null and effect.action='add')
   then raise exception 'Item dependency not proven; reconciliation required' using errcode='55000'; end if;
   insert into shoppingapp_sync.item_effect_dependency(owner_id,operation_id,effect_operation_id)
      values(prior.owner_id,prior.operation_id,effect.effect_operation_id)
      on conflict do nothing;
   previous := effect.snapshot;
   last_revision := effect.list_revision;
 end loop;
 return previous;
end;
$$;

-- Foundation-only entry used by existing primary chain fixtures. New
-- destructive writers must use the scoped envelope and pin_scoped_item_chain.
create function shoppingapp_sync.pin_item_chain(p_marker uuid,p_operation uuid,p_payload jsonb,p_item uuid)
returns jsonb language plpgsql set search_path='' as $$
declare
 prior shoppingapp_sync.intent;
 source shoppingapp_sync.origin;
begin
 perform shoppingapp_sync.require_protocol('v2');
 prior := shoppingapp_sync.lock_intent(p_marker,p_operation,p_payload);
 select * into strict source from shoppingapp_sync.origin
 where owner_id=prior.owner_id and marker=prior.marker;
 return shoppingapp_sync.prove_item_chain(prior,source,p_item,prior.payload->'item_dependencies'->(p_item::text));
end;
$$;

create function shoppingapp_sync.pin_scoped_item_chain(p_marker uuid,p_operation uuid,p_payload jsonb,p_list uuid,p_item uuid)
returns jsonb language plpgsql set search_path='' as $$
declare
 prior shoppingapp_sync.intent;
 source shoppingapp_sync.origin;
begin
 prior := shoppingapp_sync.lock_scoped_intent(p_marker,p_operation,p_payload);
 select o.* into source from shoppingapp_sync.origin o
 where o.owner_id=prior.owner_id and o.list_id=p_list and
 (o.marker=prior.marker or exists(select from shoppingapp_sync.intent_target t
   where t.owner_id=prior.owner_id and t.operation_id=prior.operation_id and t.marker=o.marker));
 if not found then raise exception 'Origin scope unavailable' using errcode='42501'; end if;
 return shoppingapp_sync.prove_item_chain(prior,source,p_item,
   prior.payload->'item_dependencies'->(p_list::text)->(p_item::text));
end;
$$;

-- Reconstruct only proven local history, not the current cloud state.
-- Preserve the base list metadata/revision and distinguish dependent
-- tombstones from active items. A later domain writer must compare this
-- projection with the immutable requested outcome and the live rows.
create function shoppingapp_sync.project_proven_scope(prior shoppingapp_sync.intent,
 source shoppingapp_sync.origin)
returns jsonb language plpgsql set search_path='' as $$
declare
 by_id jsonb;
 dep record;
 proof jsonb;
 active_items jsonb;
 removed_items jsonb;
begin
 if prior.owner_id is distinct from source.owner_id or prior.terminal_at is not null then
   raise exception 'Dependency intent unavailable' using errcode='55000'; end if;
 select coalesce(jsonb_object_agg(value->>'id',value||jsonb_build_object('deleted',false)),'{}'::jsonb)
 into by_id from jsonb_array_elements(source.snapshot->'items');
 for dep in select key,value from jsonb_each(coalesce(
    prior.payload->'item_dependencies'->(source.list_id::text),'{}'::jsonb)) order by key loop
   proof := shoppingapp_sync.prove_item_chain(prior,source,dep.key::uuid,dep.value);
   by_id := jsonb_set(by_id,array[dep.key],proof,true);
 end loop;
 select coalesce(jsonb_agg(value order by key) filter(where value->>'deleted'='false'),'[]'::jsonb),
        coalesce(jsonb_agg(value order by key) filter(where value->>'deleted'='true'),'[]'::jsonb)
 into active_items,removed_items from jsonb_each(by_id);
 return jsonb_build_object('list_id',source.list_id,'marker',source.marker,
  'issued_at',source.issued_at,'base_revision',(source.snapshot->>'revision')::bigint,
  'kind',source.snapshot->'kind','name',source.snapshot->'name',
  'items',active_items,'removed_items',removed_items);
end;
$$;

-- All dependencies are validated and pinned in ONE transaction before any
-- destructive writer is allowed to proceed. No per-item network calls.
-- Failure rolls back the claim, target pin and any earlier successful proof
-- in this invocation. Terminal replay returns status, not a new projection.
create function shoppingapp_sync.prepare_scoped_intent(p_marker uuid,p_operation uuid,p_payload jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
 prior shoppingapp_sync.intent;
 source shoppingapp_sync.origin;
 target shoppingapp_sync.origin;
 result jsonb;
 source_projection jsonb;
 target_projection jsonb;
begin
 prior := shoppingapp_sync.lock_scoped_intent(p_marker,p_operation,p_payload);
 result := jsonb_build_object('operation_id',prior.operation_id,'state',prior.state,
   'effects',prior.effects,'terminal_at',prior.terminal_at);
 if prior.terminal_at is not null then return result; end if;
 select * into strict source from shoppingapp_sync.origin where owner_id=prior.owner_id and marker=prior.marker;
 source_projection := shoppingapp_sync.project_proven_scope(prior,source);
 result := result||jsonb_build_object('source',source_projection);
 if prior.payload->>'mode'='merge' then
   select o.* into strict target from shoppingapp_sync.intent_target t
   join shoppingapp_sync.origin o on (o.owner_id,o.marker)=(t.owner_id,t.marker)
   where t.owner_id=prior.owner_id and t.operation_id=prior.operation_id;
   target_projection := shoppingapp_sync.project_proven_scope(prior,target);
   if exists(select from jsonb_array_elements(source_projection->'items') a
      join jsonb_array_elements(target_projection->'items') b on a.value->>'id'=b.value->>'id')
   then raise exception 'Duplicate active identity across scopes; reconciliation required' using errcode='55000'; end if;
   result := result||jsonb_build_object('target',target_projection);
 end if;
 return result;
end;
$$;

-- User-visible expectation includes all active IDs and exact proven versions
-- and values. Ordering timestamps remain server provenance, not a client
-- assertion. JSONB equality rejects missing fields, extra IDs and changed
-- values; numeric JSON representation differences do not change quantity.
create function shoppingapp_sync.expected_scope(p_projection jsonb)
returns jsonb language sql immutable strict set search_path='' as $$
 select jsonb_build_object('name',p_projection->'name','kind',p_projection->'kind',
  'items',coalesce((select jsonb_object_agg(value->>'id',
     value - array['id','created_at','deleted']) from jsonb_array_elements(p_projection->'items')),'{}'::jsonb))
$$;

-- Derive the completion plan from the exact proven source, never from live
-- contents by list ID. No domain mutation is performed by this function.
create function shoppingapp_sync.plan_completion(p_mode text,p_source jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare planned jsonb;
begin
 if p_mode is null or p_mode not in ('marked_only','all_purchased','none_purchased','archive_purchased','delete_list')
 then raise exception 'Invalid completion mode' using errcode='22023'; end if;
 select coalesce(jsonb_agg(jsonb_build_object('item_id',value->'id','base_version',value->'version',
    'outcome',case when p_mode in ('all_purchased','archive_purchased')
       or (p_mode='marked_only' and (value->>'purchased')::boolean) then 'archived' else 'deleted' end,
    'snapshot',value) order by value->>'id'),'[]'::jsonb)
 into planned from jsonb_array_elements(p_source->'items')
 where p_mode<>'archive_purchased' or (value->>'purchased')::boolean;
 if jsonb_array_length(planned)=0 and p_mode<>'delete_list' then
   raise exception 'Nothing to complete in proven snapshot' using errcode='22023'; end if;
 return jsonb_build_object('items',planned,'list_outcome',
   case when p_mode='delete_list' or (p_source->>'kind'='oneoff' and p_mode<>'archive_purchased')
      then 'delete' else 'preserve' end);
end;
$$;

-- The existing domain merge policy: unique names are transferred unchanged,
-- duplicate groups require a chosen surviving ID; custom amount/unit/mark
-- is explicit, and only non-kept source items may be renamed to unused names.
-- Final destination IDs are intentionally not allocated by this planner.
create function shoppingapp_sync.plan_merge(p_source jsonb,p_target jsonb,p_choices jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
 all_items jsonb;
 group_row record;
 choice jsonb;
 kept jsonb;
 rename_row record;
 renamed_item jsonb;
 custom jsonb;
 used_keys text[];
 chosen_keys text[] := array[]::text[];
 new_key text;
 new_name text;
 amount numeric;
 result jsonb := '[]'::jsonb;
begin
 if jsonb_typeof(p_choices) is distinct from 'object' then
   raise exception 'Explicit merge choices required' using errcode='22023'; end if;
 select coalesce(jsonb_agg(value||jsonb_build_object('source_list_id',p_source->'list_id')),'[]'::jsonb)
 into all_items from jsonb_array_elements(p_source->'items');
 all_items := all_items||coalesce((select jsonb_agg(value||jsonb_build_object('source_list_id',p_target->'list_id'))
   from jsonb_array_elements(p_target->'items')),'[]'::jsonb);
 select coalesce(array_agg(distinct public.e4_item_name_key(value->>'name')),array[]::text[])
 into used_keys from jsonb_array_elements(all_items);
 if ''=any(used_keys) or array_position(used_keys,null) is not null then
   raise exception 'Invalid proven item name' using errcode='22023'; end if;
 for group_row in select public.e4_item_name_key(value->>'name') as name_key,
   jsonb_agg(value order by value->>'id') as members,count(*) as n
   from jsonb_array_elements(all_items) group by 1 order by 1
 loop
   if group_row.n=1 then
     result := result||group_row.members;
     continue;
   end if;
   chosen_keys := array_append(chosen_keys,group_row.name_key);
   choice := p_choices->group_row.name_key;
   if jsonb_typeof(choice) is distinct from 'object'
   or choice - array['keep_id','custom','renamed'] <> '{}'::jsonb
   or jsonb_typeof(choice->'keep_id') is distinct from 'string'
   or jsonb_typeof(choice->'renamed') is distinct from 'object'
   then raise exception 'Invalid or missing merge choice' using errcode='22023'; end if;
   select value into kept from jsonb_array_elements(group_row.members) where value->>'id'=choice->>'keep_id';
   if not found then raise exception 'Merge choice outside duplicate group' using errcode='22023'; end if;
   if choice ? 'custom' then
     custom := choice->'custom';
     if jsonb_typeof(custom) is distinct from 'object'
     or custom - array['quantity','unit','purchased'] <> '{}'::jsonb
     or not (custom ?& array['quantity','unit','purchased'])
     or jsonb_typeof(custom->'purchased') is distinct from 'boolean'
     or jsonb_typeof(custom->'quantity') not in ('number','null')
     or jsonb_typeof(custom->'unit') not in ('string','null')
     then raise exception 'Invalid custom merge attributes' using errcode='22023'; end if;
     amount := (custom->>'quantity')::numeric;
     if (amount is not null and (amount<=0 or amount>=1000000000 or amount<>round(amount,3)))
     or (custom->>'unit' is not null and (length(custom->>'unit') not between 1 and 30
         or btrim(custom->>'unit')<>custom->>'unit'))
     then raise exception 'Invalid custom merge attributes' using errcode='22023'; end if;
     kept := kept||custom;
   end if;
   result := result||jsonb_build_array(kept);
   for rename_row in select key,value from jsonb_each(choice->'renamed') order by key loop
     select value into renamed_item from jsonb_array_elements(group_row.members) where value->>'id'=rename_row.key;
     if not found or rename_row.key=choice->>'keep_id'
     or renamed_item->>'source_list_id' is distinct from p_source->>'list_id'
     or jsonb_typeof(rename_row.value) is distinct from 'string'
     then raise exception 'Invalid source rename choice' using errcode='22023'; end if;
     new_name := rename_row.value#>>'{}';
     new_key := public.e4_item_name_key(new_name);
     if length(new_name) not between 1 and 120 or new_name<>btrim(new_name)
     or new_key is null or new_key='' or new_key=any(used_keys)
     then raise exception 'Merge rename is not unique' using errcode='22023'; end if;
     used_keys := array_append(used_keys,new_key);
     result := result||jsonb_build_array(renamed_item||jsonb_build_object('name',new_name));
   end loop;
 end loop;
 if exists(select from jsonb_object_keys(p_choices) as k(key) where not (k.key=any(chosen_keys)))
 then raise exception 'Unexpected merge choice' using errcode='22023'; end if;
 return jsonb_build_object('items',result,'source_outcome','delete','target_outcome','preserve',
    'target_kind',p_target->'kind');
end;
$$;

-- Mandatory validated preparation for the future destructive writers.
-- The earlier scoped helpers are internal building blocks, not alternative
-- mutation entrypoints. A failed expectation rolls back this entire call.
create function shoppingapp_sync.prepare_list_intent(p_marker uuid,p_operation uuid,p_payload jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
 prepared jsonb;
 expected jsonb;
 planned_result jsonb;
begin
 if jsonb_typeof(p_payload->'expected') is distinct from 'object'
 or (p_payload->>'mode'='merge' and jsonb_typeof(p_payload->'merge_choices') is distinct from 'object')
 or (p_payload->>'mode'<>'merge' and p_payload ? 'merge_choices')
 then raise exception 'Invalid expected intent envelope' using errcode='22023'; end if;
 prepared := shoppingapp_sync.prepare_scoped_intent(p_marker,p_operation,p_payload);
 if prepared->>'state' in ('done','cancelled') then return prepared; end if;
 expected := jsonb_build_object('source',shoppingapp_sync.expected_scope(prepared->'source'));
 if p_payload->>'mode'='merge' then
   expected := expected||jsonb_build_object('target',shoppingapp_sync.expected_scope(prepared->'target'));
 end if;
 if p_payload->'expected' is distinct from expected then
   raise exception 'Expected snapshot not proven; reconciliation required' using errcode='55000'; end if;
 if p_payload->>'mode'='merge' then
   planned_result := shoppingapp_sync.plan_merge(prepared->'source',prepared->'target',p_payload->'merge_choices');
 else
   planned_result := shoppingapp_sync.plan_completion(p_payload->>'mode',prepared->'source');
 end if;
 insert into shoppingapp_sync.intent_plan(owner_id,operation_id,plan)
 values(auth.uid(),p_operation,planned_result) on conflict do nothing;
 if not exists(select from shoppingapp_sync.intent_plan ip where ip.owner_id=auth.uid() and ip.operation_id=p_operation and ip.plan=planned_result)
 then raise exception 'Immutable execution plan mismatch' using errcode='55000'; end if;
 perform shoppingapp_sync.capture_execution(
   shoppingapp_sync.lock_existing_intent(p_marker,p_operation,(p_payload->>'nonce')::uuid),null);
 return prepared||jsonb_build_object('plan',planned_result);
end;
$$;

-- Closed candidate cancellation path shares the scoped payload check. It
-- retains target provenance until the terminal receipt itself is collected.
create function shoppingapp_sync.cancel_scoped_intent(p_marker uuid,p_operation uuid,p_payload jsonb)
returns shoppingapp_sync.intent language plpgsql set search_path='' as $$
declare prior shoppingapp_sync.intent; status jsonb; nonce_now uuid;
begin
 perform shoppingapp_sync.require_protocol('v2');
 nonce_now:=(p_payload->>'nonce')::uuid;
 -- Inspect takes the same transaction lock before checking existence. For
 -- an existing receipt the original payload cannot be changed and its age
 -- is irrelevant to a zero-effect cancellation. An absent old request is
 -- not evidence of no effects and must pass fresh-claim validation.
 status:=shoppingapp_sync.inspect_intent(p_marker,p_operation,nonce_now);
 if status->>'state'<>'unknown' then
   prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,nonce_now);
   if prior.payload is distinct from p_payload then raise exception 'Immutable operation mismatch'; end if;
 else
   prior:=shoppingapp_sync.lock_scoped_intent(p_marker,p_operation,p_payload);
 end if;
 return shoppingapp_sync.cancel_locked(prior);
end;
$$;

-- Confirmed evidence cannot be rewritten. Deletion remains owned by
-- retention GC or the account deletion cascade, not by application roles.
create function shoppingapp_sync.reject_receipt_update() returns trigger
language plpgsql set search_path='' as $$
begin
 raise exception 'Confirmed receipt is immutable' using errcode='55000';
end;
$$;
create trigger sync_object_result_immutable before update on shoppingapp_sync.object_result
for each row execute function shoppingapp_sync.reject_receipt_update();
create trigger sync_list_result_immutable before update on shoppingapp_sync.list_result
for each row execute function shoppingapp_sync.reject_receipt_update();

-- Existing-only lock for explicit conflict resolution/inspection. An expired
-- origin is NOT refreshed, and this helper cannot create a missing intent.
-- Automatic apply must continue using prepare_list_intent and its freshness.
create function shoppingapp_sync.lock_existing_intent(p_marker uuid,p_operation uuid,p_nonce uuid)
returns shoppingapp_sync.intent language plpgsql set search_path='' as $$
declare
 actor uuid := auth.uid();
 prior shoppingapp_sync.intent;
begin
 if current_setting('transaction_isolation') <> 'read committed' then
   raise exception 'Operation requires READ COMMITTED' using errcode='0A000'; end if;
 perform shoppingapp_sync.require_protocol('v2');
 if p_marker is null or p_operation is null or p_nonce is null
 or p_operation is distinct from shoppingapp_sync.operation_key(actor,p_marker,p_nonce)
 then raise exception 'Invalid operation' using errcode='22023'; end if;
 perform 1 from shoppingapp_sync.retention where singleton for share;
 perform pg_advisory_xact_lock(hashtextextended(actor::text||':'||p_operation::text,48));
 select * into prior from shoppingapp_sync.intent where owner_id=actor and operation_id=p_operation for update;
 if not found or prior.marker is distinct from p_marker or prior.payload->>'nonce' is distinct from p_nonce::text
 then raise exception 'Existing intent unavailable' using errcode='55000'; end if;
 return prior;
end;
$$;

-- Recheck personal ownership and membership under sorted list locks. A
-- physically absent list is represented as unavailable, not a proof of
-- deletion. Never read or return a foreign list's contents.
create function shoppingapp_sync.observe_scope(prior shoppingapp_sync.intent)
returns jsonb language plpgsql set search_path='' as $$
declare
 ids uuid[];
 result jsonb;
begin
 if prior.owner_id is distinct from auth.uid() then raise exception 'Account unavailable' using errcode='42501'; end if;
 ids := array[(prior.payload->'source'->>'list_id')::uuid];
 if prior.payload->>'mode'='merge' then ids:=array_append(ids,(prior.payload->'target'->>'list_id')::uuid); end if;
 perform id from public.shopping_lists where id=any(ids) order by id for update;
 if exists(select from public.shopping_lists l where l.id=any(ids) and l.owner_id<>prior.owner_id)
 or exists(select from public.list_members m where m.list_id=any(ids) and m.user_id<>prior.owner_id)
 then raise exception 'Personal scope unavailable' using errcode='42501'; end if;
 -- All existing writers take the list lock; lock items in the same list/id
 -- order before testing a user decision. Include tombstones and versions.
 perform i.id from public.shopping_items i where i.list_id=any(ids) order by i.list_id,i.id for update;
 select jsonb_object_agg(x.id::text,case when l.id is null then jsonb_build_object('available',false)
 else jsonb_build_object('available',true,'revision',l.revision,'name',l.name,'kind',l.kind,
    'deleted',l.deleted_at is not null,'items',coalesce(
       (select jsonb_object_agg(i.id::text,jsonb_build_object('version',i.version,'name',i.name,
        'purchased',i.purchased,'quantity',i.quantity,'unit',i.unit,'deleted',i.deleted_at is not null))
        from public.shopping_items i where i.list_id=l.id),'{}'::jsonb)) end)
 into result from unnest(ids) x(id) left join public.shopping_lists l on l.id=x.id;
 return result;
end;
$$;

-- Lock scope once and capture actual pre-write state. No refresh of an
-- existing context in the same transaction for the same decision.
create function shoppingapp_sync.capture_execution(prior shoppingapp_sync.intent,p_decision uuid)
returns void language plpgsql set search_path='' as $$
declare previous shoppingapp_sync.execution_context;
begin
 if prior.terminal_at is not null then raise exception 'Terminal intent cannot acquire effects' using errcode='55000'; end if;
 select * into previous from shoppingapp_sync.execution_context where owner_id=prior.owner_id and operation_id=prior.operation_id;
 if found and previous.transaction_id=txid_current() and previous.decision_id is not distinct from p_decision then return; end if;
 insert into shoppingapp_sync.execution_context(owner_id,operation_id,transaction_id,decision_id,observed)
 values(prior.owner_id,prior.operation_id,txid_current(),p_decision,shoppingapp_sync.observe_scope(prior))
 on conflict(owner_id,operation_id) do update set transaction_id=excluded.transaction_id,
 decision_id=excluded.decision_id,observed=excluded.observed;
end;
$$;

create function shoppingapp_sync.require_execution(prior shoppingapp_sync.intent)
returns shoppingapp_sync.execution_context language plpgsql set search_path='' as $$
declare witness shoppingapp_sync.execution_context;
begin
 select * into witness from shoppingapp_sync.execution_context where owner_id=prior.owner_id and operation_id=prior.operation_id
 and transaction_id=txid_current();
 if not found then raise exception 'Current execution witness required' using errcode='55000'; end if;
 return witness;
end;
$$;

create function shoppingapp_sync.release_execution(prior shoppingapp_sync.intent)
returns void language sql set search_path='' as $$
 delete from shoppingapp_sync.execution_context where owner_id=prior.owner_id and operation_id=prior.operation_id
 and transaction_id=txid_current()
$$;

create function shoppingapp_sync.ensure_execution_released() returns trigger
language plpgsql set search_path='' as $$
begin
 if exists(select from shoppingapp_sync.execution_context where owner_id=new.owner_id and operation_id=new.operation_id)
 then raise exception 'Execution context must be released before commit' using errcode='55000'; end if;
 return null;
end;
$$;
create constraint trigger sync_execution_release after insert or update on shoppingapp_sync.execution_context
deferrable initially deferred for each row execute function shoppingapp_sync.ensure_execution_released();

-- The list locks acquired by capture_execution remain held. Reading one
-- item does not reconstruct the entire scope again for every batch item.
create function shoppingapp_sync.read_locked_item(prior shoppingapp_sync.intent,p_list uuid,p_item uuid)
returns jsonb language sql stable set search_path='' as $$
 select jsonb_build_object('version',i.version,'name',i.name,'purchased',i.purchased,
 'quantity',i.quantity,'unit',i.unit,'deleted',i.deleted_at is not null)
 from public.shopping_items i join public.shopping_lists l on l.id=i.list_id
 where i.id=p_item and i.list_id=p_list and l.owner_id=prior.owner_id
$$;


-- Internal result insertion: caller is the trusted domain writer in the
-- SAME transaction as archive/tombstone/feed. Values are checked against
-- the immutable original expected snapshot and actual server rows. This
-- does not synthesize evidence from a historical archive by name.
create function shoppingapp_sync.record_object_result(p_marker uuid,p_operation uuid,p_nonce uuid,
 p_list uuid,p_item uuid,p_outcome text,p_archive uuid,p_ordinal bigint,p_destination uuid)
returns shoppingapp_sync.object_result language plpgsql set search_path='' as $$
declare
 prior shoppingapp_sync.intent;
 saved shoppingapp_sync.object_result;
 witness shoppingapp_sync.execution_context;
 before_item jsonb;
 base jsonb;
 actual jsonb;
 target_list uuid;
 destination jsonb;
 scope_key text;
begin
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 select * into saved from shoppingapp_sync.object_result where owner_id=prior.owner_id and operation_id=p_operation and item_id=p_item;
 if found then
   if saved.list_id is distinct from p_list or saved.outcome is distinct from p_outcome
   or saved.archive_id is distinct from p_archive or saved.archive_ordinal is distinct from p_ordinal
   or saved.destination_item_id is distinct from p_destination
   then raise exception 'Immutable object receipt mismatch' using errcode='55000'; end if;
   return saved;
 end if;
 if prior.terminal_at is not null then raise exception 'Terminal intent cannot acquire effects' using errcode='55000'; end if;
 scope_key:=case when prior.payload->'source'->>'list_id'=p_list::text then 'source'
                 when prior.payload->'target'->>'list_id'=p_list::text then 'target' end;
 base:=prior.payload->'expected'->scope_key->'items'->(p_item::text);
 witness:=shoppingapp_sync.require_execution(prior);
 before_item:=witness.observed->(p_list::text)->'items'->(p_item::text);
 -- A previously unaccounted-for purchase may enter the result only by
 -- explicit resolution of its own versioned conflict, never by retry.
 if base is null then
   if scope_key is null or before_item->>'deleted' is distinct from 'false'
   or not exists(select from shoppingapp_sync.decision d join shoppingapp_sync.conflict c
       on (c.owner_id,c.operation_id,c.conflict_id)=(d.owner_id,d.operation_id,d.conflict_id)
       where d.owner_id=prior.owner_id and d.operation_id=p_operation and d.decision_id=witness.decision_id
       and d.result is null and c.revision=d.conflict_revision and c.list_id=p_list
       and c.subject_kind='item' and c.subject_id=p_item)
   then raise exception 'Object outside expected scope' using errcode='42501'; end if;
   base:=before_item-'deleted';
 end if;
 actual:=shoppingapp_sync.read_locked_item(prior,p_list,p_item);
 if actual is null or before_item is null or (actual->>'version')::bigint < (base->>'version')::bigint
 then raise exception 'Object result not confirmed' using errcode='55000'; end if;
 if p_outcome in ('archived','deleted','moved') then
   if actual->>'deleted' is distinct from 'true' or before_item->>'deleted' is distinct from 'false'
   or (actual->>'version')::bigint is distinct from (before_item->>'version')::bigint+1
   or (actual-array['deleted','version']) is distinct from (before_item-array['deleted','version'])
   then raise exception 'Object removal not confirmed' using errcode='55000'; end if;
 elsif p_outcome='preserved' then
   if actual->>'deleted' is distinct from 'false' or before_item->>'deleted' is distinct from 'false'
   or ((actual is distinct from before_item) and (actual->>'version')::bigint is distinct from (before_item->>'version')::bigint+1)
   then raise exception 'Object preservation not confirmed' using errcode='55000'; end if;
 else raise exception 'Invalid object outcome' using errcode='22023'; end if;
 if p_outcome='archived' then
   if not exists(select from public.e4_archive_completions c join public.e4_archive_items i on i.completion_id=c.id
      where c.id=p_archive and c.owner_id=prior.owner_id and c.operation_id=p_operation and c.source_list_id=p_list
      and i.ordinal=p_ordinal and i.source_item_id=p_item
      and i.name=actual->>'name' and i.quantity is not distinct from (actual->>'quantity')::numeric
      and i.unit is not distinct from actual->>'unit')
   then raise exception 'Archive provenance unavailable' using errcode='55000'; end if;
 elsif p_archive is not null or p_ordinal is not null then raise exception 'Unexpected archive reference' using errcode='22023'; end if;
 if p_outcome='moved' then
   target_list:=(prior.payload->'target'->>'list_id')::uuid;
   destination:=shoppingapp_sync.read_locked_item(prior,target_list,p_destination);
   if scope_key<>'source' or destination is null or destination->>'deleted' is distinct from 'false'
   or witness.observed->(target_list::text)->'items' ? p_destination::text
   or p_destination=p_item then raise exception 'Destination not confirmed' using errcode='55000'; end if;
 elsif p_destination is not null then raise exception 'Unexpected destination' using errcode='22023'; end if;
 insert into shoppingapp_sync.object_result(owner_id,operation_id,item_id,list_id,base_version,final_version,outcome,
  base_snapshot,final_snapshot,provenance,archive_id,archive_ordinal,destination_list_id,destination_item_id)
 values(prior.owner_id,p_operation,p_item,p_list,(base->>'version')::bigint,(actual->>'version')::bigint,p_outcome,
   base,actual,case when witness.decision_id is null then 'applied' else 'resolved' end,p_archive,p_ordinal,target_list,p_destination) returning * into saved;
 -- Confirmed destructive outcomes count even if the remaining steps conflict.
 update shoppingapp_sync.intent set effects=effects+case when p_outcome='preserved' and actual=before_item then 0 else 1 end,
 state=case when effects+case when p_outcome='preserved' and actual=before_item then 0 else 1 end>0 then 'partial' else state end
 where owner_id=prior.owner_id and operation_id=p_operation;
 return saved;
end;
$$;

-- Equivalent or archive-priority outcomes require an already retained,
-- explicit 048 receipt for the same object and scope. No historical guess.
create function shoppingapp_sync.reuse_object_result(p_marker uuid,p_operation uuid,p_nonce uuid,
 p_list uuid,p_item uuid,p_evidence uuid,p_priority boolean)
returns shoppingapp_sync.object_result language plpgsql set search_path='' as $$
declare
 prior shoppingapp_sync.intent;
 evidence shoppingapp_sync.object_result;
 saved shoppingapp_sync.object_result;
 base jsonb;
 scope_key text;
begin
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 select * into saved from shoppingapp_sync.object_result where owner_id=prior.owner_id and operation_id=p_operation and item_id=p_item;
 if found then
   if saved.list_id is distinct from p_list or saved.provenance is distinct from (case when p_priority then 'archive_priority' else 'equivalent' end)
   or not exists(select from shoppingapp_sync.evidence_dependency where owner_id=prior.owner_id and operation_id=p_operation
       and item_id=p_item and evidence_operation_id=p_evidence)
   then raise exception 'Immutable object receipt mismatch' using errcode='55000'; end if;
   return saved;
 end if;
 if prior.terminal_at is not null or p_evidence=p_operation or p_priority is null then
   raise exception 'Invalid evidence reuse' using errcode='55000'; end if;
 scope_key:=case when prior.payload->'source'->>'list_id'=p_list::text then 'source'
                 when prior.payload->'target'->>'list_id'=p_list::text then 'target' end;
 base:=prior.payload->'expected'->scope_key->'items'->(p_item::text);
 select * into evidence from shoppingapp_sync.object_result where owner_id=prior.owner_id and operation_id=p_evidence
   and item_id=p_item and list_id=p_list;
 if not found or base is null
 or (not p_priority and evidence.outcome='archived'
     and (evidence.final_snapshot-array['version','deleted','purchased']) is distinct from (base-array['version','purchased']))
 or (p_priority and evidence.outcome<>'archived')
 or evidence.final_version<=(base->>'version')::bigint
 or evidence.outcome not in ('archived','deleted')
 then raise exception 'Equivalent outcome not proven' using errcode='55000'; end if;
 if evidence.outcome='archived' and not exists(select from public.e4_archive_completions c
   join public.e4_archive_items i on i.completion_id=c.id where c.id=evidence.archive_id
   and c.owner_id=prior.owner_id and i.ordinal=evidence.archive_ordinal and i.source_item_id=p_item)
 then raise exception 'Archive provenance unavailable' using errcode='55000'; end if;
 perform shoppingapp_sync.require_execution(prior);
 if shoppingapp_sync.read_locked_item(prior,p_list,p_item) is distinct from evidence.final_snapshot
 or evidence.final_snapshot->>'deleted' is distinct from 'true'
 then raise exception 'Equivalent removal not confirmed' using errcode='55000'; end if;
 insert into shoppingapp_sync.object_result(owner_id,operation_id,item_id,list_id,base_version,final_version,outcome,
    base_snapshot,final_snapshot,provenance,archive_id,archive_ordinal)
 values(prior.owner_id,p_operation,p_item,p_list,(base->>'version')::bigint,evidence.final_version,evidence.outcome,
    base,evidence.final_snapshot,case when p_priority then 'archive_priority' else 'equivalent' end,evidence.archive_id,evidence.archive_ordinal)
 returning * into saved;
 insert into shoppingapp_sync.evidence_dependency(owner_id,operation_id,evidence_operation_id,item_id)
 values(prior.owner_id,p_operation,p_evidence,p_item);
 update shoppingapp_sync.intent set effects=effects+1,state='partial' where owner_id=prior.owner_id and operation_id=p_operation;
 return saved;
end;
$$;

create function shoppingapp_sync.record_list_result(p_marker uuid,p_operation uuid,p_nonce uuid,
 p_list uuid,p_outcome text,p_target uuid)
returns shoppingapp_sync.list_result language plpgsql set search_path='' as $$
declare
 prior shoppingapp_sync.intent;
 saved shoppingapp_sync.list_result;
 source shoppingapp_sync.origin;
 actual jsonb;
 live jsonb;
 witness shoppingapp_sync.execution_context;
 before_list jsonb;
begin
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 select * into saved from shoppingapp_sync.list_result where owner_id=prior.owner_id and operation_id=p_operation and list_id=p_list;
 if found then
   if saved.outcome is distinct from p_outcome or saved.target_list_id is distinct from p_target
   then raise exception 'Immutable list receipt mismatch' using errcode='55000'; end if;
   return saved;
 end if;
 if prior.terminal_at is not null then raise exception 'Terminal intent cannot acquire effects' using errcode='55000'; end if;
 select o.* into source from shoppingapp_sync.origin o where o.owner_id=prior.owner_id and o.list_id=p_list
 and (o.marker=prior.marker or exists(select from shoppingapp_sync.intent_target t where t.owner_id=prior.owner_id
   and t.operation_id=p_operation and t.marker=o.marker));
 if not found then raise exception 'List outside expected scope' using errcode='42501'; end if;
 witness:=shoppingapp_sync.require_execution(prior);
 before_list:=witness.observed->(p_list::text);
 live:=shoppingapp_sync.observe_scope(prior);
 actual:=live->(p_list::text);
 if actual->>'available' is distinct from 'true' or p_outcome is null or p_outcome not in ('preserved','deleted','merged')
 or (actual->>'deleted'='true') is distinct from (p_outcome<>'preserved')
 or (p_outcome='merged' and (prior.payload->>'mode'<>'merge' or p_list::text<>prior.payload->'source'->>'list_id'
   or p_target::text is distinct from prior.payload->'target'->>'list_id'
   or live->(p_target::text)->>'deleted' is distinct from 'false'))
 or (p_outcome<>'merged' and p_target is not null)
 then raise exception 'List result not confirmed' using errcode='55000'; end if;
 if p_outcome<>'preserved' and (before_list->>'available' is distinct from 'true'
   or before_list->>'deleted' is distinct from 'false'
   or (actual->>'revision')::bigint <= (before_list->>'revision')::bigint
   or exists(select from jsonb_each(actual->'items') where value->>'deleted'='false')
   or exists(select from jsonb_each(prior.payload->'expected'->(case when p_list::text=prior.payload->'source'->>'list_id' then 'source' else 'target' end)->'items') e
      where not exists(select from shoppingapp_sync.object_result r where r.owner_id=prior.owner_id and r.operation_id=p_operation
         and r.list_id=p_list and r.item_id=e.key::uuid))
   or exists(select from shoppingapp_sync.conflict c where c.owner_id=prior.owner_id and c.operation_id=p_operation
       and not exists(select from shoppingapp_sync.decision d where d.owner_id=c.owner_id and d.operation_id=c.operation_id
          and d.conflict_id=c.conflict_id and d.decision_id=witness.decision_id and d.result is null)))
 then raise exception 'List deletion has unresolved objects or no new effect' using errcode='55000'; end if;
 insert into shoppingapp_sync.list_result(owner_id,operation_id,list_id,base_revision,final_revision,outcome,target_list_id,final_snapshot,provenance)
 values(prior.owner_id,p_operation,p_list,(source.snapshot->>'revision')::bigint,(actual->>'revision')::bigint,p_outcome,p_target,actual,
 case when witness.decision_id is null then 'applied' else 'resolved' end)
 returning * into saved;
 update shoppingapp_sync.intent set effects=effects+case when p_outcome='preserved' then 0 else 1 end,
 state=case when effects+case when p_outcome='preserved' then 0 else 1 end>0 then 'partial' else state end
 where owner_id=prior.owner_id and operation_id=p_operation;
 return saved;
end;
$$;

-- Reuse an explicit list outcome rather than describing an existing
-- tombstone as a new effect. The 4.2 classifier must first account for
-- every planned item and independently check the expected final list fate.
create function shoppingapp_sync.reuse_list_result(p_marker uuid,p_operation uuid,p_nonce uuid,
 p_list uuid,p_evidence uuid,p_outcome text,p_target uuid)
returns shoppingapp_sync.list_result language plpgsql set search_path='' as $$
declare prior shoppingapp_sync.intent; evidence shoppingapp_sync.list_result; saved shoppingapp_sync.list_result;
 source shoppingapp_sync.origin; live jsonb;
begin
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 select * into saved from shoppingapp_sync.list_result where owner_id=prior.owner_id and operation_id=p_operation and list_id=p_list;
 if found then
   if saved.outcome is distinct from p_outcome or saved.target_list_id is distinct from p_target
   or saved.provenance<>'equivalent' or not exists(select from shoppingapp_sync.list_evidence_dependency
      where owner_id=prior.owner_id and operation_id=p_operation and evidence_operation_id=p_evidence and list_id=p_list)
   then raise exception 'Immutable list receipt mismatch' using errcode='55000'; end if;
   return saved;
 end if;
 if prior.terminal_at is not null or p_evidence=p_operation or p_outcome is null or p_outcome not in ('deleted','merged')
 then raise exception 'Invalid list evidence reuse' using errcode='55000'; end if;
 perform shoppingapp_sync.require_execution(prior);
 select o.* into source from shoppingapp_sync.origin o where o.owner_id=prior.owner_id and o.list_id=p_list
 and (o.marker=prior.marker or exists(select from shoppingapp_sync.intent_target t where t.owner_id=prior.owner_id
   and t.operation_id=p_operation and t.marker=o.marker));
 if not found then raise exception 'List outside expected scope' using errcode='42501'; end if;
 select * into evidence from shoppingapp_sync.list_result where owner_id=prior.owner_id and operation_id=p_evidence and list_id=p_list;
 if not found or evidence.outcome is distinct from p_outcome or evidence.target_list_id is distinct from p_target
 or evidence.final_revision<(source.snapshot->>'revision')::bigint
 then raise exception 'Equivalent list outcome not proven' using errcode='55000'; end if;
 live:=shoppingapp_sync.observe_scope(prior);
 if live->(p_list::text)->>'deleted' is distinct from 'true'
 or (live->(p_list::text)->>'revision')::bigint is distinct from evidence.final_revision
 or (p_outcome='merged' and (prior.payload->>'mode'<>'merge' or p_target::text is distinct from prior.payload->'target'->>'list_id'
   or live->(p_target::text)->>'deleted' is distinct from 'false'))
 then raise exception 'Equivalent list outcome not current' using errcode='55000'; end if;
 insert into shoppingapp_sync.list_result(owner_id,operation_id,list_id,base_revision,final_revision,outcome,target_list_id,final_snapshot,provenance)
 values(prior.owner_id,p_operation,p_list,(source.snapshot->>'revision')::bigint,evidence.final_revision,p_outcome,p_target,evidence.final_snapshot,'equivalent')
 returning * into saved;
 insert into shoppingapp_sync.list_evidence_dependency values(prior.owner_id,p_operation,p_evidence,p_list);
 update shoppingapp_sync.intent set effects=effects+1,state='partial' where owner_id=prior.owner_id and operation_id=p_operation;
 return saved;
end;
$$;

-- Item conflicts in ordinary completion depend on the exact item and
-- existence of its list, not on independent edits to a different item.
-- Merge and list-fate conflicts retain both complete scopes because
-- name uniqueness and final deletion depend on the other positions.
create function shoppingapp_sync.conflict_observation(prior shoppingapp_sync.intent,
 p_list uuid,p_kind text,p_subject uuid)
returns jsonb language plpgsql set search_path='' as $$
declare live jsonb; current_list jsonb; actual public.shopping_lists;
begin
 -- In a prepared batch the whole scope is already locked. Avoid a full
 -- scan of every item for each disputed item.
 if p_kind='item' and prior.payload->>'mode'<>'merge'
 and exists(select from shoppingapp_sync.execution_context where owner_id=prior.owner_id and operation_id=prior.operation_id and transaction_id=txid_current()) then
   if p_list::text is distinct from prior.payload->'source'->>'list_id' then raise exception 'Conflict scope unavailable' using errcode='42501'; end if;
   select * into actual from public.shopping_lists where id=p_list and owner_id=prior.owner_id;
   return jsonb_build_object('list_available',actual.id is not null,
      'list_deleted',case when actual.id is not null then to_jsonb(actual.deleted_at is not null) end,
      'item',shoppingapp_sync.read_locked_item(prior,p_list,p_subject));
 end if;
 live:=shoppingapp_sync.observe_scope(prior);
 if p_kind='list' or prior.payload->>'mode'='merge' then return live; end if;
 current_list:=live->(p_list::text);
 return jsonb_build_object('list_available',current_list->'available',
    'list_deleted',current_list->'deleted','item',current_list->'items'->(p_subject::text));
end;
$$;

-- Conflict publication is private; only the future domain classifier may
-- propose choices. Observations come from locked live rows, not a client.
create function shoppingapp_sync.publish_conflict(p_marker uuid,p_operation uuid,p_nonce uuid,
 p_list uuid,p_kind text,p_subject uuid,p_choices jsonb)
returns shoppingapp_sync.conflict language plpgsql set search_path='' as $$
declare
 prior shoppingapp_sync.intent;
 current_row shoppingapp_sync.conflict;
 live jsonb;
begin
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 if prior.terminal_at is not null or p_subject is null or p_kind is null or p_kind not in ('list','item')
 or jsonb_typeof(p_choices) is distinct from 'array' then raise exception 'Invalid conflict' using errcode='22023'; end if;
 if jsonb_array_length(p_choices)=0 or exists(select from jsonb_array_elements(p_choices) where jsonb_typeof(value)<>'string')
 or (select count(distinct value) from jsonb_array_elements(p_choices))<>jsonb_array_length(p_choices)
 then raise exception 'Invalid conflict choices' using errcode='22023'; end if;
 if p_list is null or (p_list::text is distinct from prior.payload->'source'->>'list_id'
      and p_list::text is distinct from prior.payload->'target'->>'list_id')
 or (p_kind='list' and p_subject<>p_list)
 then raise exception 'Conflict subject outside scope' using errcode='42501'; end if;
 live:=shoppingapp_sync.conflict_observation(prior,p_list,p_kind,p_subject);
 if p_kind='item' and
   coalesce((case when prior.payload->>'mode'='merge' then live->(p_list::text)->'items'->(p_subject::text) else live->'item' end),'null'::jsonb)='null'::jsonb
   and not (coalesce(prior.payload->'expected'->(case when prior.payload->'source'->>'list_id'=p_list::text then 'source' else 'target' end)->'items','{}') ? p_subject::text)
 then raise exception 'Conflict subject outside scope' using errcode='42501'; end if;
 insert into shoppingapp_sync.conflict(owner_id,operation_id,list_id,subject_kind,subject_id,observed,choices)
 values(prior.owner_id,p_operation,p_list,p_kind,p_subject,live,p_choices)
 on conflict(owner_id,operation_id,list_id,subject_kind,subject_id) do update
 set revision=shoppingapp_sync.conflict.revision+
     case when (shoppingapp_sync.conflict.observed,shoppingapp_sync.conflict.choices) is distinct from (excluded.observed,excluded.choices) then 1 else 0 end,
 observed=excluded.observed,choices=excluded.choices returning * into current_row;
 update shoppingapp_sync.intent set state=case when effects>0 then 'partial' else 'conflict' end
 where owner_id=prior.owner_id and operation_id=p_operation;
 return current_row;
end;
$$;

create function shoppingapp_sync.decision_key(p_owner uuid,p_operation uuid,p_conflict uuid,p_revision bigint,p_nonce uuid)
returns uuid language sql immutable strict set search_path='' as $$
 select left(encode(sha256(convert_to('shoppingapp-decision-v2:'||p_owner::text||':'||p_operation::text||':'||
 p_conflict::text||':'||p_revision::text||':'||p_nonce::text,'UTF8')),'hex'),32)::uuid
$$;

-- Explicit decision lock: an expired existing intent may be reconciled,
-- but an absent/GC'd one cannot be revived. Stale observation is rejected;
-- caller must publish an updated conflict before asking for another choice.
-- Reservation is not success, and no new list is created here.
create function shoppingapp_sync.begin_decision(p_marker uuid,p_operation uuid,p_nonce uuid,
 p_conflict uuid,p_revision bigint,p_decision_nonce uuid,p_choice text,p_details jsonb default '{}'::jsonb)
returns shoppingapp_sync.decision language plpgsql set search_path='' as $$
declare
 prior shoppingapp_sync.intent;
 current_row shoppingapp_sync.conflict;
 saved shoppingapp_sync.decision;
 id_now uuid;
 live jsonb;
begin
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 id_now:=shoppingapp_sync.decision_key(prior.owner_id,p_operation,p_conflict,p_revision,p_decision_nonce);
 if id_now is null or p_choice is null or jsonb_typeof(p_details) is distinct from 'object'
 then raise exception 'Invalid decision identity' using errcode='22023'; end if;
 select * into saved from shoppingapp_sync.decision where owner_id=prior.owner_id and operation_id=p_operation and decision_id=id_now;
 if found then
   if saved.choice is distinct from p_choice or saved.details is distinct from p_details
   then raise exception 'Immutable decision mismatch' using errcode='55000'; end if;
   if saved.result is not null then return saved; end if;
 end if;
 if prior.terminal_at is not null then raise exception 'Terminal intent cannot be resolved' using errcode='55000'; end if;
 select * into current_row from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=p_operation
 and conflict_id=p_conflict for update;
 if not found or current_row.revision is distinct from p_revision or not current_row.choices ? p_choice
 then raise exception 'Conflict version or choice changed' using errcode='55000'; end if;
 live:=shoppingapp_sync.conflict_observation(prior,current_row.list_id,current_row.subject_kind,current_row.subject_id);
 if live is distinct from current_row.observed then raise exception 'Conflict observation changed' using errcode='40001'; end if;
 if p_choice='restore_list' and (current_row.subject_kind<>'list'
 or live->(current_row.list_id::text)->>'available' is distinct from 'true'
 or live->(current_row.list_id::text)->>'deleted' is distinct from 'true')
 then raise exception 'Restoration requires confirmed deleted list' using errcode='55000'; end if;
 if saved.decision_id is null then
   insert into shoppingapp_sync.decision(owner_id,operation_id,decision_id,conflict_id,conflict_revision,choice,details,new_list_id,new_item_id)
   values(prior.owner_id,p_operation,id_now,p_conflict,p_revision,p_choice,p_details,case when p_choice='restore_list' then gen_random_uuid() end,
      case when p_choice='restore_purchase' then gen_random_uuid() end)
   returning * into saved;
 end if;
 perform shoppingapp_sync.capture_execution(prior,saved.decision_id);
 return saved;
end;
$$;

-- A terminal parent can be published only when all originally planned
-- objects and both required list outcomes are accounted for. The domain
-- writer determines semantic equivalence and validates actual choices.
create function shoppingapp_sync.finish_list_intent(p_marker uuid,p_operation uuid,p_nonce uuid)
returns shoppingapp_sync.intent language plpgsql set search_path='' as $$
declare prior shoppingapp_sync.intent; scope_name text; list_id_now uuid; mode_now text;
begin
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 if prior.terminal_at is not null then return prior; end if;
 if exists(select from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=p_operation)
 then raise exception 'Unresolved conflicts remain' using errcode='55000'; end if;
 if exists(select from shoppingapp_sync.decision where owner_id=prior.owner_id and operation_id=p_operation and result is null)
 then raise exception 'Unconfirmed decision remains' using errcode='55000'; end if;
 mode_now:=prior.payload->>'mode';
 if mode_now is null or jsonb_typeof(prior.payload->'expected') is distinct from 'object'
 then raise exception 'Prepared intent required' using errcode='55000'; end if;
 foreach scope_name in array (case when mode_now='merge' then array['source','target'] else array['source'] end) loop
   list_id_now:=(prior.payload->scope_name->>'list_id')::uuid;
   if not exists(select from shoppingapp_sync.list_result r where r.owner_id=prior.owner_id and r.operation_id=p_operation and r.list_id=list_id_now)
   or exists(select from jsonb_each(prior.payload->'expected'->scope_name->'items') x
      where (mode_now<>'archive_purchased' or (x.value->>'purchased')::boolean)
      and not exists(select from shoppingapp_sync.object_result r where r.owner_id=prior.owner_id
        and r.operation_id=p_operation and r.list_id=list_id_now and r.item_id=x.key::uuid))
   then raise exception 'Incomplete list receipt' using errcode='55000'; end if;
 end loop;
 perform shoppingapp_sync.release_execution(prior);
 update shoppingapp_sync.intent set state='done',terminal_at=clock_timestamp()
 where owner_id=prior.owner_id and operation_id=p_operation returning * into prior;
 return prior;
end;
$$;

-- Confirm the exact reservation in the SAME transaction as the domain
-- decision. A reserved ID alone is not a confirmed effect. A restoration
-- must actually create the independently allocated list, owned by actor.
-- The caller first calls begin_decision under the parent lock, then writes
-- domain rows, then commits the receipt. No arbitrary client result JSON.
create function shoppingapp_sync.finish_decision(p_marker uuid,p_operation uuid,p_nonce uuid,
 p_decision uuid)
returns shoppingapp_sync.decision language plpgsql set search_path='' as $$
declare prior shoppingapp_sync.intent; saved shoppingapp_sync.decision; current_row shoppingapp_sync.conflict;
 actual public.shopping_lists;
 recovered public.shopping_items;
begin
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 select * into saved from shoppingapp_sync.decision where owner_id=prior.owner_id and operation_id=p_operation and decision_id=p_decision for update;
 if not found then raise exception 'Decision reservation unavailable' using errcode='55000'; end if;
 if saved.result is not null then return saved; end if;
 if prior.terminal_at is not null then raise exception 'Terminal intent cannot be resolved' using errcode='55000'; end if;
 if (shoppingapp_sync.require_execution(prior)).decision_id is distinct from p_decision
 then raise exception 'Current decision execution required' using errcode='55000'; end if;
 select * into current_row from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=p_operation
   and conflict_id=saved.conflict_id for update;
 if not found or current_row.revision<>saved.conflict_revision then
   raise exception 'Conflict version or choice changed' using errcode='55000'; end if;
 if saved.choice='restore_list' then
   select * into actual from public.shopping_lists where id=saved.new_list_id and owner_id=prior.owner_id and deleted_at is null for update;
   if not found or actual.id=current_row.list_id or exists(select from public.list_members where list_id=actual.id and user_id<>prior.owner_id)
   then raise exception 'Restoration not confirmed' using errcode='55000'; end if;
   update shoppingapp_sync.decision set result=jsonb_build_object('choice',saved.choice,'new_list_id',actual.id)
   where owner_id=prior.owner_id and operation_id=p_operation and decision_id=p_decision returning * into saved;
   update shoppingapp_sync.intent set effects=effects+1,state='partial' where owner_id=prior.owner_id and operation_id=p_operation;
 elsif saved.choice='restore_purchase' then
   select i.* into recovered from public.shopping_items i join public.shopping_lists l on l.id=i.list_id
    where i.id=saved.new_item_id and i.list_id=current_row.list_id and i.deleted_at is null
      and l.owner_id=prior.owner_id and l.deleted_at is null;
   if not found or recovered.id=current_row.subject_id or current_row.subject_kind<>'item'
   or not exists(select from shoppingapp_sync.object_result where owner_id=prior.owner_id and operation_id=p_operation
      and item_id=current_row.subject_id and list_id=current_row.list_id and outcome='reconciled')
   then raise exception 'Purchase restoration not confirmed' using errcode='55000'; end if;
   update shoppingapp_sync.decision set result=jsonb_build_object('choice',saved.choice,'new_item_id',recovered.id)
   where owner_id=prior.owner_id and operation_id=p_operation and decision_id=p_decision returning * into saved;
   update shoppingapp_sync.intent set effects=effects+1,state='partial' where owner_id=prior.owner_id and operation_id=p_operation;
 else
   -- An ordinary decision must have a matching object/list receipt.
   if current_row.subject_kind='item' and not exists(select from shoppingapp_sync.object_result
     where owner_id=prior.owner_id and operation_id=p_operation and item_id=current_row.subject_id and list_id=current_row.list_id
      and (saved.choice not in ('preserve','delete','archive','move','accept_current')
           or outcome=case saved.choice when 'preserve' then 'preserved' when 'delete' then 'deleted' when 'archive' then 'archived' when 'move' then 'moved' when 'accept_current' then 'reconciled' end))
   or current_row.subject_kind='list' and not exists(select from shoppingapp_sync.list_result
     where owner_id=prior.owner_id and operation_id=p_operation and list_id=current_row.list_id
      and (saved.choice not in ('preserve','delete','merge','accept_current')
           or outcome=case saved.choice when 'preserve' then 'preserved' when 'delete' then 'deleted' when 'merge' then 'merged' when 'accept_current' then 'reconciled' end))
   then raise exception 'Decision outcome not confirmed' using errcode='55000'; end if;
   update shoppingapp_sync.decision set result=jsonb_build_object('choice',saved.choice,'subject_id',current_row.subject_id)
   where owner_id=prior.owner_id and operation_id=p_operation and decision_id=p_decision returning * into saved;
 end if;
 delete from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=p_operation and conflict_id=saved.conflict_id;
 -- Obsolete unexecuted reservations cannot block terminal completion.
 delete from shoppingapp_sync.decision where owner_id=prior.owner_id and operation_id=p_operation
  and conflict_id=saved.conflict_id and result is null;
 return saved;
end;
$$;

create function shoppingapp_sync.guard_decision_update() returns trigger
language plpgsql set search_path='' as $$
begin
 if old.result is not null or (to_jsonb(old)-'result') is distinct from (to_jsonb(new)-'result') or new.result is null
 then raise exception 'Confirmed decision is immutable' using errcode='55000'; end if;
 return new;
end;
$$;
create trigger sync_decision_immutable before update on shoppingapp_sync.decision
for each row execute function shoppingapp_sync.guard_decision_update();

-- Closed full-receipt read: unknown has no effects or child records.
create function public.inspect_e4_list_receipt_v2(p_marker uuid,p_operation uuid,p_nonce uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 result jsonb;
 actor uuid:=auth.uid();
begin
 perform shoppingapp_sync.require_protocol('v2');
 result:=shoppingapp_sync.inspect_intent(p_marker,p_operation,p_nonce);
 if result->>'state'='unknown' then return result; end if;
 return result||jsonb_build_object(
 'objects',coalesce((select jsonb_agg(to_jsonb(o)-array['owner_id','operation_id'] order by item_id)
    from shoppingapp_sync.object_result o where owner_id=actor and operation_id=p_operation),'[]'::jsonb),
 'lists',coalesce((select jsonb_agg(to_jsonb(l)-array['owner_id','operation_id'] order by list_id)
    from shoppingapp_sync.list_result l where owner_id=actor and operation_id=p_operation),'[]'::jsonb),
 'conflicts',coalesce((select jsonb_agg(to_jsonb(c)-array['owner_id','operation_id'] order by conflict_id)
    from shoppingapp_sync.conflict c where owner_id=actor and operation_id=p_operation),'[]'::jsonb),
 'decisions',coalesce((select jsonb_agg(to_jsonb(d)-array['owner_id','operation_id'] order by decision_id)
    from shoppingapp_sync.decision d where owner_id=actor and operation_id=p_operation),'[]'::jsonb));
end;
$$;
revoke all on function public.inspect_e4_list_receipt_v2(uuid,uuid,uuid) from public,anon,authenticated,service_role;

-- Catalog-only preflight. This does not activate anything. Final release
-- also needs behaviour tests, review of other writer paths and explicit
-- permission to migrate the selected environment.
create function shoppingapp_sync.assert_cutover_ready() returns void
language plpgsql set search_path='' as $$
declare role_name text; signature text; f oid; schema_owner oid;
begin
 select nspowner into strict schema_owner from pg_namespace where nspname='shoppingapp_sync';
 foreach role_name in array array['anon','authenticated','service_role'] loop
   if has_schema_privilege(role_name,'shoppingapp_sync','usage')
   or exists(select from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='shoppingapp_sync' and has_function_privilege(role_name,p.oid,'execute'))
   or exists(select from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='shoppingapp_sync' and c.relkind='r'
      and (not c.relrowsecurity or has_table_privilege(role_name,c.oid,'select,insert,update,delete,truncate')
      or has_any_column_privilege(role_name,c.oid,'select,insert,update')))
   then raise exception 'Private sync ACL not closed' using errcode='42501'; end if;
 end loop;
 foreach role_name in array array['anon','authenticated'] loop
   if has_table_privilege(role_name,'public.shopping_items','insert,update,delete,truncate')
   or has_any_column_privilege(role_name,'public.shopping_items','insert,update')
   or has_table_privilege(role_name,'public.shopping_lists','update,delete,truncate')
   or has_any_column_privilege(role_name,'public.shopping_lists','update')
   or has_table_privilege(role_name,'public.e4_archive_completions','insert,update,delete,truncate')
   or has_any_column_privilege(role_name,'public.e4_archive_completions','insert,update')
   or has_table_privilege(role_name,'public.e4_archive_items','insert,update,delete,truncate')
   or has_any_column_privilege(role_name,'public.e4_archive_items','insert,update')
   then raise exception 'Domain direct mutation ACL open' using errcode='42501'; end if;
 end loop;
 foreach signature in array array[
  'public.capture_e4_list_origin_v2(uuid)','public.capture_e4_merge_origins_v2(uuid,uuid)',
  'public.inspect_e4_list_intent_v2(uuid,uuid,uuid)','public.inspect_e4_list_receipt_v2(uuid,uuid,uuid)',
  'public.inspect_e4_removal_v2(uuid,uuid,uuid)',
  'public.apply_e4_list_intent_v2(uuid,uuid,jsonb)','public.cancel_e4_list_intent_v2(uuid,uuid,jsonb)',
  'public.resolve_e4_list_conflict_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)'
 ] loop
   f:=to_regprocedure(signature);
   if f is null then raise exception 'Required v2 endpoint missing: %',signature using errcode='55000'; end if;
   if not exists(select from pg_proc p where p.oid=f and p.proowner=schema_owner and p.prosecdef
       and p.proconfig=array['search_path=""']::text[])
   or has_function_privilege('anon',f,'execute') or has_function_privilege('authenticated',f,'execute')
   or has_function_privilege('service_role',f,'execute')
   then raise exception 'Unreviewed v2 endpoint: %',signature using errcode='42501'; end if;
 end loop;
end;
$$;

-- 4.2: real closed domain writers. No network request per item. All
-- mutations and durable receipts commit or roll back together. The public
-- candidates remain inaccessible until the reviewed 4.2/4.3 cutover.
create trigger sync_intent_plan_immutable before update on shoppingapp_sync.intent_plan
for each row execute function shoppingapp_sync.reject_receipt_update();

-- A removal must be caused by this transaction, not inferred from a
-- pre-existing tombstone. The existing feed triggers emit real domain events.
create function shoppingapp_sync.remove_v2_item(prior shoppingapp_sync.intent,p_list uuid,p_item uuid,
 p_outcome text,p_destination uuid default null)
returns shoppingapp_sync.object_result language plpgsql set search_path='' as $$
declare
 actual public.shopping_items;
 old_version bigint;
 rev bigint;
 nonce_now uuid:=(prior.payload->>'nonce')::uuid;
 archive_now uuid;
 ordinal_now bigint;
 feed_after bigint;
 reason_now text;
 target_name text;
begin
 perform shoppingapp_sync.require_execution(prior);
 select i.* into strict actual from public.shopping_items i join public.shopping_lists l on l.id=i.list_id
 where i.id=p_item and i.list_id=p_list and i.deleted_at is null and l.owner_id=prior.owner_id and l.deleted_at is null;
 old_version:=actual.version;
 if p_outcome not in ('archived','deleted','moved') then raise exception 'Invalid removal outcome'; end if;
 if p_outcome='archived' then
   select id into archive_now from public.e4_archive_completions where owner_id=prior.owner_id and operation_id=prior.operation_id;
   if not found then
     insert into public.e4_archive_completions(owner_id,source_list_id,source_list_name,operation_id)
     select prior.owner_id,p_list,l.name,prior.operation_id from public.shopping_lists l where l.id=p_list
     returning id into archive_now;
   end if;
   select coalesce(max(ordinal)+1,0) into ordinal_now from public.e4_archive_items where completion_id=archive_now;
   insert into public.e4_archive_items(completion_id,ordinal,source_item_id,name,quantity,unit)
   values(archive_now,ordinal_now,p_item,actual.name,actual.quantity,actual.unit);
 end if;
 select coalesce((select event_position from shoppingapp_internal.account_feed_positions where account_id=prior.owner_id),0) into feed_after;
 update public.shopping_items set deleted_at=now(),version=version+1 where id=p_item and version=old_version and deleted_at is null
 returning * into strict actual;
 update public.shopping_lists set revision=revision+1 where id=p_list returning revision into strict rev;
 insert into public.list_changes(list_id,revision,item_id,kind,snapshot)
 values(p_list,rev,p_item,'delete',jsonb_build_object('id',p_item,'name',actual.name,'version',actual.version,
  'purchased',actual.purchased,'quantity',actual.quantity,'unit',actual.unit,'deleted',true,'deleted_at',actual.deleted_at));
 reason_now:=case when prior.payload->>'mode'='merge' then 'merged' when prior.payload->>'mode'='delete_list' then 'deleted' else 'completed' end;
 if reason_now='merged' then select name into target_name from public.shopping_lists where id=(prior.payload->'target'->>'list_id')::uuid; end if;
 perform shoppingapp_internal.annotate_e4_removals(prior.owner_id,feed_after,p_list,prior.operation_id,reason_now,
   archive_now,(prior.payload->'target'->>'list_id')::uuid,target_name,p_item);
 return shoppingapp_sync.record_object_result(prior.marker,prior.operation_id,nonce_now,p_list,p_item,p_outcome,archive_now,ordinal_now,p_destination);
end;
$$;

create function shoppingapp_sync.remove_v2_list(prior shoppingapp_sync.intent,p_list uuid,p_target uuid default null)
returns shoppingapp_sync.list_result language plpgsql set search_path='' as $$
declare feed_after bigint; target_name text;
begin
 perform shoppingapp_sync.require_execution(prior);
 if exists(select from public.shopping_items where list_id=p_list and deleted_at is null) then
   raise exception 'List has unaccounted active purchases' using errcode='55000'; end if;
 select coalesce((select event_position from shoppingapp_internal.account_feed_positions where account_id=prior.owner_id),0) into feed_after;
 update public.shopping_lists set revision=revision+1,deleted_at=now() where id=p_list and owner_id=prior.owner_id and deleted_at is null;
 if not found then raise exception 'List deletion not confirmed' using errcode='55000'; end if;
 if p_target is not null then select name into target_name from public.shopping_lists where id=p_target; end if;
 perform shoppingapp_internal.annotate_e4_removals(prior.owner_id,feed_after,p_list,prior.operation_id,
  case when p_target is not null then 'merged' when prior.payload->>'mode'='delete_list' then 'deleted' else 'completed' end,
  null,p_target,target_name,null);
 return shoppingapp_sync.record_list_result(prior.marker,prior.operation_id,(prior.payload->>'nonce')::uuid,p_list,
    case when p_target is null then 'deleted' else 'merged' end,p_target);
end;
$$;

-- An ordinary deletion has its own real effect proof, distinct from an
-- archive or a merge. Equivalence is by identity/version, never by name.
create function shoppingapp_sync.reuse_ordinary_delete(prior shoppingapp_sync.intent,p_list uuid,p_item uuid)
returns boolean language plpgsql set search_path='' as $$
declare actual jsonb; base jsonb; e shoppingapp_sync.item_effect;
begin
 perform shoppingapp_sync.require_execution(prior);
 base:=prior.payload->'expected'->'source'->'items'->(p_item::text);
 actual:=shoppingapp_sync.read_locked_item(prior,p_list,p_item);
 if base is null or actual->>'deleted' is distinct from 'true' then return false; end if;
 select * into e from shoppingapp_sync.item_effect
 where owner_id=prior.owner_id and list_id=p_list and item_id=p_item and action='delete'
   and after_version=(actual->>'version')::bigint and before_version>=(base->>'version')::bigint
   and snapshot-array['id','created_at']=actual;
 if not found then return false; end if;
 insert into shoppingapp_sync.object_result(owner_id,operation_id,item_id,list_id,base_version,final_version,outcome,base_snapshot,final_snapshot,provenance)
 values(prior.owner_id,prior.operation_id,p_item,p_list,(base->>'version')::bigint,e.after_version,'deleted',base,actual,'equivalent');
 insert into shoppingapp_sync.item_effect_dependency values(prior.owner_id,prior.operation_id,e.effect_operation_id);
 update shoppingapp_sync.intent set effects=effects+1,state='partial' where owner_id=prior.owner_id and operation_id=prior.operation_id;
 return true;
end;
$$;

-- A deliberate acknowledgement of a tombstone without an equivalent
-- result is not a fabricated archive/deletion receipt. It records only the
-- actual observation and the explicit versioned user choice.
create function shoppingapp_sync.acknowledge_v2_item(prior shoppingapp_sync.intent,c shoppingapp_sync.conflict)
returns void language plpgsql set search_path='' as $$
declare actual jsonb; base jsonb; witness shoppingapp_sync.execution_context;
begin
 witness:=shoppingapp_sync.require_execution(prior);
 actual:=shoppingapp_sync.read_locked_item(prior,c.list_id,c.subject_id);
 base:=prior.payload->'expected'->'source'->'items'->(c.subject_id::text);
 if actual->>'deleted' is distinct from 'true' or base is null or witness.decision_id is null
 or actual is distinct from witness.observed->(c.list_id::text)->'items'->(c.subject_id::text)
 then raise exception 'Current tombstone acknowledgement unavailable' using errcode='55000'; end if;
 insert into shoppingapp_sync.object_result(owner_id,operation_id,item_id,list_id,base_version,final_version,outcome,base_snapshot,final_snapshot,provenance)
 values(prior.owner_id,prior.operation_id,c.subject_id,c.list_id,(base->>'version')::bigint,(actual->>'version')::bigint,'reconciled',base,actual,'resolved');
 -- Acknowledgement settles this object. It does not assert an archive or
 -- new deletion, but prevents claiming the entire intent was undone.
 update shoppingapp_sync.intent set effects=effects+1,state='partial' where owner_id=prior.owner_id and operation_id=prior.operation_id;
end;
$$;

create function shoppingapp_sync.acknowledge_v2_list(prior shoppingapp_sync.intent,c shoppingapp_sync.conflict)
returns void language plpgsql set search_path='' as $$
declare actual jsonb; src shoppingapp_sync.origin;
begin
 if (shoppingapp_sync.require_execution(prior)).decision_id is null then raise exception 'Decision witness required'; end if;
 actual:=shoppingapp_sync.observe_scope(prior)->(c.list_id::text);
 if actual->>'deleted' is distinct from 'true' then raise exception 'Current list tombstone unavailable' using errcode='55000'; end if;
 select * into strict src from shoppingapp_sync.origin where owner_id=prior.owner_id and marker=prior.marker and list_id=c.list_id;
 insert into shoppingapp_sync.list_result(owner_id,operation_id,list_id,base_revision,final_revision,outcome,final_snapshot,provenance)
 values(prior.owner_id,prior.operation_id,c.list_id,(src.snapshot->>'revision')::bigint,(actual->>'revision')::bigint,'reconciled',actual,'resolved');
 update shoppingapp_sync.intent set effects=effects+1,state='partial' where owner_id=prior.owner_id and operation_id=prior.operation_id;
end;
$$;

create function shoppingapp_sync.clear_v2_conflict(prior shoppingapp_sync.intent,p_list uuid,p_kind text,p_subject uuid)
returns void language plpgsql set search_path='' as $$
declare cid uuid;
begin
 delete from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=prior.operation_id
 and list_id=p_list and subject_kind=p_kind and subject_id=p_subject returning conflict_id into cid;
 if cid is not null then delete from shoppingapp_sync.decision where owner_id=prior.owner_id and operation_id=prior.operation_id and conflict_id=cid and result is null; end if;
end;
$$;

-- Derive the available choices from server state. Missing physical rows
-- cannot be made into fabricated tombstones: they need reconciliation.
create function shoppingapp_sync.completion_item_choices(prior shoppingapp_sync.intent,p_list uuid,p_item uuid)
returns jsonb language plpgsql set search_path='' as $$
declare actual jsonb; expected jsonb; l public.shopping_lists;
begin
 actual:=shoppingapp_sync.read_locked_item(prior,p_list,p_item);
 expected:=prior.payload->'expected'->'source'->'items'->(p_item::text);
 select * into l from public.shopping_lists where id=p_list and owner_id=prior.owner_id;
 if actual->>'deleted'='false' and l.deleted_at is null and l.id is not null then
   return '["preserve","delete","archive"]'::jsonb;
 elsif actual->>'deleted'='true' and expected is not null then
   if l.id is not null and l.deleted_at is null and exists(select from shoppingapp_sync.item_effect e
      where e.owner_id=prior.owner_id and e.list_id=p_list and e.item_id=p_item and e.action='delete'
      and e.after_version=(actual->>'version')::bigint) then
     return '["accept_current","restore_purchase"]'::jsonb;
   end if;
   return '["accept_current"]'::jsonb;
 end if;
 return '["reconcile"]'::jsonb;
end;
$$;

-- Archive takes priority over all later contradictory completion/delete
-- intentions. Emit existing semantic feed information once per newly
-- confirmed priority receipt; no new archive row or domain mutation.
create function shoppingapp_sync.notify_archive_priority(prior shoppingapp_sync.intent,p_list uuid,p_item uuid,p_archive uuid)
returns void language plpgsql set search_path='' as $$
declare pos bigint;
begin
 select coalesce((select event_position from shoppingapp_internal.account_feed_positions where account_id=prior.owner_id),0) into pos;
 perform shoppingapp_internal.append_account_feed_event(prior.owner_id,'item',p_list,p_item,true,null);
 perform shoppingapp_internal.annotate_e4_removals(prior.owner_id,pos,p_list,prior.operation_id,'archived',p_archive,null,null,p_item);
end;
$$;

-- Evaluate a single planned removal against the locked witness. Unchanged
-- results may proceed even if an independent version/mark changed without
-- affecting the selected fixed mode. Other edits require explicit choice.
create function shoppingapp_sync.apply_completion_item(prior shoppingapp_sync.intent,p_entry jsonb)
returns void language plpgsql set search_path='' as $$
declare
 l uuid:=(prior.payload->'source'->>'list_id')::uuid;
 item uuid:=(p_entry->>'item_id')::uuid;
 nonce_now uuid:=(prior.payload->>'nonce')::uuid;
 desired text:=p_entry->>'outcome';
 actual jsonb;
 base jsonb:=prior.payload->'expected'->'source'->'items'->(item::text);
 e shoppingapp_sync.object_result;
 priority_now boolean;
 mode_now text:=prior.payload->>'mode';
begin
 if exists(select from shoppingapp_sync.object_result where owner_id=prior.owner_id and operation_id=prior.operation_id and item_id=item) then return; end if;
 actual:=shoppingapp_sync.read_locked_item(prior,l,item);
 if actual->>'deleted'='true' then
   select * into e from shoppingapp_sync.object_result
   where owner_id=prior.owner_id and list_id=l and item_id=item and operation_id<>prior.operation_id and outcome='archived'
     and final_version=(actual->>'version')::bigint
   order by recorded_at,operation_id limit 1;
   if found then
     priority_now:=desired<>'archived' or (e.final_snapshot-array['version','deleted','purchased']) is distinct from (base-array['version','purchased']);
     perform shoppingapp_sync.reuse_object_result(prior.marker,prior.operation_id,nonce_now,l,item,e.operation_id,priority_now);
     perform shoppingapp_sync.clear_v2_conflict(prior,l,'item',item);
     if priority_now then perform shoppingapp_sync.notify_archive_priority(prior,l,item,e.archive_id); end if;
     return;
   end if;
   if desired='deleted' then
     select * into e from shoppingapp_sync.object_result
     where owner_id=prior.owner_id and list_id=l and item_id=item and operation_id<>prior.operation_id
       and outcome='deleted' and final_snapshot=actual and final_version>(base->>'version')::bigint
     order by recorded_at,operation_id limit 1;
     if found then
       perform shoppingapp_sync.reuse_object_result(prior.marker,prior.operation_id,nonce_now,l,item,e.operation_id,false);
       perform shoppingapp_sync.clear_v2_conflict(prior,l,'item',item); return;
     end if;
     if shoppingapp_sync.reuse_ordinary_delete(prior,l,item) then
       perform shoppingapp_sync.clear_v2_conflict(prior,l,'item',item); return;
     end if;
   end if;
 elsif actual->>'deleted'='false' and exists(select from public.shopping_lists where id=l and owner_id=prior.owner_id and deleted_at is null)
   and (actual->>'version')::bigint >= (base->>'version')::bigint
   and (actual-array['deleted','version','purchased'])=(base-array['version','purchased'])
   and (mode_now not in ('marked_only','archive_purchased') or actual->'purchased'=base->'purchased')
   and not exists(select from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=prior.operation_id and list_id=l and subject_kind='item' and subject_id=item)
 then
   perform shoppingapp_sync.remove_v2_item(prior,l,item,desired); return;
 end if;
 perform shoppingapp_sync.publish_conflict(prior.marker,prior.operation_id,nonce_now,l,'item',item,shoppingapp_sync.completion_item_choices(prior,l,item));
end;
$$;

-- Complete only the dependent list step. Unknown/new active items are
-- presented separately; a user-preserved item forces an explicit choice
-- to preserve the list rather than silently deleting it.
create function shoppingapp_sync.finish_completion_v2(prior shoppingapp_sync.intent)
returns void language plpgsql set search_path='' as $$
declare
 l uuid:=(prior.payload->'source'->>'list_id')::uuid;
 nonce_now uuid:=(prior.payload->>'nonce')::uuid;
 plan jsonb;
 actual jsonb;
 mode_now text:=prior.payload->>'mode';
 item record;
 evidence shoppingapp_sync.list_result;
 choices jsonb;
begin
 select ip.plan into strict plan from shoppingapp_sync.intent_plan ip where ip.owner_id=prior.owner_id and ip.operation_id=prior.operation_id;
 if exists(select from shoppingapp_sync.list_result where owner_id=prior.owner_id and operation_id=prior.operation_id and list_id=l) then
   if not exists(select from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=prior.operation_id)
   then perform shoppingapp_sync.finish_list_intent(prior.marker,prior.operation_id,nonce_now); end if;
   return;
 end if;
 actual:=shoppingapp_sync.observe_scope(prior)->(l::text);
 -- Discover new independent positions even while other planned items
 -- conflict. If one disappears independently, do not claim a new effect.
 if plan->>'list_outcome'='delete' and actual->>'deleted'='false' then
   for item in select key,value from jsonb_each(actual->'items') where value->>'deleted'='false' order by key loop
     if not (prior.payload->'expected'->'source'->'items' ? item.key)
     and not exists(select from shoppingapp_sync.object_result where owner_id=prior.owner_id and operation_id=prior.operation_id and item_id=item.key::uuid)
     and not exists(select from shoppingapp_sync.decision where owner_id=prior.owner_id and operation_id=prior.operation_id and new_item_id=item.key::uuid and result is not null)
     then perform shoppingapp_sync.publish_conflict(prior.marker,prior.operation_id,nonce_now,l,'item',item.key::uuid,'["preserve","delete","archive"]'); end if;
   end loop;
   for item in select subject_id from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=prior.operation_id and subject_kind='item'
      and not (prior.payload->'expected'->'source'->'items' ? subject_id::text)
      and actual->'items'->(subject_id::text)->>'deleted'='true' loop
     perform shoppingapp_sync.clear_v2_conflict(prior,l,'item',item.subject_id);
   end loop;
 end if;
 if exists(select from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=prior.operation_id and subject_kind='item') then return; end if;
 if actual->>'deleted'='true' then
   if plan->>'list_outcome'='delete' then
     select * into evidence from shoppingapp_sync.list_result where owner_id=prior.owner_id and operation_id<>prior.operation_id and list_id=l
       and outcome='deleted' and final_revision=(actual->>'revision')::bigint order by operation_id limit 1;
     if found then
       perform shoppingapp_sync.reuse_list_result(prior.marker,prior.operation_id,nonce_now,l,evidence.operation_id,'deleted',null);
       perform shoppingapp_sync.clear_v2_conflict(prior,l,'list',l);
       perform shoppingapp_sync.finish_list_intent(prior.marker,prior.operation_id,nonce_now); return;
     end if;
   end if;
   perform shoppingapp_sync.publish_conflict(prior.marker,prior.operation_id,nonce_now,l,'list',l,'["accept_current","restore_list"]'); return;
 elsif actual->>'available' is distinct from 'true' then
   perform shoppingapp_sync.publish_conflict(prior.marker,prior.operation_id,nonce_now,l,'list',l,'["reconcile"]'); return;
 end if;
 if plan->>'list_outcome'='preserve' then
   perform shoppingapp_sync.record_list_result(prior.marker,prior.operation_id,nonce_now,l,'preserved',null);
   perform shoppingapp_sync.clear_v2_conflict(prior,l,'list',l);
   perform shoppingapp_sync.finish_list_intent(prior.marker,prior.operation_id,nonce_now); return;
 end if;
 -- All active positions now have a resolved fate or are explicit recoveries.
 if exists(select from jsonb_each(actual->'items') where value->>'deleted'='false') then choices:='["preserve"]';
 elsif mode_now<>'delete_list' and actual->>'kind'<>'oneoff' then choices:='["preserve","delete"]';
 -- An explicit decision on an expired known item may settle that item,
 -- but must not silently renew the original dependent deletion of a list.
 elsif exists(select from shoppingapp_sync.origin o cross join shoppingapp_sync.retention p
      where o.owner_id=prior.owner_id and o.marker=prior.marker and p.singleton
      and o.issued_at<greatest(p.complete_since,clock_timestamp()-make_interval(days=>p.days)))
 then choices:='["preserve","delete"]';
 elsif exists(select from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=prior.operation_id and subject_kind='list') then choices:='["preserve","delete"]';
 else
   perform shoppingapp_sync.remove_v2_list(prior,l);
   perform shoppingapp_sync.finish_list_intent(prior.marker,prior.operation_id,nonce_now); return;
 end if;
 perform shoppingapp_sync.publish_conflict(prior.marker,prior.operation_id,nonce_now,l,'list',l,choices);
end;
$$;

-- An unchanged pair is merged atomically. A changed pair requires a new
-- explicit merge choice on a fresh pair, after cancelling this zero-effect
-- intention; never rebase the already approved choice silently.
create function shoppingapp_sync.apply_merge_v2(prior shoppingapp_sync.intent,p_plan jsonb)
returns void language plpgsql set search_path='' as $$
declare
 s uuid:=(prior.payload->'source'->>'list_id')::uuid;
 t uuid:=(prior.payload->'target'->>'list_id')::uuid;
 n uuid:=(prior.payload->>'nonce')::uuid;
 live jsonb;
 current_expected jsonb;
 scope_name text;
 lid uuid;
 row_now record;
 intended jsonb;
 new_id uuid;
begin
 live:=shoppingapp_sync.observe_scope(prior);
 -- A dependent merge may not overtake another unresolved destructive
 -- operation on either of its lists. Its own zero-effect replan remains
 -- possible, and unrelated lists are never blocked.
 if exists(select from shoppingapp_sync.intent i where i.owner_id=prior.owner_id and i.operation_id<>prior.operation_id
      and i.terminal_at is null and i.payload->>'mode'<>'merge'
      and i.payload->'source'->>'list_id' in (s::text,t::text)) then
   perform shoppingapp_sync.publish_conflict(prior.marker,prior.operation_id,n,s,'list',s,'["replan_merge"]'); return;
 end if;
 foreach scope_name in array array['source','target'] loop
   lid:=(prior.payload->scope_name->>'list_id')::uuid;
   current_expected:=jsonb_build_object('name',live->(lid::text)->'name','kind',live->(lid::text)->'kind',
       'items',coalesce((select jsonb_object_agg(key,value-'deleted') from jsonb_each(coalesce(live->(lid::text)->'items','{}')) where value->>'deleted'='false'),'{}'));
   if live->(lid::text)->>'deleted' is distinct from 'false' or current_expected is distinct from prior.payload->'expected'->scope_name then
     perform shoppingapp_sync.publish_conflict(prior.marker,prior.operation_id,n,s,'list',s,'["replan_merge"]'); return;
   end if;
 end loop;
 if exists(select from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=prior.operation_id) then return; end if;
 -- Remove discarded target duplicates first; then update kept target
 -- rows and copy kept source rows with independent destination IDs.
 for row_now in select key,value from jsonb_each(prior.payload->'expected'->'target'->'items') order by key loop
   select value into intended from jsonb_array_elements(p_plan->'items') where value->>'id'=row_now.key;
   if not found then perform shoppingapp_sync.remove_v2_item(prior,t,row_now.key::uuid,'deleted');
   else
     if (intended-array['id','created_at','deleted','source_list_id','version']) is distinct from (row_now.value-'version') then
       perform public.apply_e4_item_change(gen_random_uuid(),t,'update',row_now.key::uuid,intended->>'name',
        (intended->>'purchased')::boolean,(row_now.value->>'version')::bigint,(intended->>'quantity')::numeric,intended->>'unit');
     end if;
     perform shoppingapp_sync.record_object_result(prior.marker,prior.operation_id,n,t,row_now.key::uuid,'preserved',null,null,null);
   end if;
 end loop;
 for row_now in select key,value from jsonb_each(prior.payload->'expected'->'source'->'items') order by key loop
   select value into intended from jsonb_array_elements(p_plan->'items') where value->>'id'=row_now.key;
   if found then
     new_id:=gen_random_uuid();
     perform public.add_e4_ordered_item(gen_random_uuid(),t,new_id,intended->>'name',(intended->>'purchased')::boolean,
      (intended->>'quantity')::numeric,intended->>'unit',(intended->>'created_at')::timestamptz);
     perform shoppingapp_sync.remove_v2_item(prior,s,row_now.key::uuid,'moved',new_id);
   else perform shoppingapp_sync.remove_v2_item(prior,s,row_now.key::uuid,'deleted'); end if;
 end loop;
 perform shoppingapp_sync.remove_v2_list(prior,s,t);
 perform shoppingapp_sync.record_list_result(prior.marker,prior.operation_id,n,t,'preserved',null);
 perform shoppingapp_sync.finish_list_intent(prior.marker,prior.operation_id,n);
end;
$$;

create function public.apply_e4_list_intent_v2(p_marker uuid,p_operation uuid,p_payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 prepared jsonb;
 prior shoppingapp_sync.intent;
 n uuid:=(p_payload->>'nonce')::uuid;
 entry jsonb;
begin
 perform shoppingapp_sync.require_protocol('v2');
 prepared:=shoppingapp_sync.prepare_list_intent(p_marker,p_operation,p_payload);
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,n);
 if prior.terminal_at is null then
   if prior.payload->>'mode'='merge' then
     perform shoppingapp_sync.apply_merge_v2(prior,prepared->'plan');
   else
     for entry in select value from jsonb_array_elements(prepared->'plan'->'items') order by value->'snapshot'->>'created_at',value->>'item_id' loop
       perform shoppingapp_sync.apply_completion_item(prior,entry);
     end loop;
     perform shoppingapp_sync.finish_completion_v2(prior);
   end if;
   perform shoppingapp_sync.release_execution(prior);
 end if;
 return public.inspect_e4_list_receipt_v2(p_marker,p_operation,n);
end;
$$;

-- 4.3: closed cancellation RPC; same immutable payload and parent lock as
-- apply. A partial or terminal effect is never rolled back by cancellation.
create function public.cancel_e4_list_intent_v2(p_marker uuid,p_operation uuid,p_payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
 perform shoppingapp_sync.require_protocol('v2');
 if jsonb_typeof(p_payload->'expected') is distinct from 'object'
 or (p_payload->>'mode'='merge' and jsonb_typeof(p_payload->'merge_choices') is distinct from 'object')
 or (p_payload->>'mode'<>'merge' and p_payload ? 'merge_choices')
 then raise exception 'Invalid expected intent envelope' using errcode='22023'; end if;
 perform shoppingapp_sync.cancel_scoped_intent(p_marker,p_operation,p_payload);
 return public.inspect_e4_list_receipt_v2(p_marker,p_operation,(p_payload->>'nonce')::uuid);
end;
$$;
revoke all on function public.cancel_e4_list_intent_v2(uuid,uuid,jsonb) from public,anon,authenticated,service_role;

create function public.resolve_e4_list_conflict_v2(p_marker uuid,p_operation uuid,p_nonce uuid,
 p_conflict uuid,p_revision bigint,p_decision_nonce uuid,p_choice text,p_details jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 prior shoppingapp_sync.intent;
 c shoppingapp_sync.conflict;
 d shoppingapp_sync.decision;
 base jsonb;
 name_now text;
 kind_now text;
 position_now bigint;
 actual jsonb;
begin
 perform shoppingapp_sync.require_protocol('v2');
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 -- Choices with custom values are never silently coerced.
 if p_choice='restore_purchase' then
   if jsonb_typeof(p_details) is distinct from 'object' or p_details-array['name']<>'{}'::jsonb
      or (p_details ? 'name' and jsonb_typeof(p_details->'name') is distinct from 'string')
   then raise exception 'Invalid purchase recovery details' using errcode='22023'; end if;
 elsif p_choice='restore_list' then
   if jsonb_typeof(p_details) is distinct from 'object' or p_details-array['name','kind']<>'{}'::jsonb
      or (p_details ? 'name' and jsonb_typeof(p_details->'name') is distinct from 'string')
      or (p_details ? 'kind' and (jsonb_typeof(p_details->'kind') is distinct from 'string'
          or p_details->>'kind' not in ('permanent','oneoff')))
   then raise exception 'Invalid list recovery details' using errcode='22023'; end if;
 elsif p_details is distinct from '{}'::jsonb then raise exception 'Unexpected decision details' using errcode='22023'; end if;
 begin
   d:=shoppingapp_sync.begin_decision(p_marker,p_operation,p_nonce,p_conflict,p_revision,p_decision_nonce,p_choice,p_details);
 exception when serialization_failure then
   select * into strict c from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=p_operation and conflict_id=p_conflict;
   if prior.payload->>'mode'='merge' then
     perform shoppingapp_sync.publish_conflict(p_marker,p_operation,p_nonce,c.list_id,c.subject_kind,c.subject_id,'["replan_merge"]');
   elsif c.subject_kind='item' then
     perform shoppingapp_sync.publish_conflict(p_marker,p_operation,p_nonce,c.list_id,c.subject_kind,c.subject_id,
       shoppingapp_sync.completion_item_choices(prior,c.list_id,c.subject_id));
   else
     actual:=shoppingapp_sync.observe_scope(prior)->(c.list_id::text);
     perform shoppingapp_sync.publish_conflict(p_marker,p_operation,p_nonce,c.list_id,c.subject_kind,c.subject_id,
       case when actual->>'deleted'='true' then '["accept_current","restore_list"]'::jsonb
            when actual->>'available' is distinct from 'true' then '["reconcile"]'::jsonb
            when exists(select from jsonb_each(actual->'items') where value->>'deleted'='false') then '["preserve"]'::jsonb
            else '["preserve","delete"]'::jsonb end);
   end if;
   return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce);
 end;
 if d.result is not null then return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce); end if;
 select * into strict c from shoppingapp_sync.conflict where owner_id=prior.owner_id and operation_id=p_operation and conflict_id=p_conflict;
 if p_choice='replan_merge' and prior.payload->>'mode'='merge' and prior.effects=0 then
   -- Explicit abandonment of this choice; a new marker and new operation
   -- require a new confirmation. No partial merge is performed.
   update shoppingapp_sync.decision set result=jsonb_build_object('choice','replan_merge')
     where owner_id=prior.owner_id and operation_id=p_operation and decision_id=d.decision_id;
   perform shoppingapp_sync.cancel_locked(prior);
   return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce);
 end if;
 if prior.payload->>'mode'='merge' then raise exception 'Merge requires new explicit choices' using errcode='55000'; end if;
 if c.subject_kind='item' then
   if not shoppingapp_sync.completion_item_choices(prior,c.list_id,c.subject_id) ? p_choice then
     raise exception 'Item choice no longer applicable' using errcode='55000'; end if;
   if p_choice='preserve' then
     perform shoppingapp_sync.record_object_result(p_marker,p_operation,p_nonce,c.list_id,c.subject_id,'preserved',null,null,null);
   elsif p_choice in ('delete','archive') then
     perform shoppingapp_sync.remove_v2_item(prior,c.list_id,c.subject_id,case when p_choice='archive' then 'archived' else 'deleted' end);
   elsif p_choice in ('accept_current','restore_purchase') then
     perform shoppingapp_sync.acknowledge_v2_item(prior,c);
     if p_choice='restore_purchase' then
       base:=prior.payload->'expected'->'source'->'items'->(c.subject_id::text);
       name_now:=coalesce(p_details->>'name',base->>'name');
       if name_now is null or length(btrim(name_now)) not between 1 and 120 or public.e4_item_name_key(name_now)=''
       or exists(select from public.shopping_items where list_id=c.list_id and deleted_at is null and public.e4_item_name_key(name)=public.e4_item_name_key(name_now))
       then raise exception 'New purchase name conflicts; explicit unique name required' using errcode='22023'; end if;
       perform public.add_e4_ordered_item(gen_random_uuid(),c.list_id,d.new_item_id,btrim(name_now),false,
          (base->>'quantity')::numeric,base->>'unit',clock_timestamp());
     end if;
   else raise exception 'Explicit reconciliation required' using errcode='55000'; end if;
 else
   if p_choice='preserve' then
     perform shoppingapp_sync.record_list_result(p_marker,p_operation,p_nonce,c.list_id,'preserved',null);
   elsif p_choice='delete' then
     perform shoppingapp_sync.remove_v2_list(prior,c.list_id);
   elsif p_choice in ('accept_current','restore_list') then
     perform shoppingapp_sync.acknowledge_v2_list(prior,c);
     if p_choice='restore_list' then
       -- The original list remains a tombstone. Only the explicitly
       -- selected list metadata is restored, not archived/deleted items.
       -- The existing active-name trigger serializes colliding names.
       base:=prior.payload->'expected'->'source';
       name_now:=coalesce(p_details->>'name',base->>'name');
       kind_now:=coalesce(p_details->>'kind',base->>'kind');
       if name_now is null or length(btrim(name_now)) not between 1 and 120
          or name_now !~ '[^[:space:]]' or kind_now is null or kind_now not in ('permanent','oneoff')
       then raise exception 'Invalid list recovery metadata' using errcode='22023'; end if;
       select coalesce(max(position),-1)+1 into position_now
       from public.shopping_lists where owner_id=prior.owner_id and deleted_at is null;
       insert into public.shopping_lists(id,owner_id,name,kind,position)
       values(d.new_list_id,prior.owner_id,btrim(name_now),kind_now,position_now);
     end if;
   else raise exception 'Explicit reconciliation required' using errcode='55000'; end if;
 end if;
 perform shoppingapp_sync.finish_decision(p_marker,p_operation,p_nonce,d.decision_id);
 -- The chosen subject has been settled; the dependent list step uses a
 -- new in-transaction observation, not the pre-decision snapshot.
 perform shoppingapp_sync.release_execution(prior);
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 perform shoppingapp_sync.capture_execution(prior,null);
 perform shoppingapp_sync.finish_completion_v2(prior);
 perform shoppingapp_sync.release_execution(prior);
 return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce);
end;
$$;

revoke all on function public.apply_e4_list_intent_v2(uuid,uuid,jsonb),
 public.resolve_e4_list_conflict_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)
 from public,anon,authenticated,service_role;

-- Read-only evidence for a late ordinary edit/delete or type change.
-- The old ordinary RPC still refuses to resurrect a tombstone. The 4.3
-- queue can use this proof to distinguish archive priority, an explicit
-- independent recovery decision, and an unavailable/unknown origin.
-- Absence or a historical archive row alone never proves a result.
create function public.inspect_e4_removal_v2(p_marker uuid,p_list uuid,p_item uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 actor uuid:=auth.uid();
 policy shoppingapp_sync.retention;
 src shoppingapp_sync.origin;
 l public.shopping_lists;
 i public.shopping_items;
 base jsonb;
 actual jsonb;
 e shoppingapp_sync.object_result;
 le shoppingapp_sync.list_result;
 ordinary shoppingapp_sync.item_effect;
 envelope jsonb;
begin
 perform shoppingapp_sync.require_protocol('v2');
 if current_setting('transaction_isolation')<>'read committed' then raise exception 'Operation requires READ COMMITTED' using errcode='0A000'; end if;
 select * into strict policy from shoppingapp_sync.retention where singleton for share;
 select * into src from shoppingapp_sync.origin where owner_id=actor and marker=p_marker and list_id=p_list for share;
 if not found then return jsonb_build_object('status','unknown'); end if;
 envelope:=jsonb_build_object('status','unknown','expired',src.issued_at<greatest(policy.complete_since,clock_timestamp()-make_interval(days=>policy.days)),
   'list_id',p_list,'item_id',p_item);
 select * into l from public.shopping_lists where id=p_list for update;
 if not found then return envelope; end if;
 if l.owner_id<>actor or exists(select from public.list_members where list_id=p_list and user_id<>actor)
 then raise exception 'Personal scope unavailable' using errcode='42501'; end if;
 if p_item is null then
   if l.deleted_at is null then return envelope||jsonb_build_object('status','active','revision',l.revision,'kind',l.kind); end if;
   select * into le from shoppingapp_sync.list_result where owner_id=actor and list_id=p_list
   and outcome in ('deleted','merged') and final_revision=l.revision
   and final_revision>(src.snapshot->>'revision')::bigint
   and final_snapshot->>'deleted'='true' order by operation_id limit 1;
   if not found then return envelope; end if;
   if le.outcome='merged' and not exists(select from public.shopping_lists where id=le.target_list_id and owner_id=actor)
   then return envelope; end if;
   return envelope||jsonb_build_object('status',le.outcome,'revision',le.final_revision,'evidence_operation_id',le.operation_id,
     'target_list_id',le.target_list_id);
 end if;
 select value into base from jsonb_array_elements(src.snapshot->'items') where value->>'id'=p_item::text;
 if not found then return envelope; end if;
 select * into i from public.shopping_items where id=p_item and list_id=p_list for update;
 if not found then return envelope; end if;
 if i.deleted_at is null then
   if l.deleted_at is null then return envelope||jsonb_build_object('status','active','version',i.version); end if;
   return envelope;
 end if;
 actual:=jsonb_build_object('name',i.name,'version',i.version,'purchased',i.purchased,'quantity',i.quantity,'unit',i.unit,'deleted',true);
 if i.version<=(base->>'version')::bigint then return envelope; end if;
 -- Prefer retained proven archive; verify the exact immutable entry.
 select * into e from shoppingapp_sync.object_result r where r.owner_id=actor and r.list_id=p_list and r.item_id=p_item
 and r.final_version=i.version and r.final_snapshot=actual and r.outcome='archived'
 and exists(select from public.e4_archive_completions a join public.e4_archive_items x on x.completion_id=a.id
   where a.id=r.archive_id and a.owner_id=actor and a.source_list_id=p_list and x.ordinal=r.archive_ordinal
   and x.source_item_id=p_item and x.name=i.name and x.quantity is not distinct from i.quantity and x.unit is not distinct from i.unit)
 order by r.recorded_at,r.operation_id limit 1;
 if found then return envelope||jsonb_build_object('status','archived','version',i.version,
   'evidence_operation_id',e.operation_id,'archive_id',e.archive_id,'archive_ordinal',e.archive_ordinal); end if;
 select * into e from shoppingapp_sync.object_result r where r.owner_id=actor and r.list_id=p_list and r.item_id=p_item
 and r.final_version=i.version and r.final_snapshot=actual and r.outcome in ('deleted','moved')
 order by r.recorded_at,r.operation_id limit 1;
 if found then
   if e.outcome='moved' and not exists(select from public.shopping_lists where id=e.destination_list_id and owner_id=actor) then return envelope; end if;
   return envelope||jsonb_build_object('status',e.outcome,'version',i.version,'evidence_operation_id',e.operation_id,
     'destination_list_id',e.destination_list_id,'destination_item_id',e.destination_item_id);
 end if;
 select * into ordinary from shoppingapp_sync.item_effect r where r.owner_id=actor and r.list_id=p_list and r.item_id=p_item
 and r.action='delete' and r.after_version=i.version and r.snapshot-array['id','created_at']=actual;
 if found then return envelope||jsonb_build_object('status','deleted','version',i.version,'evidence_operation_id',ordinary.effect_operation_id); end if;
 return envelope;
end;
$$;
revoke all on function public.inspect_e4_removal_v2(uuid,uuid,uuid) from public,anon,authenticated,service_role;

-- The two old public entrypoints are replaced in place, not renamed. The
-- legacy merge calls legacy completion as SECURITY DEFINER: both must check
-- the gate before any effect. Refuse to overwrite a different function body.
-- Digests match the reviewed 041 source and the actual lab catalog at 047.
do $$
declare
 f record;
begin
 for f in select p.oid,p.proname,p.prosrc,p.prosecdef,p.proconfig from pg_proc p
 where p.oid in ('public.complete_e4_list(uuid,uuid,bigint,text)'::regprocedure,
                 'public.merge_e4_personal_lists(uuid,uuid,uuid,bigint,bigint,jsonb)'::regprocedure)
 loop
   if not f.prosecdef or f.proconfig is distinct from array['search_path=""']::text[]
   or md5(f.prosrc) is distinct from (case f.proname
     when 'complete_e4_list' then '16df26a186af531c003398fc378c5ba7'
     when 'merge_e4_personal_lists' then '985e18544dace6f4946c2c3f2558f632' end)
   or not has_function_privilege('authenticated',f.oid,'execute')
   or has_function_privilege('anon',f.oid,'execute')
   or has_function_privilege('service_role',f.oid,'execute') then
     raise exception 'Legacy RPC drift: %',f.proname;
   end if;
 end loop;
end;
$$;

create or replace function public.complete_e4_list(
 p_operation uuid, p_list uuid, p_expected_revision bigint, p_mode text
) returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
 v_actor uuid := auth.uid();
 v_list public.shopping_lists%rowtype;
 v_receipt public.e4_completion_receipts%rowtype;
 v_hash text;
 v_result jsonb;
 v_archive uuid;
 v_count integer;
 v_item record;
 v_rev bigint;
 v_kind text;
 v_feed_after bigint;
begin
 if v_actor is null or p_operation is null or p_list is null or p_expected_revision is null
    or p_expected_revision < 0 or p_mode not in ('marked_only','all_purchased','none_purchased','archive_purchased','delete_list')
    or p_mode is null then
   raise exception 'Invalid completion arguments';
 end if;
 perform shoppingapp_sync.require_protocol('legacy');
 v_hash := md5(pg_catalog.jsonb_build_array(p_list,p_expected_revision,p_mode)::text);
 -- Serialized by actor+operation: replay remains safe even after a oneoff list disappears.
 perform pg_advisory_xact_lock(hashtextextended(v_actor::text || ':' || p_operation::text,0));
 select * into v_receipt from public.e4_completion_receipts
   where owner_id=v_actor and operation_id=p_operation;
 if found then
   if v_receipt.payload_hash <> v_hash or v_receipt.list_id <> p_list then
     raise exception 'Operation ID payload mismatch';
   end if;
   return v_receipt.result;
 end if;
 select * into v_list from public.shopping_lists
   where id=p_list and owner_id=v_actor and deleted_at is null for update;
 if not found then raise exception 'List unavailable'; end if;
 if v_list.revision <> p_expected_revision then
   raise exception 'List revision conflict';
 end if;
 select count(*) into v_count from public.shopping_items
   where list_id=p_list and deleted_at is null and (p_mode <> 'archive_purchased' or purchased);
 if p_mode = 'archive_purchased' and v_count = 0 then raise exception 'No marked purchases'; end if;
 if v_count = 0 and p_mode <> 'delete_list' then raise exception 'Cannot complete an empty list'; end if;
 -- E4 metadata 022 must be installed before this RPC.
 v_kind := v_list.kind;
 if p_mode in ('marked_only','all_purchased','archive_purchased') then
   v_archive := gen_random_uuid();
   insert into public.e4_archive_completions
     (id,owner_id,source_list_id,source_list_name,operation_id)
     values(v_archive,v_actor,p_list,v_list.name,p_operation);
   insert into public.e4_archive_items
     (completion_id,ordinal,source_item_id,name,quantity,unit)
   select v_archive,row_number() over(order by i.created_at,i.id)-1,
          i.id,i.name,i.quantity,i.unit
   from public.shopping_items i
   where i.list_id=p_list and i.deleted_at is null
     and (p_mode='all_purchased' or i.purchased);
   -- 'marked_only' with zero marks creates no archive.
   if not exists (select 1 from public.e4_archive_items where completion_id=v_archive) then
     delete from public.e4_archive_completions where id=v_archive;
     v_archive := null;
   end if;
 end if;
 select coalesce((select event_position from shoppingapp_internal.account_feed_positions where account_id=v_actor),0) into v_feed_after;
 -- Preserve sync continuity: one tombstone per active item and a monotonic revision.
 v_rev := v_list.revision;
 for v_item in
   select id,name,version from public.shopping_items
   where list_id=p_list and deleted_at is null and (p_mode <> 'archive_purchased' or purchased)
   order by created_at,id for update
 loop
   update public.shopping_items
      set deleted_at=now(),version=version+1
      where id=v_item.id;
   v_rev := v_rev+1;
   insert into public.list_changes(list_id,revision,item_id,kind,snapshot)
     values(p_list,v_rev,v_item.id,'delete',
            pg_catalog.jsonb_build_object('id',v_item.id,'name',v_item.name,
              'deleted_at',now(),'version',v_item.version+1));
 end loop;
 if p_mode = 'delete_list' and v_count = 0 then
   v_rev := v_rev + 1;
 end if;
 update public.shopping_lists
   set revision=v_rev,
       deleted_at=case when (v_kind='oneoff' and p_mode <> 'archive_purchased') or p_mode='delete_list' then now() else deleted_at end
   where id=p_list;
 v_result := pg_catalog.jsonb_build_object(
   'operation_id',p_operation,'list_id',p_list,'archive_id',v_archive,
   'mode',p_mode,'revision',v_rev,'item_count',v_count,'kind',v_kind);
 insert into public.e4_completion_receipts(owner_id,operation_id,list_id,payload_hash,result)
 values(v_actor,p_operation,p_list,v_hash,v_result);
 perform shoppingapp_internal.annotate_e4_removals(v_actor,v_feed_after,p_list,p_operation,
   case when p_mode='delete_list' then 'deleted' else 'completed' end,v_archive,null,null,null);
 return v_result;
end;
$$;

create or replace function public.merge_e4_personal_lists(
  p_operation uuid, p_source uuid, p_target uuid,
  p_source_revision bigint, p_target_revision bigint, p_items jsonb
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  source_list public.shopping_lists%rowtype;
  target_list public.shopping_lists%rowtype;
  prior public.e4_list_operations%rowtype;
  fingerprint text;
  receipt jsonb;
  entry record;
  feed_after bigint;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Operation requires READ COMMITTED isolation' using errcode = '0A000';
  end if;
  if actor is null or p_operation is null or p_source is null or p_target is null or p_source = p_target
      or p_source_revision is null or p_target_revision is null
      or jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'Invalid merge arguments' using errcode = '22023';
  end if;
  perform shoppingapp_sync.require_protocol('legacy');
  fingerprint := md5(jsonb_build_array('personal-list-merge', p_source, p_target, p_source_revision, p_target_revision, p_items)::text);
  perform pg_advisory_xact_lock(hashtextextended(actor::text || ':' || p_operation::text, 0));
  select * into prior from public.e4_list_operations where actor_id = actor and operation_id = p_operation;
  if found then
    if prior.payload_hash <> fingerprint then raise exception 'Operation ID payload mismatch'; end if;
    return prior.result;
  end if;

  perform l.id from public.shopping_lists l
    where l.id in (p_source, p_target) and l.owner_id = actor order by l.id for update;
  select * into source_list from public.shopping_lists where id = p_source and owner_id = actor and deleted_at is null;
  select * into target_list from public.shopping_lists where id = p_target and owner_id = actor and deleted_at is null;
  if source_list.id is null or target_list.id is null
      or exists (select 1 from public.list_members where list_id in (p_source, p_target) and user_id <> actor) then
    raise exception 'Personal list unavailable' using errcode = '42501';
  end if;
  if source_list.revision <> p_source_revision or target_list.revision <> p_target_revision then
    raise exception 'List merge revision conflict' using errcode = '40001';
  end if;

  if exists (
    select 1 from jsonb_to_recordset(p_items) as x(id uuid, name text, purchased boolean, quantity numeric, unit text)
    left join public.shopping_items i on i.id = x.id and i.list_id in (p_source, p_target) and i.deleted_at is null
    where i.id is null or x.purchased is null or x.name is null or length(btrim(x.name)) not between 1 and 120
      or public.e4_item_name_key(x.name) = ''
      or (i.list_id = p_target and x.name <> i.name)
      or (x.quantity is not null and (not (x.quantity > 0 and x.quantity < 1000000000) or x.quantity <> round(x.quantity, 3)))
      or (x.unit is not null and length(btrim(x.unit)) not between 1 and 30)
  ) or exists (
    select 1 from jsonb_to_recordset(p_items) as x(id uuid, name text)
    group by public.e4_item_name_key(x.name) having count(*) > 1
  ) or exists (
    select 1 from jsonb_to_recordset(p_items) as x(id uuid)
    group by x.id having count(*) > 1
  ) or exists (
    select 1 from public.shopping_items i
    where i.list_id in (p_source, p_target) and i.deleted_at is null
      and not exists (
        select 1 from jsonb_to_recordset(p_items) as x(name text)
        where public.e4_item_name_key(x.name) = public.e4_item_name_key(i.name)
      )
  ) then
    raise exception 'Invalid list merge result' using errcode = '22023';
  end if;

  select coalesce((select event_position from shoppingapp_internal.account_feed_positions where account_id=actor),0) into feed_after;
  for entry in
    select i.id, i.version from public.shopping_items i
    where i.list_id = p_target and i.deleted_at is null
      and not exists (select 1 from jsonb_to_recordset(p_items) as x(id uuid) where x.id = i.id)
  loop
    perform public.apply_item_change(gen_random_uuid(), p_target, 'delete', entry.id, null, null, entry.version);
  end loop;
  for entry in
    select i.list_id, i.created_at, i.version, x.* from jsonb_to_recordset(p_items)
      as x(id uuid, name text, purchased boolean, quantity numeric, unit text)
    join public.shopping_items i on i.id = x.id
    where i.list_id = p_source or (i.purchased, i.quantity, i.unit) is distinct from (x.purchased, x.quantity, x.unit)
    order by i.created_at, i.id
  loop
    if entry.list_id = p_source then
      -- A moved item gets a new destination ID. The old ID remains a source tombstone for offline devices.
      perform public.add_e4_ordered_item(gen_random_uuid(), p_target, gen_random_uuid(), entry.name,
        entry.purchased, entry.quantity, entry.unit, entry.created_at);
    else
      perform public.apply_e4_item_change(gen_random_uuid(), p_target, 'update', entry.id, entry.name,
        entry.purchased, entry.version, entry.quantity, entry.unit);
    end if;
  end loop;
  perform public.complete_e4_list(gen_random_uuid(), p_source, p_source_revision, 'delete_list');
  receipt := jsonb_build_object('operation_id', p_operation, 'source_id', p_source, 'target_id', p_target);
  insert into public.e4_list_operations(actor_id, operation_id, list_id, payload_hash, result)
    values(actor, p_operation, p_target, fingerprint, receipt);
  perform shoppingapp_internal.annotate_e4_removals(actor,feed_after,p_source,p_operation,'merged',null,p_target,target_list.name,null);
  perform shoppingapp_internal.annotate_e4_removals(actor,feed_after,p_target,p_operation,'merged',null,p_target,target_list.name,null);
  return receipt;
end;
$$;

-- Verify exact reviewed 047 writer bodies and existing ACLs before adding
-- one hook to the non-replay path. Refuse an unreviewed deployment drift.
do $$
declare f record;
begin
 for f in select p.oid,p.proname,p.prosrc,p.prosecdef,p.proconfig from pg_proc p
 where p.oid in ('public.apply_item_change(uuid,uuid,text,uuid,text,boolean,bigint)'::regprocedure,
 'public.apply_e4_item_change(uuid,uuid,text,uuid,text,boolean,bigint,numeric,text)'::regprocedure,
 'public.add_e4_ordered_item(uuid,uuid,uuid,text,boolean,numeric,text,timestamp with time zone)'::regprocedure)
 loop
  if not f.prosecdef or f.proconfig is distinct from array['search_path=""']::text[]
   or md5(f.prosrc) is distinct from (case f.proname
    when 'apply_item_change' then 'e50b01be84cb4f9c998d9f15d5e2eaf4'
    when 'apply_e4_item_change' then 'b14ddf05deed59874d70d8dc40166e2d'
    when 'add_e4_ordered_item' then 'aea83d1535f40d722afd0abfd03d657f'
   end)
   or not has_function_privilege('authenticated',f.oid,'execute')
   or has_function_privilege('anon',f.oid,'execute')
   or has_function_privilege('service_role',f.oid,'execute')
  then raise exception 'Item writer drift: %',f.proname; end if;
 end loop;
end;
$$;

create or replace function public.apply_item_change(
 p_operation uuid, p_list uuid, p_action text, p_item uuid,
 p_name text default null, p_purchased boolean default null,
 p_expected_version bigint default null
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
 v_actor uuid := auth.uid();
 v_hash text;
 v_previous public.item_operations%rowtype;
 v_item public.shopping_items%rowtype;
 v_revision bigint;
 v_result jsonb;
 v_feed_after bigint;
begin
 if current_setting('transaction_isolation') <> 'read committed' then
  raise exception 'Operation requires READ COMMITTED isolation'
    using errcode = '0A000';
 end if;
 if v_actor is null or p_operation is null or p_list is null or p_item is null then
  raise exception 'Invalid actor or identifiers';
 end if;
 if p_action not in ('add','update','delete') then
  raise exception 'Unsupported action';
 end if;
 -- Lock the list before reading membership or mutating its items.
 perform 1 from public.shopping_lists
  where id = p_list and deleted_at is null for update;
 if not found or not public.can_access_list(p_list) then
  raise exception 'List unavailable';
 end if;
 -- A canonical text payload avoids relying on client-provided hashes.
 v_hash := md5(jsonb_build_array(p_list,p_action,p_item,p_name,p_purchased,p_expected_version)::text);
 select * into v_previous from public.item_operations
  where actor_id = v_actor and operation_id = p_operation;
 if found then
  if v_previous.payload_hash <> v_hash then
   raise exception 'Operation ID payload mismatch';
  end if;
  return v_previous.result;
 end if;
 if p_action = 'delete' then
  select coalesce((select event_position from shoppingapp_internal.account_feed_positions where account_id=v_actor),0) into v_feed_after;
 end if;
 if p_action = 'add' then
  if p_name is null or length(trim(p_name)) not between 1 and 120 then
   raise exception 'Invalid name';
  end if;
  insert into public.shopping_items(id,list_id,name,purchased)
   values(p_item,p_list,trim(p_name),coalesce(p_purchased,false))
   returning * into v_item;
 else
  select * into v_item from public.shopping_items
   where id = p_item and list_id = p_list and deleted_at is null for update;
  if not found then raise exception 'Item unavailable'; end if;
  if p_expected_version is null or p_expected_version <> v_item.version then
   raise exception 'Version conflict';
  end if;
  if p_action = 'update' then
   if p_name is not null and length(trim(p_name)) not between 1 and 120 then
    raise exception 'Invalid name';
   end if;
   update public.shopping_items
    set name = coalesce(trim(p_name),name),
        purchased = coalesce(p_purchased,purchased),
        version = version + 1
    where id = p_item returning * into v_item;
  else
   update public.shopping_items
    set deleted_at = now(), version = version + 1
    where id = p_item returning * into v_item;
  end if;
 end if;
 update public.shopping_lists set revision = revision + 1
  where id = p_list returning revision into v_revision;
 insert into public.list_changes(list_id,revision,item_id,kind,snapshot)
  values(p_list,v_revision,p_item,p_action,
   jsonb_build_object('id',v_item.id,'name',v_item.name,
    'purchased',v_item.purchased,'version',v_item.version,
    'deleted',v_item.deleted_at is not null));
 v_result := jsonb_build_object('operation_id',p_operation,
  'list_revision',v_revision,'item_version',v_item.version);
 insert into public.item_operations(actor_id,operation_id,list_id,payload_hash,result)
  values(v_actor,p_operation,p_list,v_hash,v_result);
 perform shoppingapp_sync.record_item_effect(p_operation,p_list,p_item,p_action,
   case when p_action='add' then null else p_expected_version end,v_item.version,v_revision);
 if p_action = 'delete' then
  perform shoppingapp_internal.annotate_e4_removals(v_actor,v_feed_after,p_list,p_operation,'deleted',null,null,null,p_item);
 end if;
 return v_result;
end;
$$;

create or replace function public.apply_e4_item_change(
 p_operation uuid, p_list uuid, p_action text, p_item uuid,
 p_name text, p_purchased boolean, p_expected_version bigint,
 p_quantity numeric, p_unit text
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
 v_actor uuid := auth.uid();
 v_hash text;
 v_previous public.item_operations%rowtype;
 v_item public.shopping_items%rowtype;
 v_revision bigint;
 v_result jsonb;
begin
 if current_setting('transaction_isolation') <> 'read committed' then
  raise exception 'Operation requires READ COMMITTED isolation'
    using errcode = '0A000';
 end if;
 if v_actor is null or p_operation is null or p_list is null or p_item is null then
  raise exception 'Invalid actor or identifiers';
 end if;
 if p_action is null or p_action not in ('add','update') then
  raise exception 'Unsupported action';
 end if;
 if p_quantity is not null and (not (p_quantity > 0 and p_quantity < 1000000000)
    or p_quantity <> round(p_quantity,3)) then
  raise exception 'Invalid item quantity';
 end if;
 if p_unit is not null and length(btrim(p_unit)) not between 1 and 30 then
  raise exception 'Invalid item unit';
 end if;
 -- Lock the list before reading membership or mutating its items.
 perform 1 from public.shopping_lists
  where id = p_list and deleted_at is null for update;
 if not found or not public.can_access_list(p_list) then
  raise exception 'List unavailable';
 end if;
 -- A canonical text payload avoids relying on client-provided hashes.
 v_hash := md5(jsonb_build_array('e4-attributes',p_list,p_action,p_item,p_name,p_purchased,p_expected_version,p_quantity,btrim(p_unit))::text);
 select * into v_previous from public.item_operations
  where actor_id = v_actor and operation_id = p_operation;
 if found then
  if v_previous.payload_hash <> v_hash then
   raise exception 'Operation ID payload mismatch';
  end if;
  return v_previous.result;
 end if;
 if p_action = 'add' then
  if p_name is null or length(trim(p_name)) not between 1 and 120 then
   raise exception 'Invalid name';
  end if;
  insert into public.shopping_items(id,list_id,name,purchased,quantity,unit)
   values(p_item,p_list,trim(p_name),coalesce(p_purchased,false),p_quantity,btrim(p_unit))
   returning * into v_item;
 else
  select * into v_item from public.shopping_items
   where id = p_item and list_id = p_list and deleted_at is null for update;
  if not found then raise exception 'Item unavailable'; end if;
  if p_expected_version is null or p_expected_version <> v_item.version then
   raise exception 'Version conflict';
  end if;
  if p_name is not null and length(trim(p_name)) not between 1 and 120 then
   raise exception 'Invalid name';
  end if;
  update public.shopping_items
   set name = coalesce(trim(p_name),name),
       purchased = coalesce(p_purchased,purchased),
       quantity = p_quantity,
       unit = btrim(p_unit),
       version = version + 1
   where id = p_item returning * into v_item;
 end if;
 update public.shopping_lists set revision = revision + 1
  where id = p_list returning revision into v_revision;
 insert into public.list_changes(list_id,revision,item_id,kind,snapshot)
  values(p_list,v_revision,p_item,p_action,
   jsonb_build_object('id',v_item.id,'name',v_item.name,
    'purchased',v_item.purchased,'version',v_item.version,
    'quantity',v_item.quantity,'unit',v_item.unit,
    'deleted',v_item.deleted_at is not null));
 v_result := jsonb_build_object('operation_id',p_operation,
  'list_revision',v_revision,'item_version',v_item.version);
 insert into public.item_operations(actor_id,operation_id,list_id,payload_hash,result)
  values(v_actor,p_operation,p_list,v_hash,v_result);
 perform shoppingapp_sync.record_item_effect(p_operation,p_list,p_item,p_action,
   case when p_action='add' then null else p_expected_version end,v_item.version,v_revision);
 return v_result;
end;
$$;

create or replace function public.add_e4_ordered_item(
  p_operation uuid, p_list uuid, p_item uuid, p_name text, p_purchased boolean,
  p_quantity numeric, p_unit text, p_created_at timestamptz
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  fingerprint text;
  prior public.e4_list_operations%rowtype;
  receipt jsonb;
  inserted public.shopping_items%rowtype;
  new_revision bigint;
  legacy_hash text;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Operation requires READ COMMITTED isolation' using errcode = '0A000';
  end if;
  if actor is null or p_operation is null or p_list is null or p_item is null
      or p_created_at is null or not isfinite(p_created_at) then
    raise exception 'Invalid ordered item payload';
  end if;

  perform 1 from public.shopping_lists where id = p_list and deleted_at is null for update;
  if not found or not public.can_access_list(p_list) then raise exception 'List unavailable'; end if;

  fingerprint := md5(jsonb_build_array('ordered-add', p_list, p_item, p_name, p_purchased,
    p_quantity, btrim(p_unit), extract(epoch from p_created_at))::text);
  select * into prior from public.e4_list_operations where actor_id = actor and operation_id = p_operation;
  if found then
    if prior.payload_hash <> fingerprint then raise exception 'Operation ID payload mismatch'; end if;
    return prior.result;
  end if;

  -- Keep the original receipt format so an older deployed backend and an
  -- upgraded backend can acknowledge the same queued request.
  if exists(select 1 from public.item_operations where actor_id = actor and operation_id = p_operation) then
    receipt := public.apply_e4_item_change(p_operation, p_list, 'add', p_item, p_name, p_purchased,
      null, p_quantity, p_unit);
  else
    if p_name is null or length(trim(p_name)) not between 1 and 120 then raise exception 'Invalid name'; end if;
    if p_quantity is not null and (not (p_quantity > 0 and p_quantity < 1000000000)
      or p_quantity <> round(p_quantity, 3)) then raise exception 'Invalid item quantity'; end if;
    if p_unit is not null and length(btrim(p_unit)) not between 1 and 30 then raise exception 'Invalid item unit'; end if;

    insert into public.shopping_items(id, list_id, name, purchased, quantity, unit, created_at)
      values(p_item, p_list, trim(p_name), coalesce(p_purchased, false), p_quantity, btrim(p_unit), p_created_at)
      returning * into inserted;
    update public.shopping_lists set revision = shopping_lists.revision + 1
      where id = p_list returning shopping_lists.revision into new_revision;
    insert into public.list_changes(list_id, revision, item_id, kind, snapshot)
      values(p_list, new_revision, p_item, 'add', jsonb_build_object('id', inserted.id, 'name', inserted.name,
        'purchased', inserted.purchased, 'version', inserted.version, 'quantity', inserted.quantity,
        'unit', inserted.unit, 'deleted', false));
    receipt := jsonb_build_object('operation_id', p_operation, 'list_revision', new_revision, 'item_version', inserted.version);
    legacy_hash := md5(jsonb_build_array('e4-attributes', p_list, 'add', p_item, p_name, p_purchased,
      null::bigint, p_quantity, btrim(p_unit))::text);
    insert into public.item_operations(actor_id, operation_id, list_id, payload_hash, result)
      values(actor, p_operation, p_list, legacy_hash, receipt);
    perform shoppingapp_sync.record_item_effect(p_operation,p_list,p_item,'add',null,inserted.version,new_revision);
  end if;
  insert into public.e4_list_operations(actor_id, operation_id, list_id, payload_hash, result)
    values(actor, p_operation, p_list, fingerprint, receipt);
  return receipt;
end;
$$;

revoke all on function public.capture_e4_list_origin_v2(uuid),
 public.capture_e4_merge_origins_v2(uuid,uuid),
 public.inspect_e4_list_intent_v2(uuid,uuid,uuid) from public,anon,authenticated,service_role;
revoke all on schema shoppingapp_sync from service_role;
revoke all on all tables in schema shoppingapp_sync from service_role;
revoke all on all functions in schema shoppingapp_sync from public,anon,authenticated,service_role;
commit;
