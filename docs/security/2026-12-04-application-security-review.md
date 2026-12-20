# Application security review, 2026-12-04

Scope: the TenantFlow application at commit `b4f7b62` (`main`), reviewed for issue #7.
This is a defensive, source-level review. No secrets or production data were read, and nothing was tested against a deployed environment.

## Summary

TenantFlow's tenant boundary is mostly sound. Row level security is on for every tenant table, server actions resolve the organization from the slug and the caller's membership (`getTenantContext` plus `assertTenantScoping`), the service-role client is `server-only`, webhook delivery has strong SSRF defenses, and there is no raw HTML rendering.

The main weaknesses come from two patterns:

1. **Authorization enforced only in the app.** Several rules (ticket RBAC from ADR 0005, SLA fields, the audit log, invitation binding) live in server actions, while the database lets any member do more through the public Supabase API with their own session. The publishable key is public by design, so the database policy is the real boundary.
2. **Trust in user-controlled values at redirect and invitation boundaries.** Open redirects through `next`, and invitations that work as bearer tokens for any account.

| Priority | Count | Findings |
| --- | --- | --- |
| Critical | 0 | |
| High | 3 | H1, H2, H3 |
| Medium | 5 | M1 to M5 |
| Low | 10 | L1 to L10 |

No finding was rated Critical: none allows an unauthenticated actor to read or change another tenant's tickets.

## Remediation status (updated 2026-12-20)

Fixed in #9 (merged 2026-12-19). Its migration, `20261212090000_security_review_fixes.sql`, was applied to production on 2026-12-20.

| ID | Status | Notes |
| --- | --- | --- |
| H1 | Fixed | Client inserts on `organization_members` revoked; public directory closed to anonymous users. |
| H2 | Fixed | `accept_organization_invitation()` accepts atomically, only for the invited, confirmed email. Token hashing is still open (see below). |
| H3 | Fixed | Column grants plus the `tickets_enforce_client_write` trigger enforce edit rights, transitions, milestones, deadlines and breach flags. |
| M1 | Fixed | Shared `safeRedirectPath` / `safeRedirectUrl` used by the proxy, auth callback and actions. |
| M2 | Fixed | Activities are written only by triggers; composite foreign key added as `NOT VALID` (validate it once the orphan check returns 0). |
| M3 | Fixed | Security headers in `next.config.ts`. A strict nonce-based CSP is still open. |
| M4 | Fixed | Upstash rate limits on org creation, invitations, comments and webhook retries; the database also caps comments at 30 per minute per author. |
| M5 | Fixed in code | `enable_confirmations = true` locally and the invitation policy requires a confirmed email. Email confirmation must also be on in the hosted project's Auth settings. |
| L1, L4, L8, L10 | Fixed | See #9. |
| L2 | Mostly fixed | Errors go through `userFacingError` and roles are validated, but `updateOrganizationAction` still returns the raw database message (`src/app/org/actions.ts`). |
| L9 | Mostly fixed | Invitation column grants, `invited_by = auth.uid()` and SLA policy delete are fixed. The `created_by` clause in `organizations_select_member` still lets a removed creator read the organization; it exists so `insert ... returning` works when an organization is created. |
| L3 | Accepted | Slug uniqueness reveals that a slug is taken; organization creation is now rate-limited. |
| L5, L6, L7 | Open | Webhook changes (signed timestamp, port limits, encrypted secrets) need a product decision. |

Still open from the follow-ups in #9: hashing invitation tokens (changes the "Copy link" flow), a strict CSP with nonces, recomputing SLA deadlines in the database on insert, and confirming whether `vercel.json`'s `schedules` key runs the background jobs.

## Approach and areas examined

- **Authentication and sessions:** `src/proxy.ts`, `src/lib/supabase/*`, `src/app/(auth)/actions.ts`, `src/app/auth/callback/route.ts`, `supabase/config.toml` (local auth settings).
- **Authorization and tenant isolation:** every migration in `supabase/migrations/`, `src/lib/data/*`, and every server action under `src/app/**/actions.ts`, `src/app/org/[slug]/data/[...screen]/route.ts`.
- **Invitations:** `src/lib/invitations/invitation-utils.ts`, `src/app/org/actions.ts`, `src/app/invite/[token]/*`, ADR 0002.
- **Input handling and output encoding:** form parsing in actions, `react-markdown` usage, mention parsing, `href` construction.
- **Server-side requests:** `src/lib/webhooks/*`, cron route and `src/lib/cron/*`, `vercel.json`.
- **Secrets and configuration:** `process.env` usage, committed files (`git ls-files`), logging.
- **Dependencies and headers:** `npm audit --omit=dev`, `next.config.ts`.

Each finding below was checked against the cited source lines. Where a claim was reproduced, the method is stated. "Confirmed" means the code allows the behavior; it does not mean it was exploited against a live deployment.

### Assumptions and limits

- Hosted Supabase settings (email confirmation, auth rate limits, default table privileges, Realtime version) were not visible. `supabase/config.toml` describes local development only. Findings that depend on them say so.
- The Vercel project configuration (environment variables, protection settings) was not visible.
- No dynamic testing against a running Supabase instance was done for the RLS findings; each one names how to validate it.
- Browser behavior for `redirect()` from server actions was not tested.

## Confirmed findings

### High

#### H1. Owners can add any user to their organization without consent, then read that user's profile

- **Evidence:**
  - Any signed-in user can create an organization and becomes its owner (`supabase/migrations/01_init_multi_tenancy.sql:207-226`, `:358-361`).
  - `members_insert_admin` (`01_init_multi_tenancy.sql:381-390`) only checks the caller's role. It never checks that the added `user_id` agreed or holds an invitation.
  - `profiles_select_self_or_teammates` (`01_init_multi_tenancy.sql:327-338`) reveals `email` and `full_name` of anyone sharing an organization.
  - User IDs are discoverable: anonymous visitors can read every column of public-directory organizations (`02_foundation_hardening.sql:18-23`), including `created_by`.
- **Impact:** an attacker can learn the email and name of any user whose ID they know, and can push that user into an organization, then reach them through assignment and mention notifications that look like they come from TenantFlow. This bypasses the invitation flow that ADR 0002 intends to be the only way in.
- **Likelihood:** high. It needs only a free account and a direct API call with the public key.
- **Fix direction:** restrict `organization_members` inserts to the organization's creator's own row (the existing `on_organization_created` trigger) and to invitation acceptance through a `security definer` function. Expose public-directory organizations through a view with only display columns, not `created_by`.
- **Validate:** as user A, create an organization and `insert` a membership row for user B's ID through the REST API, then `select email from profiles where id = B`. Both should fail after the fix.

#### H2. Invitations are bearer tokens for any account, and acceptance is not atomic

- **Evidence:**
  - `acceptInvitationAction` (`src/app/org/actions.ts:282-365`) looks the invitation up by token with the service-role client and never compares `invitation.email` with the signed-in user's email. The invite page states this outright (`src/app/invite/[token]/page.tsx:236-239`: "This invite was sent to X. You will join as Y.").
  - The acceptance check, the membership insert and the `accepted_at` update are three separate calls; the final update filters only on `id` (`src/app/org/actions.ts:358-361`), not on `accepted_at is null`. ADR 0002 promises an atomic transaction.
  - Tokens are stored in plaintext (`02_foundation_hardening.sql:33`) and are readable by every owner and admin (`:62-65`) and loaded into the members page (`src/lib/data/workspace.ts:137`).
- **Impact:** anyone who obtains an invite link (forwarded email, shared screen, a co-admin, logs) joins with the offered role, which may be `admin`. Concurrent requests with one token can add more than one account.
- **Likelihood:** medium. It needs the link, but links are routinely forwarded.
- **Fix direction:** move acceptance into one `security definer` function that does `update ... set accepted_at = now() where token_hash = $1 and accepted_at is null and revoked_at is null and expires_at > now() returning *`, requires the caller's confirmed email to match, and inserts the membership in the same transaction. Store a SHA-256 hash of the token and show the raw link once.
- **Validate:** accept a token from an account with a different email (should fail); fire two parallel accepts from two accounts (exactly one should succeed).

#### H3. Ticket RBAC and SLA fields are enforced only in the app

- **Evidence:**
  - `tickets_update_member` (`01_init_multi_tenancy.sql:438-442`) lets any member update any column of any ticket in their organization. No later migration narrows it or adds column grants for `tickets`.
  - The real rules (`canEditTicket`, `canReassignTicket`, `canTransitionTicket` in `src/lib/tickets/lifecycle.ts`) run only in `src/app/org/[slug]/tickets/actions.ts`.
  - SLA columns added in `05_phase_3_sla_notifications_webhooks.sql:93-99` are included. Flipping a `*_breached` flag from false to true fires the breach trigger (`20261112220208_phase3_event_pipeline.sql:107-112`), which creates notifications, an `sla_breached` activity and an outbound `sla.breached` webhook.
- **Impact:** a plain member can edit or reassign tickets they do not own, skip the lifecycle state machine (ADR 0004), and forge or hide SLA breaches that reach external systems through webhooks.
- **Likelihood:** medium. It requires a member account, but only a REST `PATCH` with the member's own session.
- **Fix direction:** tighten the update policy to author, assignee, or owner/admin; validate status transitions in a `before update` trigger; revoke `update` on SLA columns from `authenticated` with column-level grants (the same pattern `20261112220208_phase3_event_pipeline.sql:26-27` uses for notifications).
- **Validate:** as a member who is neither author nor assignee, `PATCH /rest/v1/tickets?id=eq.<id>` with `{"first_response_breached": true}` and with a disallowed status change. Both should be rejected, and no `webhook_deliveries` row should appear.

### Medium

#### M1. Open redirect through the `next` parameter

- **Evidence:**
  - `src/lib/supabase/proxy.ts:45-52` checks only `startsWith("/") && !startsWith("//")`, then calls `new URL(nextPath, request.url)`.
  - `safeRedirectPath` (`src/lib/utils.ts:13-18`) also rejects `/\`, but not a leading tab or newline after the slash. `src/app/auth/callback/route.ts:15,22,28` passes its result to `new URL(next, origin)`.
- **Reproduced (Node 22):** `new URL("/\\evil.example", base)`, `new URL("/\t/evil.example", base)` and `new URL("/\n/evil.example", base)` all resolve to `https://evil.example/`, and each passes the corresponding check.
- **Impact:** a signed-in user who opens `/login?next=/%5Cevil.example` is sent off-site by the proxy. The auth callback has the same flaw after a successful code or OTP exchange, so a confirmation or recovery email from the real site can land on an attacker page. The `login` and `signup` actions (`src/app/(auth)/actions.ts:30,61`) pass the same value to `redirect()`; browser behavior there was not verified.
- **Fix direction:** one shared helper used by the proxy, callback and actions: reject any control character or backslash, parse with `new URL(path, origin)`, require `url.origin === origin`, and return `pathname + search + hash`.
- **Validate:** unit tests for `/\t/x.example`, `/\n/x.example`, `/\\x.example`; with a session, `curl -I '/login?next=/%5Cexample.com'` must not return an off-site `Location`.

#### M2. The "immutable" audit log can be forged by members

- **Evidence:** `ticket_activities_insert` (`supabase/migrations/03_ticket_activities.sql:71-77`) lets any member insert any `activity_type`, values and metadata with `actor_id` left null, which renders like a system entry. Unlike comments, activities have no composite `(ticket_id, organization_id)` foreign key (`03_ticket_activities.sql:37-38`), so a row can point at another tenant's ticket ID; the insert's success or failure reveals whether that ID exists.
- **Impact:** fake history entries undermine ADR 0005's audit guarantees; minor cross-tenant ticket ID oracle.
- **Fix direction:** revoke `insert` on `ticket_activities` from `authenticated` and write activities only from triggers or definer functions; add the composite foreign key (the unique key it needs exists at `20261112220208_phase3_event_pipeline.sql:5`).
- **Validate:** as a member, insert `activity_type = 'sla_breached'` with `actor_id` null; it should fail.

#### M3. No security headers

- **Evidence:** `next.config.ts` sets only `cacheComponents` and `partialPrefetching`. No CSP, `frame-ancestors`/`X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, or HSTS is set anywhere in `src`, `next.config.ts` or `vercel.json`, and `poweredByHeader` is left on.
- **Impact:** admin pages (members, webhooks, settings) can be framed for clickjacking; invite tokens in `/invite/[token]` URLs can leak through the `Referer` header to any external resource or link; no CSP backstop behind React's escaping.
- **Fix direction:** add `headers()` in `next.config.ts` with `Content-Security-Policy` (allowing the Supabase and Realtime origins, `frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin` (or `no-referrer` on `/invite/*`), and HSTS; set `poweredByHeader: false`.
- **Validate:** `curl -I` on `/`, `/invite/x` and `/org/<slug>/settings`.

#### M4. No application-level rate limiting

- **Evidence:** nothing in `src` throttles requests. The Upstash client (`src/lib/redis/client.ts`) is used only for the webhook retry queue. Login and signup rely on Supabase Auth limits; the values in `supabase/config.toml` apply to local development only.
- **Impact:** invitation creation (sends email), comment creation (fans out mention notifications and webhook deliveries), and webhook test and retry actions can be driven at any rate by one member, causing email abuse, notification floods and outbound request amplification.
- **Fix direction:** a per-user and per-organization limiter on those actions using the existing Upstash client; confirm hosted Supabase Auth rate limits.
- **Validate:** script repeated `createInvitationAction` calls and confirm they are throttled.

#### M5. Email confirmation is disabled in the committed auth config (environment-dependent)

- **Evidence:** `supabase/config.toml:227` sets `enable_confirmations = false`. `invitations_select_recipient` (`02_foundation_hardening.sql:81-84`) trusts the `email` claim of the JWT.
- **Impact:** wherever confirmation is off, anyone can sign up with an invitee's address before the real person does, read that invitation row including its token, and join. Combined with H2, it also lets a user appear under an email they do not own.
- **Priority rationale:** rated Medium because production settings are unknown. If production also has confirmation off, treat this as High.
- **Fix direction:** confirm email confirmation is on in every hosted project; in the recipient policy and the accept function, also require `email_confirmed_at is not null` for the caller.
- **Validate:** in the hosted project's Auth settings; locally, sign up as an invited address without confirming and select from `organization_invitations`.

### Low

| ID | Finding | Evidence | Fix direction |
| --- | --- | --- | --- |
| L1 | Users can change their own `profiles.email`, so teammates see a spoofed address and the duplicate-member check in `createInvitationAction` can be fooled. | `01_init_multi_tenancy.sql:341-345`; `src/app/org/actions.ts:190-195` | Column grant: allow `update (full_name, avatar_url)` only. |
| L2 | Raw database and auth error messages are returned to clients; `updateMemberRoleAction` does not validate `newRole` at runtime; signup can reveal existing accounts. | e.g. `src/app/org/actions.ts:71,111,149,353,364`, `src/app/(auth)/actions.ts:96` | Log server-side, return fixed messages; validate enum inputs. |
| L3 | "Slug already taken" reveals that a private organization exists, against ADR 0001. | `src/app/org/actions.ts:66-69` | Accept and document as unavoidable, or rate-limit organization creation (M4). |
| L4 | No length limit on ticket descriptions, in the app or the database. | `src/app/org/[slug]/tickets/actions.ts:62`; `01_init_multi_tenancy.sql:72` | App limit plus a `check (char_length(description) <= N)`. |
| L5 | Webhook signatures have no timestamp, and the delivery ID header is not signed, so captured deliveries can be replayed. | `src/lib/webhooks/signer.ts:3-5`; `src/lib/webhooks/transport.ts` | Sign `timestamp.deliveryId.body`, send a timestamp header, document a tolerance window. |
| L6 | Webhook URLs may use any port, and raw connection errors are stored as `last_error` and shown to admins: a small port-scan oracle against public hosts. DNS lookup runs before the 10 second timeout starts. | `src/lib/webhooks/url.ts:11-27`; `src/lib/webhooks/dispatcher.ts`; `src/lib/webhooks/transport.ts` | Allow 443 (or an allowlist); store generic error categories; include DNS in the timeout. |
| L7 | Webhook secrets are stored in plaintext and shown to owners and admins permanently, with no rotation action. Access is correctly limited to owner and admin. | `05_phase_3_sla_notifications_webhooks.sql:296,312-316` | Store in Supabase Vault or encrypted; show once; add rotation. |
| L8 | Deleting a comment keeps its first 100 characters in activity metadata (visible to all members and over Realtime), and the full text in queued webhook payloads. | `05_phase_3_sla_notifications_webhooks.sql:218-226`; `20261112220208_phase3_event_pipeline.sql:127-129` | Stop copying content into audit metadata. |
| L9 | Admins can rewrite any invitation column (`email`, `token`, `accepted_at`); `invited_by` is not tied to the caller; an organization's creator keeps read access after removal; admins can delete the SLA policy, silently stopping breach tracking. | `02_foundation_hardening.sql:68-78`; `01_init_multi_tenancy.sql:355`; `05_phase_3_sla_notifications_webhooks.sql:47,56-60` | Column grants for revoke only; `invited_by = auth.uid()`; drop the `created_by` read clause; prevent deleting the last policy. |
| L10 | `getAppBaseUrl` trusts `x-forwarded-host` when it merely starts with `localhost`, so `localhost.evil.example` passes. Applies only when `NEXT_PUBLIC_APP_URL` and `NEXT_PUBLIC_SITE_URL` are unset, and Supabase's redirect allowlist limits it. | `src/lib/invitations/invitation-utils.ts:93-98` | Compare the exact hostname, or require the env var in production. |

## Observations and questions (not confirmed)

- **Realtime delete events:** `tickets`, `ticket_activities`, `ticket_comments` and `notifications` are published (`04_realtime_collaboration.sql:7-11`, `05_phase_3_sla_notifications_webhooks.sql:359-362`). Supabase documents that delete events are not RLS-filtered and carry the primary key. Check whether the deployed Realtime version leaks deleted row IDs across tenants.
- **Default privileges:** explicit grants in the migrations may be redundant if the hosted project keeps Supabase's default `ALL` grants to client roles. Check with `\dp` on the deployed database; this matters for H3 and L1.
- **Cron schedule key:** `vercel.json` uses a `schedules` object; Vercel's documented format is a `crons` array. If the key is not recognized, background jobs (SLA sweeps, webhook retries) never run. Availability, not security.
- **Storage:** Storage is enabled in `supabase/config.toml` but no buckets or storage policies are defined. Confirm none exist in the hosted project.
- **Local auth strength:** `minimum_password_length = 6` with no complexity, `secure_password_change = false`, MFA off (`supabase/config.toml`). Confirm production is stricter.
- **Invite page details:** an unauthenticated holder of a valid token sees the invitee's and inviter's emails (`src/app/invite/[token]/page.tsx`). Acceptable while the token stays secret; revisit with H2.
- **Defense in depth:** for a public-directory organization, `getTenantContext` returns `currentRole: null` to non-members; `createTicketAction` and `deleteTicketAction` rely on RLS (which does block them) rather than an explicit role check.

## Controls that are working

- RLS is enabled on every tenant table, no policy is `using (true)`, and members cannot change their own role or organization (`01_init_multi_tenancy.sql:273-313`, `:393-409`).
- Every `security definer` function sets `search_path = ''`; worker RPCs are executable only by `service_role`; the `private` schema is revoked from client roles.
- Server actions derive the organization from the slug and membership and call `assertTenantScoping`; the data route validates session, membership and UUIDs and sends `no-store`.
- The service-role client is `server-only`, reads a non-public env var, and is used narrowly (H2 is the exception).
- Webhook SSRF defense: HTTPS only, unicast public addresses only (metadata, CGNAT, IPv4-mapped IPv6, NAT64, ULA and loopback all rejected), DNS pinned to the checked address, no redirects, body discarded, 10 second timeout.
- Cron endpoint: `timingSafeEqual` with a length check, fails closed when `CRON_SECRET` is missing.
- No `dangerouslySetInnerHTML`; `react-markdown` runs with `skipHtml` and the default URL transform; mention IDs are UUID-checked.
- Only `.env.example` is committed; logs contain IDs and error messages, not tokens.
- `npm audit --omit=dev` reported 0 vulnerabilities on 2026-12-04.
- Login returns one generic message for unknown accounts and wrong passwords; sessions are validated with `getClaims()`/`getUser()`.

## Remediation plan

| Order | Item | Priority | Rationale | Suggested follow-up issue |
| --- | --- | --- | --- | --- |
| 1 | H1: membership inserts only through invitation acceptance; public-directory view without `created_by` | High | Any free account can read other users' emails and push them into an org. | "Restrict organization_members inserts to invitation acceptance" |
| 2 | H2 + M5: atomic, email-bound, hashed invitation acceptance; confirm email confirmation in production | High | Invite links grant admin to whoever holds them. | "Bind invitation acceptance to the invited, confirmed email" |
| 3 | H3: ticket update policy, transition trigger, SLA column grants | High | Bypasses ADR 0005 RBAC and forges outbound webhooks. | "Enforce ticket RBAC and SLA fields in the database" |
| 4 | M1: hardened shared redirect helper used by proxy, callback and actions | Medium | Small fix, reproduced, phishing vector. | "Harden next= redirect validation" |
| 5 | M2: activity writes only from triggers; composite foreign key | Medium | Restores audit log integrity. | Include with item 3. |
| 6 | M3: security headers | Medium | Low effort, broad protection. | "Add security headers" |
| 7 | M4: rate limiting on invite, comment and webhook actions | Medium | Abuse and amplification. | "Rate-limit invitation, comment and webhook actions" |
| 8 | L1 to L10 | Low | Hardening; group by area (profiles, errors, webhooks, invitations). | One issue per area. |

Each item's "Validate" step above should become a regression test: RLS findings fit the existing PGlite database tests in `tests/data/`, and M1 fits a unit test of the redirect helper.

## Residual risks to accept or track

- Slug uniqueness inherently reveals that a slug is taken (L3); rate limiting reduces, but does not remove, enumeration.
- Webhook receivers must still deduplicate by delivery ID until L5 lands.
- Findings that depend on hosted Supabase or Vercel settings (M5, the Realtime and default-privilege observations) stay open until someone with project access checks them.
