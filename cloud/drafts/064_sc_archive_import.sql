-- SC-5 historical archive import; forward isolated candidate, not managed DDL.
-- Independent from active list/item adds. One historical completion per exact
-- operation; never infer identity by name or manufacture active source_item_id.
begin;
set local lock_timeout='5s';
do $$
begin
  if to_regprocedure('shoppingapp_sync.apply_sc_composition(uuid,jsonb)') is null
    or to_regclass('shoppingapp_sync.sc_receipt') is null
    or not exists(select from shoppingapp_sync.protocol where singleton and phase='v2')
    or not exists(select from shoppingapp_sync.evidence_gc_control where singleton and not enabled)
  then raise exception 'SC-5 requires isolated 063/v2 with GC disabled'; end if;
end;
$$;

-- Index only historical receipts, not every ordinary mutation.
create unique index sc_archive_import_source_uq on shoppingapp_sync.sc_receipt
  (owner_id,(payload->'snapshot'->>'source_key')) where payload->>'kind'='archive.import';

create function public.import_sc_archive_v3(p_account uuid,p_protocol integer,p_operation uuid,p_snapshot jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  actor uuid:=auth.uid();
  prior shoppingapp_sync.sc_receipt%rowtype;
  payload jsonb:=jsonb_build_object('kind','archive.import','snapshot',p_snapshot);
  result jsonb;
  archive_id uuid;
  source_id uuid;
  stamp timestamptz;
  entry jsonb;
  ord bigint:=0;
begin
  if actor is null or p_account is distinct from actor then raise exception 'Account session mismatch' using errcode='42501'; end if;
  if current_setting('transaction_isolation')<>'read committed' then raise exception 'READ COMMITTED required' using errcode='0A000'; end if;
  perform shoppingapp_sync.require_protocol('v2');
  if p_protocol is distinct from 3 then return jsonb_build_object('status','update_required'); end if;
  if p_operation is null or jsonb_typeof(p_snapshot) is distinct from 'object'
    or not(p_snapshot ?& array['source_key','source_list_id','name','completed_at','items'])
    or p_snapshot-array['source_key','source_list_id','name','completed_at','items']<>'{}'::jsonb
    or jsonb_typeof(p_snapshot->'source_key') is distinct from 'string' or btrim(p_snapshot->>'source_key')=''
    or jsonb_typeof(p_snapshot->'source_list_id') is distinct from 'string'
    or jsonb_typeof(p_snapshot->'name') is distinct from 'string' or length(btrim(p_snapshot->>'name')) not between 1 and 120
    or jsonb_typeof(p_snapshot->'completed_at') is distinct from 'string'
    or (p_snapshot->>'completed_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|\+00:00)$'
    or jsonb_typeof(p_snapshot->'items') is distinct from 'array'
  then raise exception 'Invalid historical snapshot' using errcode='22023'; end if;
  if jsonb_array_length(p_snapshot->'items')=0 then raise exception 'Empty historical snapshot' using errcode='22023'; end if;
  source_id:=(p_snapshot->>'source_list_id')::uuid;stamp:=(p_snapshot->>'completed_at')::timestamptz;
  if not isfinite(stamp) then raise exception 'Invalid historical timestamp' using errcode='22023'; end if;
  perform 1 from auth.users where id=actor for update;
  if not found then raise exception 'Account unavailable' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended('e4-list-order:'||actor::text,0));
  select * into prior from shoppingapp_sync.sc_receipt where owner_id=actor and operation_id=p_operation;
  if found then
    if prior.payload is distinct from payload then raise exception 'Operation ID payload mismatch' using errcode='22023'; end if;
    return prior.result;
  end if;
  -- Same source/import identity may not acquire a different operation ID.
  if exists(select from shoppingapp_sync.sc_receipt r where r.owner_id=actor and r.payload->>'kind'='archive.import'
    and r.payload->'snapshot'->>'source_key'=p_snapshot->>'source_key')
  then raise exception 'Historical source already imported' using errcode='22023'; end if;
  insert into public.e4_archive_completions(owner_id,source_list_id,source_list_name,operation_id,completed_at)
    values(actor,source_id,p_snapshot->>'name',p_operation,stamp) returning id into archive_id;
  for entry in select value from jsonb_array_elements(p_snapshot->'items') loop
    if jsonb_typeof(entry) is distinct from 'object' or not(entry ?& array['name','quantity','unit'])
      or entry-array['name','quantity','unit']<>'{}'::jsonb or jsonb_typeof(entry->'name') is distinct from 'string'
      or length(btrim(entry->>'name')) not between 1 and 120
      or jsonb_typeof(entry->'quantity') not in ('number','null') or jsonb_typeof(entry->'unit') not in ('string','null')
      or (entry->>'quantity')::numeric<>round((entry->>'quantity')::numeric,3)
    then raise exception 'Invalid historical purchase' using errcode='22023'; end if;
    insert into public.e4_archive_items(completion_id,ordinal,source_item_id,name,quantity,unit)
      values(archive_id,ord,null,entry->>'name',(entry->>'quantity')::numeric,entry->>'unit');
    ord:=ord+1;
  end loop;
  result:=jsonb_build_object('status','ok','operation_id',p_operation,'archive_id',archive_id,'source_key',p_snapshot->>'source_key');
  insert into shoppingapp_sync.sc_receipt(owner_id,operation_id,payload,result) values(actor,p_operation,payload,result);
  return result;
end;
$$;
revoke all on function public.import_sc_archive_v3(uuid,integer,uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.import_sc_archive_v3(uuid,integer,uuid,jsonb) to authenticated;
commit;
