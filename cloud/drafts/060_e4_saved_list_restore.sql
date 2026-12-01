-- 060: saved-intent empty list restoration. Additive, isolated only.
-- Original intent scope, origin and tombstones remain unchanged.
begin;
set local lock_timeout='5s';
do $$
begin
 perform shoppingapp_sync.assert_gc_operator();
 perform 1 from shoppingapp_sync.protocol where singleton and phase='v2' for update;
 if not found or to_regprocedure('public.create_e4_list_equivalent_v2(uuid,text,text,text)') is null
 or not exists(select from shoppingapp_sync.evidence_gc_control where singleton and not enabled)
 or exists(select from shoppingapp_sync.execution_context)
 then raise exception '060 requires 059, v2, released contexts and GC disabled'; end if;
 perform shoppingapp_sync.assert_v2_catalog(true);
 perform shoppingapp_sync.assert_gc_collector();
end;
$$;

-- An independent target is observation, not an addition to destructive scope.
-- Revision changes permanently fence earlier choices, including lost responses.
create table shoppingapp_sync.list_restore_observation(
 owner_id uuid not null,
 operation_id uuid not null,
 conflict_id uuid not null,
 revision bigint not null check(revision>0),
 observation jsonb not null check(jsonb_typeof(observation)='object'),
 primary key(owner_id,operation_id,conflict_id),
 foreign key(owner_id,operation_id,conflict_id)
 references shoppingapp_sync.conflict(owner_id,operation_id,conflict_id) on delete cascade
);
alter table shoppingapp_sync.list_restore_observation enable row level security;
revoke all on shoppingapp_sync.list_restore_observation from public,anon,authenticated,service_role;

create or replace function public.inspect_e4_list_receipt_v2(p_marker uuid,p_operation uuid,p_nonce uuid)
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
 'conflicts',coalesce((select jsonb_agg((to_jsonb(c)-array['owner_id','operation_id']) ||
      case when review.conflict_id is null then '{}'::jsonb else jsonb_build_object('restore_review',review.observation) end
      order by c.conflict_id)
    from shoppingapp_sync.conflict c left join shoppingapp_sync.list_restore_observation review
      on review.owner_id=c.owner_id and review.operation_id=c.operation_id
      and review.conflict_id=c.conflict_id and review.revision=c.revision
    where c.owner_id=actor and c.operation_id=p_operation),'[]'::jsonb),
 'decisions',coalesce((select jsonb_agg(to_jsonb(d)-array['owner_id','operation_id'] order by decision_id)
    from shoppingapp_sync.decision d where owner_id=actor and operation_id=p_operation),'[]'::jsonb));
end;
$$;

create or replace function public.resolve_e4_list_conflict_v2(p_marker uuid,p_operation uuid,p_nonce uuid,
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
 -- A reviewed 060 restoration is never executable through the old contract.
 if p_choice='restore_list' and exists(select from shoppingapp_sync.list_restore_observation
   where owner_id=prior.owner_id and operation_id=p_operation and conflict_id=p_conflict and revision=p_revision)
 then raise exception 'Versioned list restoration required' using errcode='55000'; end if;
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
       then raise exception 'Invalid purchase recovery name' using errcode='22023'; end if;
       if shoppingapp_sync.equivalent_recovered_purchase(prior,c,name_now) is null then
         -- Distinct attributes are ordinary same-name positions, handled
         -- by the existing name-conflict resolver after the parent settles.
         perform public.add_e4_ordered_item(gen_random_uuid(),c.list_id,d.new_item_id,btrim(name_now),false,
            (base->>'quantity')::numeric,base->>'unit',clock_timestamp());
       end if;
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

-- This RPC uses exactly the old durable intent decision identity. Only
-- versioned explicit restore choices reach it; old transports remain valid.
create function public.resolve_e4_list_restore_v2(p_marker uuid,p_operation uuid,p_nonce uuid,
 p_conflict uuid,p_revision bigint,p_decision_nonce uuid,p_choice text,p_details jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 actor uuid:=auth.uid();
 prior shoppingapp_sync.intent;
 c shoppingapp_sync.conflict;
 d shoppingapp_sync.decision;
 review shoppingapp_sync.list_restore_observation;
 source_origin shoppingapp_sync.origin;
 candidate public.shopping_lists;
 alternate public.shopping_lists;
 actual public.shopping_lists;
 observed jsonb;
 incoming jsonb;
 target_snapshot jsonb;
 result_now jsonb;
 action_now text;
 name_now text;
 kind_now text;
 symbol_now text;
 new_name text;
 equal_now boolean;
 reason text;
 next_position bigint;
 id_now uuid;
begin
 if p_choice is distinct from 'restore_list' or p_conflict is null or p_revision is null or p_revision<1
 or p_decision_nonce is null or jsonb_typeof(p_details) is distinct from 'object'
 or p_details->'restore_version' is distinct from '1'::jsonb
 or p_details-array['restore_version','action','expected','new_name']<>'{}'::jsonb
 then raise exception 'Invalid versioned restoration' using errcode='22023'; end if;
 action_now:=p_details->>'action';
 if action_now is null or action_now not in ('start','keep_existing','apply_incoming','separate','adopt_equivalent','create')
 or (action_now='start')=(p_details ? 'expected')
 or (action_now='separate') is distinct from (p_details ? 'new_name')
 or (p_details ? 'new_name' and jsonb_typeof(p_details->'new_name') is distinct from 'string')
 then raise exception 'Invalid restoration choice' using errcode='22023'; end if;
 new_name:=btrim(p_details->>'new_name');
 if action_now='separate' and (new_name is null or length(new_name) not between 1 and 120 or new_name !~ '[^[:space:]]')
 then raise exception 'Invalid restoration name' using errcode='22023'; end if;
 -- Same account, deletion, protocol, order and name fences as 059.
 perform shoppingapp_sync.lock_list_creation_account(actor);
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 id_now:=shoppingapp_sync.decision_key(actor,p_operation,p_conflict,p_revision,p_decision_nonce);
 select * into d from shoppingapp_sync.decision where owner_id=actor and operation_id=p_operation and decision_id=id_now;
 if found then
   if d.choice is distinct from p_choice or d.details is distinct from p_details
   then raise exception 'Immutable decision mismatch' using errcode='55000'; end if;
   if d.result is not null then return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce); end if;
 end if;
 -- A superseded revision can NEVER execute, even after the name becomes
 -- free again. Replays return the current parent receipt without mutation.
 select * into c from shoppingapp_sync.conflict where owner_id=actor and operation_id=p_operation and conflict_id=p_conflict for update;
 if prior.terminal_at is not null or not found or c.revision>p_revision
 then return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce); end if;
 if c.revision<>p_revision or prior.payload->>'mode'='merge' or c.subject_kind<>'list'
 or c.list_id::text is distinct from prior.payload->'source'->>'list_id'
 or c.subject_id<>c.list_id or not c.choices ? 'restore_list'
 then raise exception 'Restoration conflict unavailable' using errcode='55000'; end if;
 select * into strict source_origin from shoppingapp_sync.origin
 where owner_id=actor and marker=p_marker and list_id=c.list_id;
 name_now:=prior.payload->'expected'->'source'->>'name';
 kind_now:=prior.payload->'expected'->'source'->>'kind';
 symbol_now:=coalesce(source_origin.snapshot->>'symbol',
   case when shoppingapp_sync.list_equivalence_name(name_now)='продукты' then '🥬' else '🛒' end);
 if name_now is null or length(btrim(name_now)) not between 1 and 120 or name_now !~ '[^[:space:]]'
 or kind_now is null or kind_now not in ('permanent','oneoff')
 or symbol_now not in ('🛒','🥬','🧹','🍎','🧴','🐾','🧰','🎁','🎒','🪴','💊')
 then raise exception 'Invalid stored restoration metadata' using errcode='22023'; end if;
 incoming:=jsonb_build_object('name',name_now,'kind',kind_now,'symbol',symbol_now);
 -- Hold candidate lock and verify original observation before authorizing
 -- either a review or a mutation. No source receipt is written on review.
 candidate:=shoppingapp_sync.lock_list_creation_candidate(actor,name_now);
 target_snapshot:=shoppingapp_sync.list_creation_candidate_snapshot(candidate);
 observed:=shoppingapp_sync.conflict_observation(prior,c.list_id,c.subject_kind,c.subject_id);
 if observed is distinct from c.observed then
   perform shoppingapp_sync.publish_conflict(p_marker,p_operation,p_nonce,c.list_id,'list',c.list_id,
     case when observed->(c.list_id::text)->>'deleted'='true' then '["accept_current","restore_list"]'::jsonb
          when observed->(c.list_id::text)->>'available' is distinct from 'true' then '["reconcile"]'::jsonb
          else '["preserve"]'::jsonb end);
   return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce);
 end if;
 if observed->(c.list_id::text)->>'available' is distinct from 'true'
 or observed->(c.list_id::text)->>'deleted' is distinct from 'true'
 then raise exception 'Confirmed deleted list required' using errcode='55000'; end if;
 equal_now:=candidate.id is not null and candidate.kind=kind_now and candidate.symbol=symbol_now;
 select * into review from shoppingapp_sync.list_restore_observation where owner_id=actor and operation_id=p_operation
   and conflict_id=p_conflict and revision=c.revision;
 if action_now='start' then
   if review.conflict_id is not null then reason:='changed';
   elsif candidate.id is not null and not equal_now then reason:='conflict'; end if;
 else
   if review.conflict_id is null or (review.observation->'candidate') is distinct from p_details->'expected'
   or target_snapshot is distinct from nullif(p_details->'expected','null'::jsonb)
   then reason:='changed';
   elsif action_now='create' and candidate.id is not null
     or action_now='adopt_equivalent' and not equal_now
     or action_now in ('keep_existing','apply_incoming','separate') and (candidate.id is null or equal_now)
   then raise exception 'Restoration choice not applicable' using errcode='22023'; end if;
 end if;
 if reason is null and action_now='separate' then
   if shoppingapp_sync.list_equivalence_name(new_name)=shoppingapp_sync.list_equivalence_name(name_now)
   then raise exception 'New list name must be different' using errcode='22023'; end if;
   alternate:=shoppingapp_sync.lock_list_creation_candidate(actor,new_name);
   if alternate.id is not null then reason:='occupied'; end if;
 end if;
 if reason is not null then
   update shoppingapp_sync.conflict set revision=revision+1 where owner_id=actor and operation_id=p_operation
    and conflict_id=p_conflict returning * into c;
   insert into shoppingapp_sync.list_restore_observation(owner_id,operation_id,conflict_id,revision,observation)
   values(actor,p_operation,p_conflict,c.revision,jsonb_build_object('incoming',incoming,'candidate',target_snapshot,'reason',reason))
   on conflict(owner_id,operation_id,conflict_id) do update set revision=excluded.revision,observation=excluded.observation;
   return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce);
 end if;
 -- Only a final, current choice reserves a recovery UUID. The original
 -- completion is acknowledged and the recovery is committed together.
 d:=shoppingapp_sync.begin_decision(p_marker,p_operation,p_nonce,p_conflict,p_revision,p_decision_nonce,p_choice,p_details);
 if d.result is not null then return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce); end if;
 perform shoppingapp_sync.acknowledge_v2_list(prior,c);
 if candidate.id is null or action_now='separate' then
   select coalesce(max(position),-1)+1 into next_position from public.shopping_lists where owner_id=actor and deleted_at is null;
   insert into public.shopping_lists(id,owner_id,name,kind,position,symbol)
   values(d.new_list_id,actor,case when action_now='separate' then new_name else btrim(name_now) end,kind_now,next_position,symbol_now)
   returning * into actual;
   result_now:=jsonb_build_object('choice',p_choice,'subject_id',c.list_id,'incoming',incoming,
     'new_list_id',actual.id,'restored_snapshot',shoppingapp_sync.list_creation_candidate_snapshot(actual));
   update shoppingapp_sync.intent set effects=effects+1,state='partial' where owner_id=actor and operation_id=p_operation;
 else
   actual:=candidate;
   if action_now='apply_incoming' then
     update public.shopping_lists set kind=kind_now,symbol=symbol_now,revision=revision+1
     where id=candidate.id and owner_id=actor and deleted_at is null returning * into actual;
     if not found then raise exception 'Restoration candidate unavailable' using errcode='40001'; end if;
     update shoppingapp_sync.intent set effects=effects+1,state='partial' where owner_id=actor and operation_id=p_operation;
   end if;
   -- The reserved new_list_id is deliberately never materialized.
   result_now:=jsonb_build_object('choice',p_choice,'subject_id',c.list_id,'incoming',incoming,
     'equivalent_list_id',actual.id,'equivalent_snapshot',shoppingapp_sync.list_creation_candidate_snapshot(actual));
 end if;
 update shoppingapp_sync.decision set result=result_now where owner_id=actor and operation_id=p_operation and decision_id=d.decision_id;
 perform shoppingapp_sync.clear_v2_conflict(prior,c.list_id,'list',c.subject_id);
 perform shoppingapp_sync.release_execution(prior);
 prior:=shoppingapp_sync.lock_existing_intent(p_marker,p_operation,p_nonce);
 perform shoppingapp_sync.capture_execution(prior,null);
 perform shoppingapp_sync.finish_completion_v2(prior);
 perform shoppingapp_sync.release_execution(prior);
 return public.inspect_e4_list_receipt_v2(p_marker,p_operation,p_nonce);
end;
$$;
revoke all on function public.resolve_e4_list_restore_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.resolve_e4_list_restore_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb) to authenticated;
do $$
begin
 perform shoppingapp_sync.assert_v2_catalog(true);
 perform shoppingapp_sync.assert_gc_collector();
 if not has_function_privilege('authenticated','public.resolve_e4_list_restore_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)','execute')
 or has_function_privilege('anon','public.resolve_e4_list_restore_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)','execute')
 or has_function_privilege('service_role','public.resolve_e4_list_restore_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb)','execute')
 or has_table_privilege('authenticated','shoppingapp_sync.list_restore_observation','SELECT')
 then raise exception '060 ACL mismatch'; end if;
end;
$$;
notify pgrst,'reload schema';
commit;
