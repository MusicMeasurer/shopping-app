begin;

-- Retain a compact receipt across list deletion and intent GC so a lost
-- reply is recoverable. Auth account deletion reclaims the receipt.
create table shoppingapp_sync.late_purchase_receipt (
 owner_id uuid not null references auth.users(id) on delete cascade,
 operation_id uuid not null,
 payload_digest bytea not null check(octet_length(payload_digest)=32),
 result jsonb not null,
 primary key(owner_id,operation_id)
);
alter table shoppingapp_sync.late_purchase_receipt enable row level security;
revoke all on shoppingapp_sync.late_purchase_receipt from public,anon,authenticated,service_role;

create function public.add_e4_late_purchase_v2(
 p_operation uuid,p_list uuid,p_item uuid,p_name text,p_purchased boolean,
 p_quantity numeric,p_unit text,p_created_at timestamptz
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 actor uuid:=auth.uid();
 fingerprint bytea;
 prior shoppingapp_sync.late_purchase_receipt;
 result_now jsonb;
 revision_now bigint;
 equivalent_id uuid;
 equivalent_version bigint;
begin
 if current_setting('transaction_isolation') <> 'read committed' then
   raise exception 'Operation requires READ COMMITTED' using errcode='0A000';
 end if;
 perform shoppingapp_sync.require_protocol('v2');
 if p_operation is null or p_list is null or p_item is null or p_purchased is null
 or p_name is null or length(btrim(p_name)) not between 1 and 120
 or p_quantity is not null and (not (p_quantity>0 and p_quantity<1000000000) or p_quantity<>round(p_quantity,3))
 or p_unit is not null and length(btrim(p_unit)) not between 1 and 30
 or p_created_at is null or not isfinite(p_created_at) then
   raise exception 'Invalid late purchase' using errcode='22023';
 end if;
 fingerprint:=sha256(convert_to(jsonb_build_array(p_list,p_item,p_name,p_purchased,p_quantity,
    p_unit,extract(epoch from p_created_at))::text,'UTF8'));
 perform pg_advisory_xact_lock(hashtextextended(actor::text||':'||p_operation::text,51));
 select * into prior from shoppingapp_sync.late_purchase_receipt where owner_id=actor and operation_id=p_operation;
 if found then
   if prior.payload_digest<>fingerprint then raise exception 'Operation ID payload mismatch' using errcode='22023'; end if;
   return prior.result;
 end if;

 -- Ordinary adds, updates and deletes use this same list lock.
 select l.revision into revision_now from public.shopping_lists l
 where l.id=p_list and l.owner_id=actor and l.deleted_at is null for update;
 if not found then raise exception 'List unavailable' using errcode='42501'; end if;
 if exists(select from public.item_operations where actor_id=actor and operation_id=p_operation)
 or exists(select from public.e4_list_operations where actor_id=actor and operation_id=p_operation) then
   raise exception 'Operation ID already used' using errcode='22023';
 end if;
 if exists(select from public.shopping_items where id=p_item) then
   raise exception 'Reserved purchase unavailable' using errcode='22023';
 end if;
 select i.id,i.version into equivalent_id,equivalent_version from public.shopping_items i
 where i.list_id=p_list and i.deleted_at is null
   and public.e4_item_name_key(i.name)=public.e4_item_name_key(p_name)
   and i.purchased=p_purchased and i.quantity is not distinct from p_quantity
   and i.unit is not distinct from btrim(p_unit)
 order by i.id limit 1;

 if equivalent_id is null then
   result_now:=public.add_e4_ordered_item(p_operation,p_list,p_item,p_name,p_purchased,p_quantity,p_unit,p_created_at);
 else
   result_now:=jsonb_build_object('operation_id',p_operation,'list_revision',revision_now,
     'item_version',equivalent_version,'equivalent_item_id',equivalent_id);
   -- Reserve the same nonce in the ordinary ledger as well. The opaque
   -- fingerprint makes legacy apply/cancel reject it instead of writing.
   insert into public.item_operations(actor_id,operation_id,list_id,payload_hash,result)
   values(actor,p_operation,p_list,'equivalent:'||encode(fingerprint,'hex'),result_now);
 end if;
 result_now:=result_now||jsonb_build_object('owner_id',actor,'list_id',p_list,'item_id',p_item,
   'outcome',case when equivalent_id is null then 'added' else 'equivalent' end);
 insert into shoppingapp_sync.late_purchase_receipt(owner_id,operation_id,payload_digest,result)
 values(actor,p_operation,fingerprint,result_now);
 return result_now;
end;
$$;

revoke all on function public.add_e4_late_purchase_v2(uuid,uuid,uuid,text,boolean,numeric,text,timestamptz)
 from public,anon,authenticated,service_role;
commit;
