begin;

-- A fence is separate from receipts. Receipt GC must never make a fenced
-- key executable again or change an unknown historical outcome into zero.
-- Keep only identity/commitment data for the lifetime of the Auth account.
create table shoppingapp_sync.intent_fence (
 owner_id uuid not null references auth.users(id) on delete cascade,
 operation_id uuid not null,
 payload_digest bytea not null check(octet_length(payload_digest)=32),
 fenced_at timestamptz not null default clock_timestamp(),
 primary key(owner_id,operation_id)
);
alter table shoppingapp_sync.intent_fence enable row level security;
revoke all on shoppingapp_sync.intent_fence from public,anon,authenticated,service_role;

create function shoppingapp_sync.require_unfenced_intent(p_owner uuid,p_operation uuid)
returns void language plpgsql set search_path='' as $$
begin
 if exists(select from shoppingapp_sync.intent_fence where owner_id=p_owner and operation_id=p_operation) then
   raise exception 'List intent is permanently fenced' using errcode='55000';
 end if;
end;
$$;
revoke all on function shoppingapp_sync.require_unfenced_intent(uuid,uuid) from public,anon,authenticated,service_role;

create or replace function shoppingapp_sync.lock_intent(p_marker uuid,p_operation uuid,p_payload jsonb)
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
 perform pg_advisory_xact_lock(hashtextextended(actor::text || ':' || p_operation::text,48));
 perform shoppingapp_sync.require_unfenced_intent(actor,p_operation);
 select * into source from shoppingapp_sync.origin where owner_id=actor and marker=p_marker for share;
 if not found then raise exception 'Origin unavailable'; end if;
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

create or replace function shoppingapp_sync.lock_existing_intent(p_marker uuid,p_operation uuid,p_nonce uuid)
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
 perform shoppingapp_sync.require_unfenced_intent(actor,p_operation);
 select * into prior from shoppingapp_sync.intent where owner_id=actor and operation_id=p_operation for update;
 if not found or prior.marker is distinct from p_marker or prior.payload->>'nonce' is distinct from p_nonce::text
 then raise exception 'Existing intent unavailable' using errcode='55000'; end if;
 return prior;
end;
$$;

-- Explicit recovery may fence an absent key, or a nonterminal retained
-- intent whose source or target was irrevocably expired. Normal receipts
-- remain readable. Terminal intents continue through normal reconciliation.
create function public.fence_e4_list_intent_v2(p_marker uuid,p_operation uuid,p_payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 actor uuid:=auth.uid();
 n uuid;
 s uuid;
 t uuid;
 tm uuid;
 mode_now text;
 policy shoppingapp_sync.retention;
 prior shoppingapp_sync.intent;
 saved_target uuid;
 proof shoppingapp_sync.intent_fence;
 digest bytea;
 boundary timestamptz;
 source_origin shoppingapp_sync.origin;
 target_origin shoppingapp_sync.origin;
 receipt jsonb;
begin
 if current_setting('transaction_isolation')<>'read committed' then
   raise exception 'Operation requires READ COMMITTED' using errcode='0A000';
 end if;
 perform shoppingapp_sync.require_protocol('v2');
 n:=(p_payload->>'nonce')::uuid;
 s:=(p_payload->'source'->>'list_id')::uuid;
 mode_now:=p_payload->>'mode';
 if p_marker is null or p_operation is null or n is null or s is null or mode_now is null
 or p_operation is distinct from shoppingapp_sync.operation_key(actor,p_marker,n)
 or jsonb_typeof(p_payload) is distinct from 'object'
 or p_payload-array['nonce','mode','source','target','item_dependencies','expected','merge_choices']<>'{}'::jsonb
 or mode_now not in ('marked_only','all_purchased','none_purchased','archive_purchased','delete_list','merge')
 or p_payload->>'nonce' is distinct from n::text
 or p_payload->'source' is distinct from jsonb_build_object('list_id',s,'marker',p_marker)
 or jsonb_typeof(p_payload->'expected') is distinct from 'object'
 or jsonb_typeof(p_payload->'item_dependencies') is distinct from 'object'
 then raise exception 'Invalid fence identity' using errcode='22023'; end if;
 if mode_now='merge' then
   t:=(p_payload->'target'->>'list_id')::uuid;
   tm:=(p_payload->'target'->>'marker')::uuid;
   if t is null or tm is null or t=s or tm=p_marker
   or p_payload->'target' is distinct from jsonb_build_object('list_id',t,'marker',tm)
   or jsonb_typeof(p_payload->'merge_choices') is distinct from 'object'
   then raise exception 'Invalid merge fence identity' using errcode='22023'; end if;
 elsif p_payload ?| array['target','merge_choices'] then
   raise exception 'Unexpected merge fence scope' using errcode='22023';
 end if;

 select * into strict policy from shoppingapp_sync.retention where singleton for share;
 perform pg_advisory_xact_lock(hashtextextended(actor::text||':'||p_operation::text,48));
 select * into prior from shoppingapp_sync.intent where owner_id=actor and operation_id=p_operation for update;
 select * into proof from shoppingapp_sync.intent_fence where owner_id=actor and operation_id=p_operation;
 digest:=sha256(convert_to(p_payload::text,'UTF8'));
 if (prior.operation_id is not null and (prior.marker<>p_marker or prior.payload<>p_payload))
 or (proof.operation_id is not null and proof.payload_digest<>digest)
 then raise exception 'Immutable operation mismatch' using errcode='22023'; end if;
 receipt:=public.inspect_e4_list_receipt_v2(p_marker,p_operation,n);
 if proof.operation_id is null then
   -- Retention is locked against GC and policy changes. Origin rows are
   -- immutable and need no row lock here. A remaining merge target is
   -- checked even if the source was already collected.
   select * into source_origin from shoppingapp_sync.origin where owner_id=actor and marker=p_marker;
   select * into target_origin from shoppingapp_sync.origin where owner_id=actor and marker=tm;
   select marker into saved_target from shoppingapp_sync.intent_target where owner_id=actor and operation_id=p_operation;
   if (source_origin.marker is not null and source_origin.list_id<>s)
   or (target_origin.marker is not null and target_origin.list_id<>t)
   or (prior.operation_id is not null and saved_target is distinct from tm)
   then raise exception 'Origin scope unavailable' using errcode='42501'; end if;

   boundary:=greatest(policy.complete_since,clock_timestamp()-make_interval(days=>policy.days));
   if prior.terminal_at is not null or (prior.operation_id is not null
     and source_origin.issued_at>=boundary and (tm is null or target_origin.issued_at>=boundary))
   then return jsonb_build_object('status','receipt','receipt',receipt); end if;

   -- Same domain order as apply/resolve. No foreign lists are locked or
   -- returned. The proof attests only to the old key's future execution.
   perform id from public.shopping_lists where owner_id=actor and id in (s,t) order by id for update;
   insert into shoppingapp_sync.intent_fence(owner_id,operation_id,payload_digest)
     values(actor,p_operation,digest) returning * into proof;
 end if;
 return jsonb_build_object('status','fenced','owner_id',actor,'operation_id',p_operation,
   'source',p_payload->'source','target',p_payload->'target','fenced_at',proof.fenced_at,'receipt',receipt);
end;
$$;
revoke all on function public.fence_e4_list_intent_v2(uuid,uuid,jsonb) from public,anon,authenticated,service_role;

-- Keep the 048 retention and dependency rules. A dormant, effect-free
-- fenced intent can age out; partial and pinned evidence remains owned by
-- the existing retention policy. The compact fence outlives either path.
create or replace function shoppingapp_sync.collect()
returns void language plpgsql set search_path='' as $$
declare boundary timestamptz;
begin
 update shoppingapp_sync.retention set complete_since=greatest(complete_since,
   clock_timestamp()-make_interval(days=>days)) where singleton returning complete_since into strict boundary;
 delete from shoppingapp_sync.intent i using shoppingapp_sync.origin o
 where (i.owner_id,i.marker)=(o.owner_id,o.marker) and o.issued_at<boundary
 and (i.terminal_at<boundary or (i.terminal_at is null and i.effects=0
   and exists(select from shoppingapp_sync.intent_fence f
     where (f.owner_id,f.operation_id)=(i.owner_id,i.operation_id) and f.fenced_at<boundary)
   and not exists(select from shoppingapp_sync.decision d
     where (d.owner_id,d.operation_id)=(i.owner_id,i.operation_id) and d.result is not null)))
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

commit;
