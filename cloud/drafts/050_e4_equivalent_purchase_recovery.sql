begin;

-- 050 candidate, after closed 048/049. No phase/ACL activation.
-- Preserve immutable reservations and distinguish equivalent recovery from a new add.
-- Match the existing ordinary name-normalization rule under the same
-- personal list/execution locks as the restoration. No archive-by-name search.
create function shoppingapp_sync.equivalent_recovered_purchase(prior shoppingapp_sync.intent,c shoppingapp_sync.conflict,p_name text)
returns uuid language plpgsql set search_path='' as $$
declare base jsonb; found_id uuid;
begin
 if c.owner_id is distinct from prior.owner_id or c.operation_id is distinct from prior.operation_id
 or prior.owner_id is distinct from auth.uid() or c.subject_kind<>'item'
 or c.list_id::text is distinct from prior.payload->'source'->>'list_id'
 or (shoppingapp_sync.require_execution(prior)).decision_id is null
 then raise exception 'Recovery scope unavailable' using errcode='42501'; end if;
 base:=prior.payload->'expected'->'source'->'items'->(c.subject_id::text);
 if base is null then raise exception 'Missing recovery snapshot' using errcode='55000'; end if;
 select i.id into found_id from public.shopping_items i join public.shopping_lists l on l.id=i.list_id
 where i.list_id=c.list_id and i.id<>c.subject_id and i.deleted_at is null
   and l.owner_id=prior.owner_id and l.deleted_at is null
   and public.e4_item_name_key(i.name)=public.e4_item_name_key(p_name)
   and i.quantity is not distinct from (base->>'quantity')::numeric
   and i.unit is not distinct from btrim(base->>'unit')
   and not i.purchased
 order by i.id limit 1;
 return found_id;
end;
$$;
revoke all on function shoppingapp_sync.equivalent_recovered_purchase(shoppingapp_sync.intent,shoppingapp_sync.conflict,text)
 from public,anon,authenticated,service_role;

create or replace function shoppingapp_sync.finish_decision(p_marker uuid,p_operation uuid,p_nonce uuid,
 p_decision uuid)
returns shoppingapp_sync.decision language plpgsql set search_path='' as $$
declare prior shoppingapp_sync.intent; saved shoppingapp_sync.decision; current_row shoppingapp_sync.conflict;
 actual public.shopping_lists;
 recovered public.shopping_items;
 equivalent_id uuid;
 equivalent_snapshot jsonb;
 recovery_name text;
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
   if current_row.subject_kind<>'item'
   or not exists(select from shoppingapp_sync.object_result where owner_id=prior.owner_id and operation_id=p_operation
      and item_id=current_row.subject_id and list_id=current_row.list_id and outcome='reconciled')
   then raise exception 'Purchase restoration not confirmed' using errcode='55000'; end if;
   if recovered.id is not null then
     if recovered.id=current_row.subject_id then raise exception 'Purchase restoration not confirmed' using errcode='55000'; end if;
     update shoppingapp_sync.decision set result=jsonb_build_object('choice',saved.choice,'new_item_id',recovered.id)
     where owner_id=prior.owner_id and operation_id=p_operation and decision_id=p_decision returning * into saved;
     update shoppingapp_sync.intent set effects=effects+1,state='partial' where owner_id=prior.owner_id and operation_id=p_operation;
   else
     -- The reserved UUID is deliberately NOT materialized. Keep it
     -- immutable for replay, and prove the actual existing purchase instead.
     recovery_name:=coalesce(saved.details->>'name',prior.payload->'expected'->'source'->'items'->(current_row.subject_id::text)->>'name');
     equivalent_id:=shoppingapp_sync.equivalent_recovered_purchase(prior,current_row,recovery_name);
     if equivalent_id is null or equivalent_id=saved.new_item_id then
       raise exception 'Equivalent purchase not confirmed' using errcode='55000'; end if;
     equivalent_snapshot:=shoppingapp_sync.read_locked_item(prior,current_row.list_id,equivalent_id);
     if equivalent_snapshot->>'deleted' is distinct from 'false' then
       raise exception 'Equivalent purchase not active' using errcode='55000'; end if;
     update shoppingapp_sync.decision set result=jsonb_build_object('choice',saved.choice,
       'subject_id',current_row.subject_id,'equivalent_item_id',equivalent_id,'equivalent_snapshot',equivalent_snapshot)
     where owner_id=prior.owner_id and operation_id=p_operation and decision_id=p_decision returning * into saved;
     -- Acknowledgement already settled the old object. There was no add.
   end if;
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

revoke all on function public.resolve_e4_list_conflict_v2(uuid,uuid,uuid,uuid,bigint,uuid,text,jsonb) from public,anon,authenticated,service_role;
commit;
