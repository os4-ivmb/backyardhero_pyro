-- Apply to the cloud builder database before deploying inventory deductions.
-- The invoker's existing RLS policies and the explicit owner checks both apply.
create or replace function public.builder_archive_inventory(target uuid, expected jsonb, updates jsonb)
returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  project public.builder_shows%rowtype;
  item jsonb;
  stamp timestamptz := now();
begin
  select * into strict project from public.builder_shows
    where id = target and user_id = public.requesting_user_id() for update;
  if project.archived_at is not null then
    return jsonb_build_object('archived_at', project.archived_at, 'inventoryUpdates', '[]'::jsonb);
  end if;
  if project.display_payload is distinct from expected then raise exception 'Show changed'; end if;
  for item in select value from jsonb_array_elements(updates) order by value->>'id' loop
    update public.builder_inventory set available_ct = (item->>'after')::integer
      where id = (item->>'id')::uuid and user_id = public.requesting_user_id()
        and coalesce(available_ct,0) = (item->>'before')::integer;
    if not found then raise exception 'Inventory changed'; end if;
  end loop;
  update public.builder_shows set archived_at = stamp where id = target and user_id = public.requesting_user_id();
  if not found then raise exception 'Archive failed'; end if;
  return jsonb_build_object('archived_at', stamp, 'inventoryUpdates', updates);
end;
$$;
