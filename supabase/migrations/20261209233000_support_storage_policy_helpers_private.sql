begin;

-- Storage-only policy helpers live outside the exposed Data API schema.
create schema if not exists support_storage;
revoke all on schema support_storage from public,anon;
grant usage on schema support_storage to authenticated;

create or replace function support_storage.can_access_support_attachment(p_case_id uuid)
returns boolean
language sql
stable
security definer
set search_path=''
as $function$
  select exists (
    select 1
    from private.platform_support_cases c
    where c.id=p_case_id
      and c.user_id=(select auth.uid())
      and c.status<>'closed'
  );
$function$;
revoke all on function support_storage.can_access_support_attachment(uuid) from public,anon,authenticated;
grant execute on function support_storage.can_access_support_attachment(uuid) to authenticated;

create or replace function support_storage.can_delete_unattached_support_attachment(p_case_id uuid,p_object_name text)
returns boolean
language sql
stable
security definer
set search_path=''
as $function$
  select exists (
    select 1
    from private.platform_support_cases c
    where c.id=p_case_id
      and c.user_id=(select auth.uid())
      and c.status<>'closed'
  )
  and not exists (
    select 1
    from private.platform_support_messages m
    where m.case_id=p_case_id
      and m.attachments @> jsonb_build_array(jsonb_build_object('path',p_object_name))
  );
$function$;
revoke all on function support_storage.can_delete_unattached_support_attachment(uuid,text) from public,anon,authenticated;
grant execute on function support_storage.can_delete_unattached_support_attachment(uuid,text) to authenticated;

drop policy if exists "Support case owners can upload support attachments" on storage.objects;
create policy "Support case owners can upload support attachments"
on storage.objects for insert to authenticated
with check (
  bucket_id='support-attachments'
  and (storage.foldername(name))[2]=(select auth.uid())::text
  and support_storage.can_access_support_attachment(((storage.foldername(name))[1])::uuid)
  and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}_[A-Za-z0-9._-]{1,120}$'
);

drop policy if exists "Support case owners can delete support attachments" on storage.objects;
create policy "Support case owners can delete support attachments"
on storage.objects for delete to authenticated
using (
  bucket_id='support-attachments'
  and (storage.foldername(name))[2]=(select auth.uid())::text
  and support_storage.can_delete_unattached_support_attachment(((storage.foldername(name))[1])::uuid,name)
);

drop policy if exists "Support case owners can read support attachments" on storage.objects;
create policy "Support case owners can read support attachments"
on storage.objects for select to authenticated
using (
  bucket_id='support-attachments'
  and (storage.foldername(name))[2]=(select auth.uid())::text
  and support_storage.can_access_support_attachment(((storage.foldername(name))[1])::uuid)
);

-- These helpers are no longer needed in the exposed public schema.
drop function if exists public.can_access_support_attachment(uuid);
drop function if exists public.can_delete_unattached_support_attachment(uuid,text);

commit;
