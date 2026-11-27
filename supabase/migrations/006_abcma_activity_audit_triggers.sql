-- ============================================================================
-- Ablekuma Central Municipal Assembly (ABCMA) - Authoritative Activity Audit Log
-- Migration 006:
--   1. Ensure activity_logs schema, indexes, grants & immutable RLS policies
--   2. Server-side SECURITY DEFINER audit RPCs (record_security_event)
--   3. Automatic Postgres AFTER INSERT/UPDATE/DELETE audit triggers across all
--      CMS & administrator tables (works for all existing & future admins)
--   4. BEFORE INSERT deduplication guard (prevents duplicate logs between
--      DB triggers and client logAdminActivity calls)
-- Idempotent & preserves all existing administrator accounts, login flow,
-- projects, contact messages, and CMS content. Never resets data.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. ENSURE ACTIVITY LOGS SCHEMA & INDEXES ARE COMPLETE
-- ----------------------------------------------------------------------------
alter table public.activity_logs
  add column if not exists outcome text not null default 'success',
  add column if not exists metadata jsonb;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.activity_logs'::regclass
      and conname = 'chk_activity_logs_outcome'
  ) then
    -- Only add named check if not already constrained by an inline check
    if not exists (
      select 1
      from pg_constraint
      where conrelid = 'public.activity_logs'::regclass
        and contype = 'c'
        and pg_get_constraintdef(oid) ilike '%outcome%'
    ) then
      alter table public.activity_logs
        add constraint chk_activity_logs_outcome
        check (outcome in ('success', 'failure', 'blocked'));
    end if;
  end if;
end $$;

create index if not exists idx_activity_logs_created_at
  on public.activity_logs(created_at desc);

create index if not exists idx_activity_logs_admin_created
  on public.activity_logs(admin_id, created_at desc);

create index if not exists idx_activity_logs_entity_created
  on public.activity_logs(entity_type, entity_id, created_at desc);

create index if not exists idx_activity_logs_action_created
  on public.activity_logs(action, created_at desc);

-- ----------------------------------------------------------------------------
-- 2. GRANTS & IMMUTABLE ROW-LEVEL SECURITY ON ACTIVITY LOGS
-- ----------------------------------------------------------------------------
alter table public.activity_logs enable row level security;

revoke all on public.activity_logs from anon, public;
grant select, insert on public.activity_logs to authenticated;

drop policy if exists "activity_logs_select_admins" on public.activity_logs;
drop policy if exists "activity_logs_select_restricted" on public.activity_logs;
create policy "activity_logs_select_restricted"
  on public.activity_logs for select
  to authenticated
  using (
    public.is_super_admin()
    or (public.is_active_admin() and admin_id = auth.uid())
  );

drop policy if exists "activity_logs_insert_admins" on public.activity_logs;
create policy "activity_logs_insert_admins"
  on public.activity_logs for insert
  to authenticated
  with check (
    public.is_active_admin()
    and (admin_id is null or admin_id = auth.uid())
  );

drop policy if exists "activity_logs_no_update" on public.activity_logs;
create policy "activity_logs_no_update"
  on public.activity_logs for update
  using (false);

drop policy if exists "activity_logs_no_delete" on public.activity_logs;
create policy "activity_logs_no_delete"
  on public.activity_logs for delete
  using (false);

-- ----------------------------------------------------------------------------
-- 3. SECURITY DEFINER RPC FALLBACK FOR CLIENT SECURITY/SESSION EVENTS
-- ----------------------------------------------------------------------------
create or replace function public.record_security_event(
  p_action text,
  p_entity_type text,
  p_entity_id text,
  p_entity_label text,
  p_outcome text default 'success',
  p_metadata jsonb default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_admin public.admin_profiles%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  select * into v_admin
  from public.admin_profiles
  where id = auth.uid() and is_active = true;

  if not found then
    raise exception 'Active administrator profile required';
  end if;

  insert into public.activity_logs (
    admin_id,
    admin_email,
    admin_name,
    action,
    entity_type,
    entity_id,
    entity_label,
    outcome,
    metadata
  ) values (
    v_admin.id,
    v_admin.email,
    v_admin.full_name,
    left(coalesce(nullif(trim(p_action), ''), 'SECURITY_EVENT'), 80),
    left(coalesce(nullif(trim(p_entity_type), ''), 'security'), 60),
    left(coalesce(p_entity_id, ''), 120),
    left(coalesce(nullif(trim(p_entity_label), ''), 'Administrative security event'), 200),
    case when p_outcome in ('success', 'failure', 'blocked') then p_outcome else 'success' end,
    p_metadata
  );
end;
$$;

revoke all on function public.record_security_event(text, text, text, text, text, jsonb) from public, anon;
grant execute on function public.record_security_event(text, text, text, text, text, jsonb) to authenticated;

-- ----------------------------------------------------------------------------
-- 4. JSON DIFF & SENSITIVE FIELD SCRUBBING HELPERS FOR AUDIT TRIGGERS
-- ----------------------------------------------------------------------------
create or replace function public.sanitize_audit_json(p_obj jsonb)
returns jsonb
language plpgsql
immutable
as $$
declare
  v_result jsonb := '{}'::jsonb;
  v_key text;
  v_val jsonb;
  v_text text;
begin
  if p_obj is null or jsonb_typeof(p_obj) <> 'object' then
    return p_obj;
  end if;

  for v_key, v_val in select key, value from jsonb_each(p_obj) loop
    if v_key ~* '(password|passcode|token|secret|authorization|cookie|credential|otp|totp|recovery)' then
      v_result := v_result || jsonb_build_object(v_key, '[REDACTED]');
    elsif v_key in ('updated_at', 'created_at') then
      continue;
    elsif jsonb_typeof(v_val) = 'string' then
      v_text := v_val #>> '{}';
      if length(v_text) > 280 then
        v_result := v_result || jsonb_build_object(v_key, left(v_text, 277) || '...');
      else
        v_result := v_result || jsonb_build_object(v_key, v_val);
      end if;
    else
      v_result := v_result || jsonb_build_object(v_key, v_val);
    end if;
  end loop;

  return v_result;
end;
$$;

-- ----------------------------------------------------------------------------
-- 5. BEFORE INSERT DEDUPLICATION GUARD (PREVENT DUPLICATE ACTIVITY LOGS)
-- ----------------------------------------------------------------------------
create or replace function public.dedupe_activity_logs_before_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_source text := coalesce(new.metadata->>'source', 'client_cms');
  v_existing_id uuid;
begin
  -- Authoritative DB trigger rows always pass unless an identical trigger fired for the same row in this tx
  if v_source = 'db_trigger' then
    return new;
  end if;

  -- 1. If a DB trigger already logged this exact mutation in the last 10 seconds,
  --    avoid inserting a duplicate row (optionally preserve client's richer action/label).
  select al.id
  into v_existing_id
  from public.activity_logs al
  where coalesce(al.metadata->>'source', '') = 'db_trigger'
    and al.created_at >= (timezone('utc', now()) - interval '10 seconds')
    and (
      (al.admin_id is not distinct from new.admin_id)
      or (al.admin_id is null and new.admin_id is not null)
    )
    and (
      al.entity_type = new.entity_type
      or coalesce(al.metadata->>'table', '') = new.entity_type
    )
    and (
      coalesce(new.entity_id, '') = ''
      or al.entity_id = new.entity_id
    )
  order by al.created_at desc
  limit 1;

  if v_existing_id is not null then
    -- Enrich the authoritative DB trigger entry with the client's specific action/label
    -- when matching a specific entity_id, without creating a second activity row.
    update public.activity_logs
    set action = case
          when coalesce(new.entity_id, '') <> '' and coalesce(trim(new.action), '') <> '' then left(trim(new.action), 80)
          else action
        end,
        entity_label = case
          when coalesce(new.entity_id, '') <> '' and coalesce(trim(new.entity_label), '') <> '' then left(trim(new.entity_label), 200)
          else entity_label
        end,
        admin_id = coalesce(admin_id, new.admin_id),
        admin_email = case when admin_id is null and coalesce(new.admin_email, '') <> '' then new.admin_email else admin_email end,
        admin_name = case when admin_id is null and coalesce(new.admin_name, '') <> '' then new.admin_name else admin_name end
    where id = v_existing_id;

    return null;
  end if;

  -- 2. Also prevent identical duplicate client submissions within 3 seconds
  if exists (
    select 1
    from public.activity_logs al
    where al.created_at >= (timezone('utc', now()) - interval '3 seconds')
      and al.admin_id is not distinct from new.admin_id
      and al.action = new.action
      and al.entity_type = new.entity_type
      and coalesce(al.entity_id, '') = coalesce(new.entity_id, '')
      and al.entity_label = new.entity_label
  ) then
    return null;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_activity_logs_dedupe on public.activity_logs;
create trigger trg_activity_logs_dedupe
  before insert on public.activity_logs
  for each row execute function public.dedupe_activity_logs_before_insert();

-- ----------------------------------------------------------------------------
-- 6. AUTHORITATIVE AFTER INSERT/UPDATE/DELETE AUDIT TRIGGER FUNCTION
-- ----------------------------------------------------------------------------
create or replace function public.audit_admin_table_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor_id uuid := auth.uid();
  v_admin_email text := 'system@abcma.gov.gh';
  v_admin_name text := 'System / Database Admin';
  v_role_slug text := 'system';
  v_row jsonb;
  v_old_json jsonb;
  v_new_json jsonb;
  v_prev_diff jsonb := '{}'::jsonb;
  v_next_diff jsonb := '{}'::jsonb;
  v_changed_keys text[] := array[]::text[];
  v_key text;
  v_entity_id text := '';
  v_entity_label text := '';
  v_action text := '';
  v_singular text;
  v_old_status text;
  v_new_status text;
  v_only_benign boolean := true;
begin
  -- Resolve actor dynamically from auth.uid() -> admin_profiles (supports all current & future admins)
  if v_actor_id is not null then
    select ap.email, ap.full_name, coalesce(ar.slug, 'admin')
    into v_admin_email, v_admin_name, v_role_slug
    from public.admin_profiles ap
    left join public.admin_roles ar on ar.id = ap.role_id
    where ap.id = v_actor_id
    limit 1;

    if v_admin_email is null then
      select coalesce(u.email, v_actor_id::text)
      into v_admin_email
      from auth.users u
      where u.id = v_actor_id
      limit 1;
      v_admin_name := coalesce(v_admin_email, 'Authenticated Administrator');
      v_role_slug := 'authenticated';
    end if;
  end if;

  -- Skip non-admin automated noise:
  -- 1) Public contact form submissions & Edge Function SMS claim/status updates (auth.uid() is null)
  if tg_table_name = 'contact_messages' and v_actor_id is null then
    return coalesce(new, old);
  end if;

  -- 2) Login timestamp-only updates on admin_profiles (logins already write LOGIN_SUCCESS)
  if tg_table_name = 'admin_profiles' and tg_op = 'UPDATE' then
    if new.full_name is not distinct from old.full_name
       and new.email is not distinct from old.email
       and new.department is not distinct from old.department
       and new.role_id is not distinct from old.role_id
       and new.is_active is not distinct from old.is_active then
      return new;
    end if;
  end if;

  v_old_json := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) else null end;
  v_new_json := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) else null end;
  v_row := coalesce(v_new_json, v_old_json, '{}'::jsonb);

  if tg_op = 'UPDATE' then
    for v_key in select t.k from jsonb_object_keys(v_new_json) as t(k) loop
      if v_key in ('updated_at', 'created_at') then
        continue;
      end if;
      if (v_new_json -> v_key) is distinct from (v_old_json -> v_key) then
        v_only_benign := false;
        v_changed_keys := array_append(v_changed_keys, v_key);
        v_prev_diff := v_prev_diff || jsonb_build_object(v_key, v_old_json -> v_key);
        v_next_diff := v_next_diff || jsonb_build_object(v_key, v_new_json -> v_key);
      end if;
    end loop;

    -- Nothing meaningful changed (e.g. touched updated_at only)
    if v_only_benign then
      return new;
    end if;
  elsif tg_op = 'INSERT' then
    v_next_diff := v_new_json;
  elsif tg_op = 'DELETE' then
    v_prev_diff := v_old_json;
  end if;

  v_entity_id := left(coalesce(v_row->>'id', ''), 120);

  v_entity_label := left(coalesce(
    nullif(trim(v_row->>'title'), ''),
    nullif(trim(v_row->>'full_name'), ''),
    nullif(trim(v_row->>'name'), ''),
    nullif(trim(v_row->>'label'), ''),
    nullif(trim(v_row->>'file_name'), ''),
    nullif(trim(v_row->>'ticket_reference'), ''),
    nullif(trim(v_row->>'hero_heading'), ''),
    nullif(trim(v_row->>'site_title'), ''),
    nullif(trim(v_row->>'slug'), ''),
    tg_table_name || ' #' || coalesce(v_row->>'id', '')
  ), 200);

  v_singular := case tg_table_name
    when 'pages' then 'PAGE'
    when 'news' then 'NEWS'
    when 'announcements' then 'ANNOUNCEMENT'
    when 'departments' then 'DEPARTMENT'
    when 'staff_profiles' then 'STAFF_PROFILE'
    when 'projects' then 'PROJECT'
    when 'events' then 'EVENT'
    when 'gallery_albums' then 'GALLERY_ALBUM'
    when 'gallery_images' then 'GALLERY_IMAGE'
    when 'documents' then 'DOCUMENT'
    when 'navigation_items' then 'NAVIGATION_ITEM'
    when 'website_settings' then 'WEBSITE_SETTINGS'
    when 'media_library' then 'MEDIA_ASSET'
    when 'admin_profiles' then 'ADMIN_PROFILE'
    when 'contact_messages' then 'CONTACT_ENQUIRY'
    else upper(tg_table_name)
  end;

  if tg_table_name = 'admin_profiles' then
    if tg_op = 'INSERT' then
      v_action := 'CREATE_ADMIN_PROFILE';
    elsif tg_op = 'DELETE' then
      v_action := 'DELETE_ADMIN_PROFILE';
    elsif (v_old_json->>'role_id') is distinct from (v_new_json->>'role_id') then
      v_action := 'CHANGE_ADMIN_ROLE';
    elsif (v_old_json->>'is_active') is distinct from (v_new_json->>'is_active') then
      v_action := case when (v_new_json->>'is_active')::boolean then 'ACTIVATE_ADMIN' else 'SUSPEND_ADMIN' end;
    else
      v_action := 'UPDATE_ADMIN_PROFILE';
    end if;
  elsif tg_table_name = 'contact_messages' then
    if tg_op = 'DELETE' then
      v_action := 'DELETE_CONTACT_ENQUIRY';
    elsif (v_old_json->>'inquiry_status') is distinct from (v_new_json->>'inquiry_status') then
      v_action := 'UPDATE_CONTACT_ENQUIRY_STATUS';
    else
      v_action := 'UPDATE_CONTACT_ENQUIRY';
    end if;
  elsif tg_table_name = 'navigation_items' and tg_op = 'UPDATE' then
    if v_changed_keys = array['is_visible'] then
      v_action := 'TOGGLE_NAVIGATION_VISIBILITY';
    elsif v_changed_keys = array['sort_order'] then
      v_action := 'REORDER_NAVIGATION_ITEM';
    else
      v_action := 'UPDATE_NAVIGATION_ITEM';
    end if;
  elsif tg_table_name = 'gallery_images' and tg_op = 'UPDATE' and v_changed_keys = array['is_featured'] then
    v_action := case when coalesce((v_new_json->>'is_featured')::boolean, false) then 'FEATURE_GALLERY_IMAGE' else 'UNFEATURE_GALLERY_IMAGE' end;
  elsif tg_table_name = 'projects' then
    v_old_status := v_old_json->>'publication_status';
    v_new_status := v_new_json->>'publication_status';
    if tg_op = 'INSERT' then
      v_action := case when v_new_status = 'published' then 'CREATE_PROJECT_PUBLISHED' else 'CREATE_PROJECT_DRAFT' end;
    elsif tg_op = 'DELETE' then
      v_action := 'DELETE_PROJECT';
    elsif v_old_status is distinct from v_new_status then
      v_action := case when v_new_status = 'published' then 'PUBLISH_PROJECT' else 'UNPUBLISH_PROJECT' end;
    else
      v_action := 'UPDATE_PROJECT';
    end if;
  else
    v_old_status := v_old_json->>'status';
    v_new_status := v_new_json->>'status';
    if tg_op = 'INSERT' then
      if tg_table_name = 'media_library' then
        v_action := 'UPLOAD_MEDIA_ASSET';
      elsif v_new_status = 'published' then
        v_action := 'CREATE_AND_PUBLISH_' || v_singular;
      else
        v_action := 'CREATE_' || v_singular;
      end if;
    elsif tg_op = 'DELETE' then
      v_action := 'DELETE_' || v_singular;
    elsif v_old_status is distinct from v_new_status then
      if v_new_status = 'published' then
        v_action := 'PUBLISH_' || v_singular;
      elsif v_new_status = 'draft' then
        v_action := 'UNPUBLISH_' || v_singular;
      else
        v_action := 'UPDATE_' || v_singular;
      end if;
    else
      v_action := 'UPDATE_' || v_singular;
    end if;
  end if;

  insert into public.activity_logs (
    admin_id,
    admin_email,
    admin_name,
    action,
    entity_type,
    entity_id,
    entity_label,
    outcome,
    previous_values,
    updated_values,
    metadata
  ) values (
    v_actor_id,
    coalesce(v_admin_email, 'system@abcma.gov.gh'),
    coalesce(v_admin_name, 'System / Database Admin'),
    left(v_action, 80),
    tg_table_name,
    v_entity_id,
    v_entity_label,
    'success',
    case when tg_op in ('UPDATE', 'DELETE') then public.sanitize_audit_json(v_prev_diff) else null end,
    case when tg_op in ('INSERT', 'UPDATE') then public.sanitize_audit_json(v_next_diff) else null end,
    jsonb_build_object(
      'source', 'db_trigger',
      'table', tg_table_name,
      'op', tg_op,
      'role', v_role_slug,
      'changed_fields', to_jsonb(v_changed_keys)
    )
  );

  return coalesce(new, old);
end;
$$;

-- ----------------------------------------------------------------------------
-- 7. ATTACH AUDIT TRIGGERS TO ALL ADMIN & CMS TABLES (IDEMPOTENT)
-- ----------------------------------------------------------------------------
do $$
declare
  v_table text;
  v_tables text[] := array[
    'pages',
    'news',
    'announcements',
    'departments',
    'staff_profiles',
    'projects',
    'events',
    'gallery_albums',
    'gallery_images',
    'documents',
    'navigation_items',
    'website_settings',
    'media_library',
    'admin_profiles',
    'contact_messages'
  ];
begin
  foreach v_table in array v_tables loop
    if to_regclass('public.' || v_table) is not null then
      execute format('drop trigger if exists trg_audit_%I on public.%I', v_table, v_table);
      execute format(
        'create trigger trg_audit_%I after insert or update or delete on public.%I for each row execute function public.audit_admin_table_change()',
        v_table,
        v_table
      );
    end if;
  end loop;
end $$;
