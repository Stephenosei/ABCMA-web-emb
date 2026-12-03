-- ============================================================================
-- Ablekuma Central Municipal Assembly (ABCMA)
-- Migration 007: Automated Tracking IDs, 6-Stage Enquiry Workflow,
--                Public Progress Updates vs Internal Notes, SMS Delivery Logs,
--                Phone-Verified Public Tracking RPC, and Atomic SMS Claiming
--
-- Strictly SMS-only (mNotify). Idempotent and preserves all existing data,
-- admin accounts, login flow, projects, and CMS tables.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. HELPERS: GHANA PHONE NORMALIZATION & COLLISION-SAFE TRACKING ID GENERATOR
-- ----------------------------------------------------------------------------
create or replace function public.normalize_ghana_phone(p_raw_phone text)
returns text
language plpgsql
immutable
as $$
declare
  v_digits text;
begin
  v_digits := regexp_replace(coalesce(p_raw_phone, ''), '[^0-9]', '', 'g');
  if v_digits ~ '^00233[235][0-9]{8}$' then
    return '0' || substring(v_digits from 6);
  elsif v_digits ~ '^233[235][0-9]{8}$' then
    return '0' || substring(v_digits from 4);
  elsif v_digits ~ '^0(2[0345678]|5[0345679])[0-9]{7}$' then
    return v_digits;
  end if;
  return null;
end;
$$;

create or replace function public.generate_unique_enquiry_tracking_id(p_year integer default null)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_alphabet constant text := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  v_year integer := coalesce(p_year, extract(year from timezone('utc', now()))::integer);
  v_code text;
  v_candidate text;
  v_attempts integer := 0;
  i integer;
  v_idx integer;
begin
  loop
    v_attempts := v_attempts + 1;
    if v_attempts > 40 then
      raise exception 'Unable to allocate unique enquiry tracking ID.';
    end if;

    v_code := '';
    for i in 1..6 loop
      v_idx := 1 + floor(random() * length(v_alphabet))::integer;
      if v_idx > length(v_alphabet) then
        v_idx := length(v_alphabet);
      end if;
      v_code := v_code || substr(v_alphabet, v_idx, 1);
    end loop;

    v_candidate := format('ABCMA-%s-%s', v_year, v_code);

    if not exists (
      select 1
      from public.contact_messages cm
      where cm.tracking_id = v_candidate
         or cm.ticket_reference = v_candidate
    ) then
      return v_candidate;
    end if;
  end loop;
end;
$$;

revoke all on function public.generate_unique_enquiry_tracking_id(integer) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. EXTEND public.contact_messages SAFELY (TRACKING ID & 6 OFFICIAL STATUSES)
-- ----------------------------------------------------------------------------
alter table public.contact_messages
  add column if not exists tracking_id text,
  add column if not exists last_public_update text,
  add column if not exists last_public_update_at timestamptz,
  add column if not exists status_updated_at timestamptz not null default timezone('utc', now());

-- Drop prior inquiry_status check constraints before normalizing statuses
do $$
declare
  v_con record;
begin
  for v_con in
    select conname
    from pg_constraint
    where conrelid = 'public.contact_messages'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%inquiry_status%'
  loop
    execute format('alter table public.contact_messages drop constraint if exists %I', v_con.conname);
  end loop;
end $$;

-- Migrate legacy status strings & backfill normalized_phone / status_updated_at / tracking_id
do $$
declare
  v_rec record;
  v_candidate text;
begin
  -- Backfill normalized_phone where missing
  update public.contact_messages
  set normalized_phone = public.normalize_ghana_phone(phone_number)
  where (normalized_phone is null or normalized_phone = '')
    and public.normalize_ghana_phone(phone_number) is not null;

  -- Map legacy 4-value statuses to the 6 canonical statuses
  update public.contact_messages
  set inquiry_status = case lower(trim(coalesce(inquiry_status, '')))
    when 'new' then 'Received'
    when 'received' then 'Received'
    when 'in_review' then 'Under Review'
    when 'under review' then 'Under Review'
    when 'in_progress' then 'In Progress'
    when 'in progress' then 'In Progress'
    when 'awaiting_response' then 'Awaiting Response'
    when 'awaiting response' then 'Awaiting Response'
    when 'resolved' then 'Resolved'
    when 'archived' then 'Closed'
    when 'closed' then 'Closed'
    else 'Received'
  end,
  status_updated_at = coalesce(status_updated_at, updated_at, created_at, timezone('utc', now()))
  where inquiry_status not in (
    'Received',
    'Under Review',
    'In Progress',
    'Awaiting Response',
    'Resolved',
    'Closed'
  );

  -- Backfill permanent unique tracking_id for every existing row missing one
  for v_rec in
    select id, ticket_reference, created_at
    from public.contact_messages
    where tracking_id is null or trim(tracking_id) = ''
    order by created_at asc
  loop
    if v_rec.ticket_reference ~ '^ABCMA-[0-9]{4}-[A-Z0-9]{6}$'
       and not exists (
         select 1 from public.contact_messages cm2 where cm2.tracking_id = v_rec.ticket_reference
       ) then
      v_candidate := v_rec.ticket_reference;
    else
      v_candidate := public.generate_unique_enquiry_tracking_id(
        extract(year from coalesce(v_rec.created_at, timezone('utc', now())))::integer
      );
    end if;

    update public.contact_messages
    set tracking_id = v_candidate
    where id = v_rec.id;
  end loop;
end $$;

alter table public.contact_messages
  alter column tracking_id set not null,
  alter column inquiry_status set default 'Received';

alter table public.contact_messages
  drop constraint if exists chk_contact_messages_inquiry_status;

alter table public.contact_messages
  add constraint chk_contact_messages_inquiry_status
  check (
    inquiry_status in (
      'Received',
      'Under Review',
      'In Progress',
      'Awaiting Response',
      'Resolved',
      'Closed'
    )
  );

create unique index if not exists idx_contact_messages_tracking_id_unique
  on public.contact_messages(tracking_id);

create index if not exists idx_contact_messages_tracking_phone
  on public.contact_messages(upper(tracking_id), normalized_phone);

-- Enforce immutability: Tracking ID can never be regenerated or modified once saved
create or replace function public.prevent_tracking_id_mutation()
returns trigger
language plpgsql
as $$
begin
  if new.tracking_id is distinct from old.tracking_id then
    raise exception 'Enquiry Tracking ID is permanent and cannot be modified.';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_prevent_tracking_id_mutation on public.contact_messages;
create trigger trg_prevent_tracking_id_mutation
  before update on public.contact_messages
  for each row execute function public.prevent_tracking_id_mutation();

-- ----------------------------------------------------------------------------
-- 3. PUBLIC UPDATES TABLE (VISIBLE TO VERIFIED CITIZEN TRACKING + SMS)
-- ----------------------------------------------------------------------------
create table if not exists public.enquiry_public_updates (
  id uuid primary key default gen_random_uuid(),
  enquiry_id uuid not null references public.contact_messages(id) on delete cascade,
  status_at_update text not null
    check (
      status_at_update in (
        'Received',
        'Under Review',
        'In Progress',
        'Awaiting Response',
        'Resolved',
        'Closed'
      )
    ),
  message text not null,
  created_by uuid references public.admin_profiles(id) on delete set null,
  created_by_name text not null default 'ABCMA Client Service',
  created_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_enquiry_public_updates_enquiry
  on public.enquiry_public_updates(enquiry_id, created_at asc);

alter table public.enquiry_public_updates enable row level security;
revoke all on public.enquiry_public_updates from anon, public;
grant select, insert on public.enquiry_public_updates to authenticated;

drop policy if exists "enquiry_public_updates_admin_select" on public.enquiry_public_updates;
create policy "enquiry_public_updates_admin_select"
  on public.enquiry_public_updates for select
  to authenticated
  using (public.is_active_admin());

drop policy if exists "enquiry_public_updates_admin_insert" on public.enquiry_public_updates;
create policy "enquiry_public_updates_admin_insert"
  on public.enquiry_public_updates for insert
  to authenticated
  with check (public.can_publish_or_delete());

-- Backfill initial 'Received' timeline record for legacy enquiries with no public updates yet
insert into public.enquiry_public_updates (
  enquiry_id,
  status_at_update,
  message,
  created_by_name,
  created_at
)
select
  cm.id,
  cm.inquiry_status,
  case
    when cm.inquiry_status = 'Received' then 'Official enquiry received by Ablekuma Central Municipal Assembly.'
    else 'Enquiry status recorded as ' || cm.inquiry_status || '.'
  end,
  'ABCMA Client Service',
  cm.created_at
from public.contact_messages cm
where not exists (
  select 1 from public.enquiry_public_updates epu where epu.enquiry_id = cm.id
);

-- ----------------------------------------------------------------------------
-- 4. INTERNAL ADMIN NOTES TABLE (STRICTLY PRIVATE — NEVER PUBLIC / NEVER SMS)
-- ----------------------------------------------------------------------------
create table if not exists public.enquiry_internal_notes (
  id uuid primary key default gen_random_uuid(),
  enquiry_id uuid not null references public.contact_messages(id) on delete cascade,
  note text not null,
  created_by uuid references public.admin_profiles(id) on delete set null,
  created_by_name text not null default 'Administrator',
  created_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_enquiry_internal_notes_enquiry
  on public.enquiry_internal_notes(enquiry_id, created_at desc);

alter table public.enquiry_internal_notes enable row level security;
revoke all on public.enquiry_internal_notes from anon, public;
grant select, insert on public.enquiry_internal_notes to authenticated;

drop policy if exists "enquiry_internal_notes_admin_select" on public.enquiry_internal_notes;
create policy "enquiry_internal_notes_admin_select"
  on public.enquiry_internal_notes for select
  to authenticated
  using (public.is_active_admin());

drop policy if exists "enquiry_internal_notes_admin_insert" on public.enquiry_internal_notes;
create policy "enquiry_internal_notes_admin_insert"
  on public.enquiry_internal_notes for insert
  to authenticated
  with check (public.can_publish_or_delete());

-- Audit internal note additions safely without exposing private note text in public audit labels
do $$
begin
  if to_regprocedure('public.audit_admin_table_change()') is not null then
    drop trigger if exists trg_audit_enquiry_internal_notes on public.enquiry_internal_notes;
    create trigger trg_audit_enquiry_internal_notes
      after insert on public.enquiry_internal_notes
      for each row execute function public.audit_admin_table_change();
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 5. SMS DELIVERY LEDGER TABLE (EVERY ACKNOWLEDGEMENT, UPDATE & RETRY ATTEMPT)
-- ----------------------------------------------------------------------------
create table if not exists public.enquiry_sms_logs (
  id uuid primary key default gen_random_uuid(),
  enquiry_id uuid not null references public.contact_messages(id) on delete cascade,
  update_id uuid references public.enquiry_public_updates(id) on delete set null,
  notification_type text not null
    check (notification_type in ('acknowledgement', 'status_update', 'retry')),
  idempotency_key text not null unique,
  recipient_phone text not null,
  message_body text not null,
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'sent', 'failed')),
  provider_id text,
  error_message text,
  triggered_by uuid references public.admin_profiles(id) on delete set null,
  attempts integer not null default 1,
  sent_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists idx_enquiry_sms_logs_enquiry_created
  on public.enquiry_sms_logs(enquiry_id, created_at desc);

create index if not exists idx_enquiry_sms_logs_status
  on public.enquiry_sms_logs(status, created_at desc);

drop trigger if exists trg_enquiry_sms_logs_updated_at on public.enquiry_sms_logs;
create trigger trg_enquiry_sms_logs_updated_at
  before update on public.enquiry_sms_logs
  for each row execute function public.handle_updated_at();

alter table public.enquiry_sms_logs enable row level security;
revoke all on public.enquiry_sms_logs from anon, public;
grant select on public.enquiry_sms_logs to authenticated;

drop policy if exists "enquiry_sms_logs_admin_select" on public.enquiry_sms_logs;
create policy "enquiry_sms_logs_admin_select"
  on public.enquiry_sms_logs for select
  to authenticated
  using (public.is_active_admin());

-- Backfill existing historical contact SMS statuses into enquiry_sms_logs once
insert into public.enquiry_sms_logs (
  enquiry_id,
  notification_type,
  idempotency_key,
  recipient_phone,
  message_body,
  status,
  provider_id,
  error_message,
  attempts,
  sent_at,
  created_at,
  updated_at
)
select
  cm.id,
  'acknowledgement',
  'ack:' || cm.id::text,
  coalesce(cm.normalized_phone, cm.phone_number),
  format('ABCMA: Official enquiry %s acknowledgement', cm.tracking_id),
  cm.sms_status,
  cm.sms_provider_id,
  cm.sms_error,
  greatest(cm.sms_attempts, 1),
  cm.sms_sent_at,
  cm.created_at,
  cm.updated_at
from public.contact_messages cm
where cm.sms_attempts > 0 or cm.sms_status in ('sent', 'failed')
on conflict (idempotency_key) do nothing;

-- ----------------------------------------------------------------------------
-- 6. UPGRADE submit_contact_message TO GENERATE TRACKING_ID & INITIAL TIMELINE
-- ----------------------------------------------------------------------------
create or replace function public.submit_contact_message(
  p_full_name text,
  p_phone_number text,
  p_email text default '',
  p_recipient_unit text default 'Client Service Unit / Central Administration',
  p_subject text default '',
  p_message text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := regexp_replace(trim(coalesce(p_full_name, '')), '[\u0000-\u001F\u007F]', '', 'g');
  v_phone text := regexp_replace(trim(coalesce(p_phone_number, '')), '[\u0000-\u001F\u007F]', '', 'g');
  v_email text := regexp_replace(trim(coalesce(p_email, '')), '[\u0000-\u001F\u007F]', '', 'g');
  v_unit text := regexp_replace(trim(coalesce(p_recipient_unit, 'Client Service Unit / Central Administration')), '[\u0000-\u001F\u007F]', '', 'g');
  v_subject text := regexp_replace(trim(coalesce(p_subject, '')), '[\u0000-\u001F\u007F]', '', 'g');
  v_message text := regexp_replace(trim(coalesce(p_message, '')), '[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]', '', 'g');
  v_digits text;
  v_recent_count integer := 0;
  v_tracking_id text;
  v_now timestamptz := timezone('utc', now());
  v_initial_msg text := 'Your official enquiry has been received by Ablekuma Central Municipal Assembly.';
  v_inserted public.contact_messages%rowtype;
begin
  if length(v_name) < 2 or length(v_name) > 100 then
    raise exception 'Please enter a valid full name (2-100 characters).';
  end if;

  if length(v_phone) < 9 or length(v_phone) > 25 then
    raise exception 'Please enter a valid Ghanaian mobile phone number.';
  end if;

  if length(v_subject) < 2 or length(v_subject) > 150 then
    raise exception 'Please enter a valid enquiry subject (2-150 characters).';
  end if;

  if length(v_message) < 5 or length(v_message) > 2000 then
    raise exception 'Please enter your enquiry message details (5-2000 characters).';
  end if;

  if v_email <> '' and v_email !~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$' then
    raise exception 'Please enter a valid email address or leave email blank.';
  end if;

  v_digits := public.normalize_ghana_phone(v_phone);
  if v_digits is null then
    raise exception 'Invalid Ghanaian mobile number. Accepted examples: 0241234567, 0201234567, 233241234567, or +233241234567.';
  end if;

  -- Basic anti-flood check per normalized phone number (max 5 submissions in 15 mins)
  select count(*)
  into v_recent_count
  from public.contact_messages cm
  where cm.normalized_phone = v_digits
    and cm.created_at > (v_now - interval '15 minutes');

  if v_recent_count >= 5 then
    raise exception 'Too many enquiries submitted from this phone number. Please wait 15 minutes before trying again.';
  end if;

  v_tracking_id := public.generate_unique_enquiry_tracking_id(
    extract(year from v_now)::integer
  );

  insert into public.contact_messages (
    ticket_reference,
    tracking_id,
    full_name,
    phone_number,
    normalized_phone,
    email,
    recipient_unit,
    subject,
    message,
    inquiry_status,
    sms_status,
    last_public_update,
    last_public_update_at,
    status_updated_at
  ) values (
    v_tracking_id,
    v_tracking_id,
    v_name,
    v_phone,
    v_digits,
    left(v_email, 160),
    left(coalesce(nullif(v_unit, ''), 'Client Service Unit / Central Administration'), 160),
    v_subject,
    v_message,
    'Received',
    'pending',
    v_initial_msg,
    v_now,
    v_now
  )
  returning * into v_inserted;

  insert into public.enquiry_public_updates (
    enquiry_id,
    status_at_update,
    message,
    created_by_name,
    created_at
  ) values (
    v_inserted.id,
    'Received',
    v_initial_msg,
    'ABCMA Client Service',
    v_now
  );

  return jsonb_build_object(
    'id', v_inserted.id,
    'tracking_id', v_inserted.tracking_id,
    'ticket_reference', v_inserted.ticket_reference,
    'inquiry_status', v_inserted.inquiry_status,
    'created_at', v_inserted.created_at
  );
end;
$$;

revoke all on function public.submit_contact_message(text, text, text, text, text, text) from public;
grant execute on function public.submit_contact_message(text, text, text, text, text, text) to anon, authenticated;

-- ----------------------------------------------------------------------------
-- 7. ADMIN ATOMIC PROGRESS & PUBLIC UPDATE RPC
-- ----------------------------------------------------------------------------
create or replace function public.admin_update_enquiry_progress(
  p_enquiry_id uuid,
  p_new_status text,
  p_public_message text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_admin public.admin_profiles%rowtype;
  v_existing public.contact_messages%rowtype;
  v_clean_msg text := regexp_replace(trim(coalesce(p_public_message, '')), '[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]', '', 'g');
  v_now timestamptz := timezone('utc', now());
  v_effective_msg text;
  v_update_row public.enquiry_public_updates%rowtype;
begin
  if auth.uid() is null or not public.can_publish_or_delete() then
    raise exception 'Only Content Administrators and Super Administrators can update enquiries.';
  end if;

  if p_new_status not in (
    'Received',
    'Under Review',
    'In Progress',
    'Awaiting Response',
    'Resolved',
    'Closed'
  ) then
    raise exception 'Invalid enquiry status supplied.';
  end if;

  select * into v_admin
  from public.admin_profiles
  where id = auth.uid() and is_active = true
  limit 1;

  select * into v_existing
  from public.contact_messages
  where id = p_enquiry_id
  for update;

  if not found then
    raise exception 'Enquiry record not found.';
  end if;

  if length(v_clean_msg) > 600 then
    raise exception 'Public progress update cannot exceed 600 characters.';
  end if;

  if v_clean_msg = '' and p_new_status = v_existing.inquiry_status then
    raise exception 'Select a new status or enter a public update message.';
  end if;

  v_effective_msg := case
    when v_clean_msg <> '' then v_clean_msg
    else format('Enquiry status updated to %s.', p_new_status)
  end;

  insert into public.enquiry_public_updates (
    enquiry_id,
    status_at_update,
    message,
    created_by,
    created_by_name,
    created_at
  ) values (
    v_existing.id,
    p_new_status,
    v_effective_msg,
    v_admin.id,
    coalesce(nullif(v_admin.full_name, ''), 'ABCMA Administrator'),
    v_now
  )
  returning * into v_update_row;

  update public.contact_messages
  set inquiry_status = p_new_status,
      last_public_update = v_effective_msg,
      last_public_update_at = v_now,
      status_updated_at = case
        when inquiry_status is distinct from p_new_status then v_now
        else status_updated_at
      end
  where id = v_existing.id;

  return jsonb_build_object(
    'enquiry_id', v_existing.id,
    'tracking_id', v_existing.tracking_id,
    'previous_status', v_existing.inquiry_status,
    'inquiry_status', p_new_status,
    'update_id', v_update_row.id,
    'public_message', v_effective_msg,
    'created_at', v_update_row.created_at
  );
end;
$$;

revoke all on function public.admin_update_enquiry_progress(uuid, text, text) from public, anon;
grant execute on function public.admin_update_enquiry_progress(uuid, text, text) to authenticated;

-- ----------------------------------------------------------------------------
-- 8. RATE-LIMITED & PHONE-VERIFIED PUBLIC TRACKING RPC (ZERO INTERNAL NOTES)
-- ----------------------------------------------------------------------------
create table if not exists public.track_rate_limits (
  bucket_key text primary key,
  failed_attempts integer not null default 0,
  window_started_at timestamptz not null default timezone('utc', now()),
  blocked_until timestamptz,
  updated_at timestamptz not null default timezone('utc', now())
);

alter table public.track_rate_limits enable row level security;
revoke all on public.track_rate_limits from anon, authenticated, public;

create or replace function public.track_enquiry_public(
  p_tracking_id text,
  p_phone_number text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tracking_id text := upper(regexp_replace(trim(coalesce(p_tracking_id, '')), '\s+', '', 'g'));
  v_norm_phone text := public.normalize_ghana_phone(p_phone_number);
  v_now timestamptz := timezone('utc', now());
  v_cutoff timestamptz := v_now - interval '15 minutes';
  v_bucket_id text;
  v_bucket_phone text;
  v_rl public.track_rate_limits%rowtype;
  v_fail_count integer := 0;
  v_row public.contact_messages%rowtype;
  v_updates jsonb := '[]'::jsonb;
  v_masked_phone text;
begin
  if v_tracking_id !~ '^ABCMA-[0-9]{4}-[A-Z0-9]{6}$' then
    return jsonb_build_object(
      'found', false,
      'rate_limited', false,
      'error_code', 'INVALID_TRACKING_ID',
      'message', 'Enter a valid Tracking ID in the format ABCMA-YYYY-XXXXXX (e.g. ABCMA-2026-8KX729).'
    );
  end if;

  if v_norm_phone is null then
    return jsonb_build_object(
      'found', false,
      'rate_limited', false,
      'error_code', 'INVALID_PHONE',
      'message', 'Enter the Ghanaian mobile phone number used when submitting your enquiry (e.g. 0241234567).'
    );
  end if;

  v_bucket_id := 'tid:' || md5(v_tracking_id);
  v_bucket_phone := 'ph:' || md5(v_norm_phone);

  -- Check existing rate-limit lock on Tracking ID
  select * into v_rl
  from public.track_rate_limits
  where bucket_key = v_bucket_id;

  if found and v_rl.blocked_until is not null and v_rl.blocked_until > v_now then
    return jsonb_build_object(
      'found', false,
      'rate_limited', true,
      'retry_after_seconds', greatest(1, ceil(extract(epoch from (v_rl.blocked_until - v_now)))::integer),
      'error_code', 'RATE_LIMITED',
      'message', 'Too many unsuccessful verification attempts for this Tracking ID. Please wait 15 minutes before trying again.'
    );
  end if;

  -- Also check rate-limit lock on Phone Number (prevents sweeping Tracking IDs)
  select * into v_rl
  from public.track_rate_limits
  where bucket_key = v_bucket_phone;

  if found and v_rl.blocked_until is not null and v_rl.blocked_until > v_now then
    return jsonb_build_object(
      'found', false,
      'rate_limited', true,
      'retry_after_seconds', greatest(1, ceil(extract(epoch from (v_rl.blocked_until - v_now)))::integer),
      'error_code', 'RATE_LIMITED',
      'message', 'Too many tracking verification attempts from this phone number. Please wait 15 minutes before trying again.'
    );
  end if;

  -- Require BOTH exact Tracking ID and verified registered phone number
  select * into v_row
  from public.contact_messages cm
  where upper(cm.tracking_id) = v_tracking_id
    and coalesce(cm.normalized_phone, '') = v_norm_phone
  limit 1;

  if not found then
    -- Increment Tracking ID failed attempt counter (lock after 6 misses in 15 mins)
    insert into public.track_rate_limits (bucket_key, failed_attempts, window_started_at, blocked_until, updated_at)
    values (v_bucket_id, 1, v_now, null, v_now)
    on conflict (bucket_key) do update
      set failed_attempts = case
            when public.track_rate_limits.window_started_at < v_cutoff then 1
            else public.track_rate_limits.failed_attempts + 1
          end,
          window_started_at = case
            when public.track_rate_limits.window_started_at < v_cutoff then v_now
            else public.track_rate_limits.window_started_at
          end,
          blocked_until = case
            when (
              case
                when public.track_rate_limits.window_started_at < v_cutoff then 1
                else public.track_rate_limits.failed_attempts + 1
              end
            ) >= 6 then v_now + interval '15 minutes'
            else null
          end,
          updated_at = v_now
    returning failed_attempts into v_fail_count;

    -- Increment phone failed attempt counter (lock after 10 misses in 15 mins)
    insert into public.track_rate_limits (bucket_key, failed_attempts, window_started_at, blocked_until, updated_at)
    values (v_bucket_phone, 1, v_now, null, v_now)
    on conflict (bucket_key) do update
      set failed_attempts = case
            when public.track_rate_limits.window_started_at < v_cutoff then 1
            else public.track_rate_limits.failed_attempts + 1
          end,
          window_started_at = case
            when public.track_rate_limits.window_started_at < v_cutoff then v_now
            else public.track_rate_limits.window_started_at
          end,
          blocked_until = case
            when (
              case
                when public.track_rate_limits.window_started_at < v_cutoff then 1
                else public.track_rate_limits.failed_attempts + 1
              end
            ) >= 10 then v_now + interval '15 minutes'
            else null
          end,
          updated_at = v_now;

    -- Generic message prevents probing whether a Tracking ID exists
    return jsonb_build_object(
      'found', false,
      'rate_limited', v_fail_count >= 6,
      'error_code', 'NOT_FOUND_OR_MISMATCH',
      'message', 'No matching enquiry was found. Please check your Tracking ID and confirm you entered the mobile phone number submitted with the enquiry.'
    );
  end if;

  -- Successful verification: clear failure counters
  delete from public.track_rate_limits
  where bucket_key in (v_bucket_id, v_bucket_phone);

  -- Read ONLY public updates (NEVER enquiry_internal_notes or email/private message PII)
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', epu.id,
        'status_at_update', epu.status_at_update,
        'message', epu.message,
        'created_at', epu.created_at
      )
      order by epu.created_at asc
    ),
    '[]'::jsonb
  )
  into v_updates
  from public.enquiry_public_updates epu
  where epu.enquiry_id = v_row.id;

  v_masked_phone := left(coalesce(v_row.normalized_phone, ''), 3) || '****' || right(coalesce(v_row.normalized_phone, ''), 3);

  return jsonb_build_object(
    'found', true,
    'rate_limited', false,
    'tracking_id', v_row.tracking_id,
    'inquiry_status', v_row.inquiry_status,
    'subject', v_row.subject,
    'recipient_unit', v_row.recipient_unit,
    'masked_phone', v_masked_phone,
    'submitted_at', v_row.created_at,
    'status_updated_at', coalesce(v_row.status_updated_at, v_row.updated_at),
    'latest_public_update', coalesce(v_row.last_public_update, 'Official enquiry received by Ablekuma Central Municipal Assembly.'),
    'latest_public_update_at', coalesce(v_row.last_public_update_at, v_row.status_updated_at, v_row.created_at),
    'updates', v_updates
  );
end;
$$;

revoke all on function public.track_enquiry_public(text, text) from public;
grant execute on function public.track_enquiry_public(text, text) to anon, authenticated;

-- ----------------------------------------------------------------------------
-- 9. UPGRADE ATOMIC SMS CLAIM RPCs FOR EDGE FUNCTION (SERVICE_ROLE ONLY)
-- ----------------------------------------------------------------------------
drop function if exists public.claim_contact_sms(uuid);

create or replace function public.claim_contact_sms(p_contact_id uuid)
returns table (
  id uuid,
  ticket_reference text,
  tracking_id text,
  full_name text,
  phone_number text,
  normalized_phone text,
  sms_status text,
  sms_attempts integer,
  created_at timestamptz
)
language sql
security definer
set search_path = public
as $$
  update public.contact_messages cm
  set sms_status = 'processing',
      sms_attempts = cm.sms_attempts + 1,
      sms_error = null,
      updated_at = timezone('utc', now())
  where cm.id = p_contact_id
    and cm.sms_status = 'pending'
  returning
    cm.id,
    cm.ticket_reference,
    cm.tracking_id,
    cm.full_name,
    cm.phone_number,
    cm.normalized_phone,
    cm.sms_status,
    cm.sms_attempts,
    cm.created_at;
$$;

revoke all on function public.claim_contact_sms(uuid) from public, anon, authenticated;
grant execute on function public.claim_contact_sms(uuid) to service_role;

-- Atomic retry lock for failed contact_messages acknowledgements
create or replace function public.claim_retry_contact_sms(p_contact_id uuid)
returns table (
  id uuid,
  tracking_id text,
  full_name text,
  phone_number text,
  normalized_phone text,
  sms_status text,
  sms_attempts integer
)
language sql
security definer
set search_path = public
as $$
  update public.contact_messages cm
  set sms_status = 'processing',
      sms_attempts = cm.sms_attempts + 1,
      sms_error = null,
      updated_at = timezone('utc', now())
  where cm.id = p_contact_id
    and cm.sms_status in ('failed', 'pending')
  returning
    cm.id,
    cm.tracking_id,
    cm.full_name,
    cm.phone_number,
    cm.normalized_phone,
    cm.sms_status,
    cm.sms_attempts;
$$;

revoke all on function public.claim_retry_contact_sms(uuid) from public, anon, authenticated;
grant execute on function public.claim_retry_contact_sms(uuid) to service_role;

-- Atomic retry lock for failed enquiry_sms_logs rows
create or replace function public.claim_retry_sms_log(p_sms_log_id uuid)
returns table (
  id uuid,
  enquiry_id uuid,
  update_id uuid,
  notification_type text,
  recipient_phone text,
  message_body text,
  status text,
  attempts integer
)
language sql
security definer
set search_path = public
as $$
  update public.enquiry_sms_logs esl
  set status = 'processing',
      attempts = esl.attempts + 1,
      error_message = null,
      updated_at = timezone('utc', now())
  where esl.id = p_sms_log_id
    and esl.status = 'failed'
  returning
    esl.id,
    esl.enquiry_id,
    esl.update_id,
    esl.notification_type,
    esl.recipient_phone,
    esl.message_body,
    esl.status,
    esl.attempts;
$$;

revoke all on function public.claim_retry_sms_log(uuid) from public, anon, authenticated;
grant execute on function public.claim_retry_sms_log(uuid) to service_role;
