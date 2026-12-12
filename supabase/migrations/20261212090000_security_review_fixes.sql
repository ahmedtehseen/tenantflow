-- =============================================================================
-- TenantFlow: security review fixes (docs/security/2026-12-04-application-security-review.md)
--
-- Moves the authorization rules the review found enforced only in server
-- actions into the database, where the public Supabase API also meets them.
--
--   H1  organization_members inserts only through trusted code; no anonymous
--       reads of organizations (the public-directory 403 screen reads
--       server-side with the service role).
--   H2  atomic, email-bound invitation acceptance (accept_organization_invitation).
--   M5  invitation recipients must have a confirmed email.
--   H3  ticket RBAC, lifecycle transitions and SLA columns checked by a trigger.
--   M2  ticket activities written only by triggers; composite tenant foreign key.
--   L1  profiles: only full_name and avatar_url are client-writable.
--   L4  ticket description length limit for client writes.
--   M4  database-side cap on new comments per author.
--   L8  comment deletion audit no longer copies comment text.
--   L9  invitations: only revoked_at is client-writable, invited_by is the caller;
--       SLA policies cannot be deleted or inserted by clients.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- H1. Memberships are created only by the organization-created trigger and by
-- invitation acceptance (both security definer), never by direct client inserts.
-- -----------------------------------------------------------------------------
drop policy if exists "members_insert_admin" on public.organization_members;
revoke insert on public.organization_members from authenticated, anon;

-- Public-directory organizations were readable (every column, including
-- created_by) by anyone holding the publishable key. The app only reads them
-- server-side with the service role (ADR 0001), so the client path is removed.
drop policy if exists "organizations_select_public_directory" on public.organizations;
revoke all on public.organizations from anon;

-- -----------------------------------------------------------------------------
-- M5. Whether the caller's email address is confirmed.
-- plpgsql so the auth.users reference resolves at call time.
-- -----------------------------------------------------------------------------
create or replace function public.auth_email_is_confirmed()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return exists (
    select 1 from auth.users u
    where u.id = (select auth.uid())
      and u.email_confirmed_at is not null
  );
end;
$$;

revoke all on function public.auth_email_is_confirmed() from public, anon;
grant execute on function public.auth_email_is_confirmed() to authenticated;

drop policy if exists "invitations_select_recipient" on public.organization_invitations;
create policy "invitations_select_recipient"
  on public.organization_invitations for select
  to authenticated
  using (
    lower(email) = lower(auth.jwt() ->> 'email')
    and public.auth_email_is_confirmed()
  );

-- -----------------------------------------------------------------------------
-- L9. Invitations: clients may only revoke, and only as themselves.
-- -----------------------------------------------------------------------------
revoke update on public.organization_invitations from authenticated;
grant update (revoked_at) on public.organization_invitations to authenticated;

drop policy if exists "invitations_insert_admin" on public.organization_invitations;
create policy "invitations_insert_admin"
  on public.organization_invitations for insert
  to authenticated
  with check (
    public.has_org_role(organization_id, array['owner', 'admin']::public.org_role[])
    and invited_by = (select auth.uid())
    and accepted_at is null
    and revoked_at is null
  );

-- -----------------------------------------------------------------------------
-- H2. Accept an invitation in one transaction. The invitation is claimed with a
-- conditional UPDATE, so concurrent requests with one token add one member, and
-- only the invited, confirmed email address can claim it.
-- -----------------------------------------------------------------------------
create or replace function public.accept_organization_invitation(p_token text)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_email text;
  v_confirmed_at timestamptz;
  v_invitation public.organization_invitations;
  v_slug text;
begin
  if v_uid is null then
    raise exception 'invitation_requires_sign_in' using errcode = '28000';
  end if;

  select u.email, u.email_confirmed_at
    into v_email, v_confirmed_at
    from auth.users u
   where u.id = v_uid;

  select *
    into v_invitation
    from public.organization_invitations i
   where i.token = p_token
     and i.accepted_at is null
     and i.revoked_at is null
     and i.expires_at > now()
   for update;

  if not found then
    raise exception 'invitation_unavailable' using errcode = 'P0002';
  end if;

  if v_email is null or lower(v_invitation.email) <> lower(v_email) then
    raise exception 'invitation_email_mismatch' using errcode = '42501';
  end if;

  if v_confirmed_at is null then
    raise exception 'invitation_email_unconfirmed' using errcode = '42501';
  end if;

  update public.organization_invitations
     set accepted_at = now()
   where id = v_invitation.id
     and accepted_at is null;

  if not found then
    raise exception 'invitation_unavailable' using errcode = 'P0002';
  end if;

  -- Existing members keep their current role.
  insert into public.organization_members (organization_id, user_id, role)
  values (v_invitation.organization_id, v_uid, v_invitation.role::public.org_role)
  on conflict (organization_id, user_id) do nothing;

  select o.slug into v_slug
    from public.organizations o
   where o.id = v_invitation.organization_id;

  return v_slug;
end;
$$;

revoke all on function public.accept_organization_invitation(text) from public, anon;
grant execute on function public.accept_organization_invitation(text) to authenticated;

-- -----------------------------------------------------------------------------
-- H3. Ticket writes from client sessions follow ADR 0004/0005 in the database.
--
-- Column privileges keep bookkeeping columns (created_at, updated_at, breach
-- flags on insert) out of client reach. The trigger below applies the rules of
-- src/lib/tickets/lifecycle.ts and only accepts SLA values that are consistent
-- with the transition being made. Trusted writers (service role, security
-- definer functions such as process_sla_breaches, referential actions and
-- migrations) do not run as `authenticated` and are not checked.
-- -----------------------------------------------------------------------------
revoke insert, update on public.tickets from authenticated;
grant insert (
  id, organization_id, title, description, status, priority, created_by,
  assigned_to, first_response_due_at, resolution_due_at, first_responded_at,
  resolved_at
) on public.tickets to authenticated;
grant update (
  title, description, status, priority, assigned_to,
  first_response_due_at, resolution_due_at, first_responded_at,
  first_response_breached, resolved_at, resolution_breached
) on public.tickets to authenticated;

create or replace function private.enforce_ticket_write()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  -- Tolerated clock difference between the app server and the database.
  v_skew constant interval := interval '5 minutes';
  v_uid uuid;
  v_is_admin boolean;
  v_is_author boolean;
  v_is_assignee boolean;
  v_reopening boolean;
  v_policy public.organization_sla_policies;
  v_has_policy boolean;
  v_response_minutes integer;
  v_resolution_minutes integer;
  v_week_minutes integer;
  v_created timestamptz;
begin
  if current_user <> 'authenticated' then
    return new;
  end if;

  v_uid := (select auth.uid());

  -- SLA deadline bounds for the ticket's priority. A deadline counts business
  -- minutes only, so it lies between created_at + target and created_at plus
  -- enough whole weeks to contain the target.
  select * into v_policy
    from public.organization_sla_policies p
   where p.organization_id = new.organization_id;
  v_has_policy := found;
  if v_has_policy then
    v_response_minutes := case new.priority
      when 'urgent' then v_policy.urgent_response_minutes
      when 'high' then v_policy.high_response_minutes
      when 'medium' then v_policy.medium_response_minutes
      else v_policy.low_response_minutes end;
    v_resolution_minutes := case new.priority
      when 'urgent' then v_policy.urgent_resolution_minutes
      when 'high' then v_policy.high_resolution_minutes
      when 'medium' then v_policy.medium_resolution_minutes
      else v_policy.low_resolution_minutes end;
    v_week_minutes := greatest(1, cardinality(v_policy.business_days)
      * (extract(epoch from (v_policy.business_end_time - v_policy.business_start_time)) / 60)::integer);
  end if;

  -- L4. Checked here rather than as a table constraint so that older, longer
  -- descriptions never block trusted writers such as the SLA sweep.
  if new.description is not null
     and char_length(new.description) > 10000
     and (tg_op = 'INSERT' or new.description is distinct from old.description) then
    raise exception 'Ticket description must be 10,000 characters or fewer.' using errcode = '22001';
  end if;

  if tg_op = 'INSERT' then
    v_created := new.created_at;
    new.first_response_breached := false;
    new.resolution_breached := false;

    if new.first_responded_at is not null
       and (new.status = 'open'
            or new.first_responded_at not between now() - v_skew and now() + v_skew) then
      raise exception 'Invalid first response time' using errcode = '42501';
    end if;
    if new.resolved_at is not null
       and (new.status not in ('resolved', 'closed')
            or new.resolved_at not between now() - v_skew and now() + v_skew) then
      raise exception 'Invalid resolution time' using errcode = '42501';
    end if;
  else
    v_created := old.created_at;
    v_is_admin := public.has_org_role(old.organization_id, array['owner', 'admin']::public.org_role[]);
    v_is_author := old.created_by is not null and old.created_by = v_uid;
    v_is_assignee := old.assigned_to is not null and old.assigned_to = v_uid;

    -- canEditTicket / canReassignTicket
    if (new.title, new.description, new.priority, new.assigned_to)
       is distinct from (old.title, old.description, old.priority, old.assigned_to)
       and not (v_is_admin or v_is_author or v_is_assignee) then
      raise exception 'You do not have permission to edit this ticket.' using errcode = '42501';
    end if;

    -- canTransitionTicket (ADR 0004)
    if new.status is distinct from old.status then
      -- Parenthesized: PL/pgSQL ends an IF condition at the first THEN.
      if not (case
        when old.status = 'open' and new.status = 'in_progress' then
          old.assigned_to is null or v_is_assignee or v_is_admin
        when old.status = 'in_progress' and new.status in ('resolved', 'open') then
          v_is_assignee or v_is_admin
        when old.status = 'resolved' and new.status = 'closed' then
          v_is_author or v_is_admin
        when old.status = 'resolved' and new.status = 'in_progress' then
          v_is_author or v_is_assignee or v_is_admin
        when old.status = 'closed' and new.status = 'open' then
          v_is_admin
        else false
      end) then
        raise exception 'This ticket status change is not allowed.' using errcode = '42501';
      end if;
    end if;

    v_reopening := old.status in ('resolved', 'closed') and new.status in ('open', 'in_progress');

    -- The milestones follow the status, whichever client made the change
    -- (mirrors evaluateStatusTransitionSLA in src/lib/sla/ticket-sla.ts).
    if old.status = 'open' and new.status = 'in_progress'
       and old.first_responded_at is null and new.first_responded_at is null then
      new.first_responded_at := now();
      new.first_response_breached := old.first_response_breached
        or (new.first_response_due_at is not null and new.first_responded_at > new.first_response_due_at);
    end if;
    if new.status = 'resolved' and old.status <> 'resolved'
       and old.resolved_at is null and new.resolved_at is null then
      new.resolved_at := now();
      new.resolution_breached := old.resolution_breached
        or (new.resolution_due_at is not null and new.resolved_at > new.resolution_due_at);
    end if;
    if v_reopening then
      new.resolved_at := null;
      new.resolution_breached := false;
    end if;

    -- Milestones are only recorded by the transition that reaches them.
    if new.first_responded_at is distinct from old.first_responded_at
       and not (old.first_responded_at is null
                and old.status = 'open' and new.status = 'in_progress'
                and new.first_responded_at between now() - v_skew and now() + v_skew) then
      raise exception 'Invalid first response time' using errcode = '42501';
    end if;

    if new.resolved_at is distinct from old.resolved_at
       and not (
         (old.resolved_at is null and old.status <> 'resolved' and new.status = 'resolved'
          and new.resolved_at between now() - v_skew and now() + v_skew)
         or (v_reopening and new.resolved_at is null)
       ) then
      raise exception 'Invalid resolution time' using errcode = '42501';
    end if;

    -- Deadlines are recalculated only when the priority changes.
    if (new.first_response_due_at, new.resolution_due_at)
       is distinct from (old.first_response_due_at, old.resolution_due_at)
       and (new.priority is not distinct from old.priority or not v_has_policy) then
      raise exception 'SLA deadlines can only change with the ticket priority' using errcode = '42501';
    end if;
    if v_has_policy
       and ((old.first_response_due_at is not null and new.first_response_due_at is null)
            or (old.resolution_due_at is not null and new.resolution_due_at is null)) then
      raise exception 'SLA deadlines cannot be removed' using errcode = '42501';
    end if;

    -- Breach flags change only through an edit or a status change by someone
    -- allowed to make it, and are cleared only when the deadline itself moves
    -- (or the ticket is reopened), so a flag cannot be toggled to replay the
    -- breach notifications and webhooks.
    if (new.first_response_breached, new.resolution_breached)
       is distinct from (old.first_response_breached, old.resolution_breached)
       and not (v_is_admin or v_is_author or v_is_assignee or new.status is distinct from old.status) then
      raise exception 'You do not have permission to change SLA results on this ticket.' using errcode = '42501';
    end if;
    if old.first_response_breached and not new.first_response_breached
       and new.first_response_due_at is not distinct from old.first_response_due_at then
      raise exception 'Invalid first response breach flag' using errcode = '42501';
    end if;
    if old.resolution_breached and not new.resolution_breached
       and not v_reopening
       and new.resolution_due_at is not distinct from old.resolution_due_at then
      raise exception 'Invalid resolution breach flag' using errcode = '42501';
    end if;

    -- A breach flag may only change to a value its deadline supports.
    if new.first_response_breached is distinct from old.first_response_breached
       and not (case
         when new.first_response_breached then
           new.first_response_due_at is not null
           and coalesce(new.first_responded_at, now() + v_skew) > new.first_response_due_at
         else
           new.first_response_due_at is null
           or coalesce(new.first_responded_at, now() - v_skew) <= new.first_response_due_at
       end) then
      raise exception 'Invalid first response breach flag' using errcode = '42501';
    end if;

    if new.resolution_breached is distinct from old.resolution_breached
       and not (case
         when new.resolution_breached then
           new.resolution_due_at is not null
           and coalesce(new.resolved_at, now() + v_skew) > new.resolution_due_at
         else
           v_reopening
           or new.resolution_due_at is null
           or coalesce(new.resolved_at, now() - v_skew) <= new.resolution_due_at
       end) then
      raise exception 'Invalid resolution breach flag' using errcode = '42501';
    end if;
  end if;

  if v_has_policy then
    if new.first_response_due_at is not null
       and (tg_op = 'INSERT' or new.first_response_due_at is distinct from old.first_response_due_at)
       and new.first_response_due_at not between
         v_created + make_interval(mins => v_response_minutes) - v_skew
         and v_created + make_interval(weeks => ceil(v_response_minutes::numeric / v_week_minutes)::integer + 1, days => 1) then
      raise exception 'First response deadline is out of range' using errcode = '42501';
    end if;
    if new.resolution_due_at is not null
       and (tg_op = 'INSERT' or new.resolution_due_at is distinct from old.resolution_due_at)
       and new.resolution_due_at not between
         v_created + make_interval(mins => v_resolution_minutes) - v_skew
         and v_created + make_interval(weeks => ceil(v_resolution_minutes::numeric / v_week_minutes)::integer + 1, days => 1) then
      raise exception 'Resolution deadline is out of range' using errcode = '42501';
    end if;
  elsif tg_op = 'INSERT' and (new.first_response_due_at is not null or new.resolution_due_at is not null) then
    raise exception 'SLA deadlines require an SLA policy' using errcode = '42501';
  end if;

  return new;
end;
$$;

revoke all on function private.enforce_ticket_write() from public, anon, authenticated;

drop trigger if exists tickets_enforce_client_write on public.tickets;
create trigger tickets_enforce_client_write
  before insert or update on public.tickets
  for each row execute function private.enforce_ticket_write();

-- -----------------------------------------------------------------------------
-- M2. The audit log is written by triggers only.
-- -----------------------------------------------------------------------------
create or replace function private.log_ticket_activity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := (select auth.uid());
begin
  -- Deleting an organization clears assignees through the membership foreign
  -- key while its tickets are being removed; there is nothing left to audit.
  if not exists (select 1 from public.organizations o where o.id = new.organization_id) then
    return new;
  end if;

  if v_actor is not null
     and not exists (select 1 from public.profiles p where p.id = v_actor) then
    v_actor := null;
  end if;

  if tg_op = 'INSERT' then
    insert into public.ticket_activities
      (organization_id, ticket_id, actor_id, activity_type, old_value, new_value, metadata)
    values
      (new.organization_id, new.id, v_actor, 'created', null, new.status::text,
       jsonb_build_object('priority', new.priority, 'assigned_to', new.assigned_to));
    return new;
  end if;

  if new.status is distinct from old.status then
    insert into public.ticket_activities
      (organization_id, ticket_id, actor_id, activity_type, old_value, new_value)
    values
      (new.organization_id, new.id, v_actor, 'status_changed', old.status::text, new.status::text);
  end if;

  if new.priority is distinct from old.priority then
    insert into public.ticket_activities
      (organization_id, ticket_id, actor_id, activity_type, old_value, new_value)
    values
      (new.organization_id, new.id, v_actor, 'priority_changed', old.priority::text, new.priority::text);
  end if;

  if new.assigned_to is distinct from old.assigned_to then
    insert into public.ticket_activities
      (organization_id, ticket_id, actor_id, activity_type, old_value, new_value)
    values
      (new.organization_id, new.id, v_actor, 'assignee_changed', old.assigned_to::text, new.assigned_to::text);
  end if;

  if new.title is distinct from old.title
     or nullif(new.description, '') is distinct from nullif(old.description, '') then
    insert into public.ticket_activities
      (organization_id, ticket_id, actor_id, activity_type, old_value, new_value, metadata)
    values
      (new.organization_id, new.id, v_actor, 'details_updated', null, null,
       jsonb_build_object('title_changed', new.title is distinct from old.title));
  end if;

  return new;
end;
$$;

revoke all on function private.log_ticket_activity() from public, anon, authenticated;

drop trigger if exists tickets_log_activity on public.tickets;
create trigger tickets_log_activity
  after insert or update on public.tickets
  for each row execute function private.log_ticket_activity();

drop policy if exists "ticket_activities_insert" on public.ticket_activities;
revoke insert, update, delete on public.ticket_activities from authenticated, anon;

-- New rows must point at a ticket in the same organization. Existing rows are
-- not re-checked here; see the pull request for the validation query.
alter table public.ticket_activities
  add constraint ticket_activities_ticket_org_fk
  foreign key (ticket_id, organization_id)
  references public.tickets (id, organization_id)
  on delete cascade
  not valid;

-- -----------------------------------------------------------------------------
-- L8. Keep comment text out of the audit log once the comment is deleted.
-- -----------------------------------------------------------------------------
create or replace function public.log_comment_deleted_activity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.tickets where id = old.ticket_id) then
    insert into public.ticket_activities (
      organization_id, ticket_id, actor_id, activity_type, old_value, new_value, metadata
    ) values (
      old.organization_id,
      old.ticket_id,
      (select auth.uid()),
      'comment_deleted',
      null,
      null,
      jsonb_build_object('comment_id', old.id, 'author_id', old.author_id)
    );
  end if;
  return old;
end;
$$;

revoke all on function public.log_comment_deleted_activity() from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- L1. Profile email follows auth.users only.
-- -----------------------------------------------------------------------------
revoke update on public.profiles from authenticated;
grant update (full_name, avatar_url) on public.profiles to authenticated;

-- -----------------------------------------------------------------------------
-- L9. Every organization keeps exactly the SLA policy seeded at creation.
-- -----------------------------------------------------------------------------
revoke insert, delete on public.organization_sla_policies from authenticated;

-- -----------------------------------------------------------------------------
-- M4. New comments notify people and queue webhooks, so the database applies
-- the same cap as saveCommentAction to direct API inserts.
-- -----------------------------------------------------------------------------
create index if not exists idx_ticket_comments_author_created
  on public.ticket_comments (author_id, created_at desc);

-- Deleted comments still count (their deletion is logged), so deleting
-- recent comments does not buy back quota for the notifications and webhooks
-- they already produced.
create index if not exists idx_ticket_activities_comment_deleted_author
  on public.ticket_activities ((metadata ->> 'author_id'), created_at desc)
  where activity_type = 'comment_deleted';

create or replace function private.enforce_comment_rate()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Security definer changes current_user, so check the role the request
  -- runs as (PostgREST sets it with SET ROLE). Only client writes are capped.
  if current_setting('role', true) is distinct from 'authenticated' then
    return new;
  end if;

  -- The caller cannot backdate a comment out of the window.
  new.created_at := now();

  -- One check at a time per author, so overlapping inserts can't each see
  -- only their own rows. Each query below takes a fresh snapshot, so it sees
  -- comments committed by the transaction that held the lock before.
  perform pg_advisory_xact_lock(hashtextextended('comment-rate:' || new.author_id::text, 0));

  -- Count every comment the author made in the last minute, in any
  -- organization, including ones since deleted (their deletion is logged).
  if (select count(*)
        from public.ticket_comments c
       where c.author_id = new.author_id
         and c.created_at > now() - interval '1 minute')
     + (select count(*)
          from public.ticket_activities a
         where a.activity_type = 'comment_deleted'
           and a.metadata ->> 'author_id' = new.author_id::text
           and a.created_at > now() - interval '1 minute') >= 30 then
    raise exception 'Too many requests. Please wait a few minutes and try again.' using errcode = '54000';
  end if;
  return new;
end;
$$;

revoke all on function private.enforce_comment_rate() from public, anon, authenticated;

drop trigger if exists ticket_comments_enforce_rate on public.ticket_comments;
create trigger ticket_comments_enforce_rate
  before insert on public.ticket_comments
  for each row execute function private.enforce_comment_rate();
