import { before, after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Database checks for docs/security/2026-12-04-application-security-review.md.
// Each test runs as the `authenticated` role, the way PostgREST runs a client
// request, so it meets the same grants, RLS policies and triggers.
describe("Security review fixes (database)", () => {
  let db: PGlite;
  const owner = "11111111-1111-1111-1111-111111111111";
  const assignee = "22222222-2222-2222-2222-222222222222";
  const bystander = "33333333-3333-3333-3333-333333333333";
  const outsider = "44444444-4444-4444-4444-444444444444";
  const invitee = "55555555-5555-5555-5555-555555555555";
  const unconfirmed = "66666666-6666-6666-6666-666666666666";
  const org = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const ticket = "cccccccc-cccc-cccc-cccc-cccccccccccc";
  const emails: Record<string, string> = {
    [owner]: "owner@example.com",
    [assignee]: "assignee@example.com",
    [bystander]: "bystander@example.com",
    [outsider]: "outsider@example.com",
    [invitee]: "invitee@example.com",
    [unconfirmed]: "unconfirmed@example.com",
  };

  async function scalar(sql: string): Promise<number> {
    const result = await db.query<{ count: string }>(sql);
    return Number(result.rows[0].count);
  }

  async function asUser(user: string, sql: string) {
    const claims = JSON.stringify({ sub: user, email: emails[user], role: "authenticated" });
    await db.exec(
      `set role authenticated; set request.jwt.claim.sub = '${user}'; set request.jwt.claims = '${claims}';`,
    );
    try {
      return await db.exec(sql);
    } finally {
      await db.exec("reset role; reset request.jwt.claim.sub; reset request.jwt.claims;");
    }
  }

  async function asUserQuery<T>(user: string, sql: string) {
    const claims = JSON.stringify({ sub: user, email: emails[user], role: "authenticated" });
    await db.exec(
      `set role authenticated; set request.jwt.claim.sub = '${user}'; set request.jwt.claims = '${claims}';`,
    );
    try {
      return await db.query<T>(sql);
    } finally {
      await db.exec("reset role; reset request.jwt.claim.sub; reset request.jwt.claims;");
    }
  }

  async function asAnon(sql: string) {
    await db.exec("set role anon;");
    try {
      return await db.exec(sql);
    } finally {
      await db.exec("reset role;");
    }
  }

  before(async () => {
    db = new PGlite();
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; grant usage on schema auth to authenticated;
      create table auth.users(id uuid primary key, email text, email_confirmed_at timestamptz, raw_user_meta_data jsonb default '{}');
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb$$;
      alter default privileges in schema public grant all on tables to authenticated, service_role;
      create publication supabase_realtime;
      create schema realtime;
      grant usage on schema realtime to authenticated;
      create table realtime.messages(topic text, extension text, event text, payload jsonb, private boolean);
      alter table realtime.messages enable row level security;
      grant select on realtime.messages to authenticated;
      create function realtime.topic() returns text language sql stable as $$select current_setting('realtime.topic', true)$$;
      create function realtime.send(payload jsonb, event text, topic text, private boolean) returns void language sql as
        $$insert into realtime.messages values (topic, 'broadcast', event, payload, private)$$;`);
    for (const name of readdirSync(join(process.cwd(), "supabase/migrations")).sort()) {
      const sql = readFileSync(join(process.cwd(), "supabase/migrations", name), "utf8").replace(
        /create extension if not exists "?pgcrypto"?[^;]*;/gi,
        "",
      );
      await db.exec(sql);
    }
    await db.exec(`insert into auth.users(id,email,email_confirmed_at) values
        ('${owner}','${emails[owner]}',now()),
        ('${assignee}','${emails[assignee]}',now()),
        ('${bystander}','${emails[bystander]}',now()),
        ('${outsider}','${emails[outsider]}',now()),
        ('${invitee}','${emails[invitee]}',now()),
        ('${unconfirmed}','${emails[unconfirmed]}',null);
      insert into public.organizations(id,name,slug,created_by) values ('${org}','Alpha','alpha','${owner}');
      insert into public.organization_members(organization_id,user_id,role) values
        ('${org}','${assignee}','member'),
        ('${org}','${bystander}','member');`);
    await asUser(
      owner,
      `insert into public.tickets(id,organization_id,title,created_by,assigned_to) values ('${ticket}','${org}','Example ticket','${owner}','${assignee}');`,
    );
  });

  after(async () => {
    await db?.close();
  });

  describe("H1: membership and directory exposure", () => {
    it("does not let an owner insert a membership for an arbitrary user", async () => {
      await assert.rejects(
        asUser(
          owner,
          `insert into public.organization_members(organization_id,user_id,role) values ('${org}','${outsider}','member');`,
        ),
      );
      assert.equal(
        await scalar(
          `select count(*) from public.organization_members where organization_id='${org}' and user_id='${outsider}'`,
        ),
        0,
      );
    });

    it("does not let anonymous callers read organizations", async () => {
      await assert.rejects(asAnon(`select id, created_by from public.organizations;`));
    });
  });

  describe("H2/M5/L9: invitations", () => {
    before(async () => {
      await asUser(
        owner,
        `insert into public.organization_invitations(organization_id,email,role,token,invited_by,expires_at) values
          ('${org}','${emails[invitee]}','member','invite-token-a','${owner}',now() + interval '7 days'),
          ('${org}','${emails[unconfirmed]}','member','invite-token-b','${owner}',now() + interval '7 days'),
          ('${org}','revoke-me@example.com','member','invite-token-c','${owner}',now() + interval '7 days');`,
      );
    });

    it("binds invited_by to the caller", async () => {
      await assert.rejects(
        asUser(
          owner,
          `insert into public.organization_invitations(organization_id,email,role,token,invited_by,expires_at)
            values ('${org}','someone@example.com','member','forged-inviter','${assignee}',now() + interval '7 days');`,
        ),
      );
    });

    it("lets admins revoke but not rewrite an invitation", async () => {
      await assert.rejects(
        asUser(
          owner,
          `update public.organization_invitations set email='attacker@example.com' where token='invite-token-a';`,
        ),
      );
      await assert.rejects(
        asUser(
          owner,
          `update public.organization_invitations set expires_at=now() + interval '1 year' where token='invite-token-a';`,
        ),
      );
      await asUser(
        owner,
        `update public.organization_invitations set revoked_at=now() where token='invite-token-c';`,
      );
      assert.equal(
        await scalar(
          `select count(*) from public.organization_invitations where token='invite-token-c' and revoked_at is not null`,
        ),
        1,
      );
    });

    it("refuses an invitation token presented by a different account", async () => {
      await assert.rejects(
        asUser(outsider, `select public.accept_organization_invitation('invite-token-a');`),
        /invitation_email_mismatch/,
      );
      assert.equal(
        await scalar(
          `select count(*) from public.organization_members where organization_id='${org}' and user_id='${outsider}'`,
        ),
        0,
      );
    });

    it("refuses an invitation for an unconfirmed email address", async () => {
      await assert.rejects(
        asUser(unconfirmed, `select public.accept_organization_invitation('invite-token-b');`),
        /invitation_email_unconfirmed/,
      );
      const visible = await asUserQuery<{ id: string }>(
        unconfirmed,
        `select id from public.organization_invitations where token='invite-token-b';`,
      );
      assert.equal(visible.rows.length, 0);
    });

    it("accepts once for the invited, confirmed address", async () => {
      const result = await asUserQuery<{ slug: string }>(
        invitee,
        `select public.accept_organization_invitation('invite-token-a') as slug;`,
      );
      assert.equal(result.rows[0].slug, "alpha");
      assert.equal(
        await scalar(
          `select count(*) from public.organization_members where organization_id='${org}' and user_id='${invitee}' and role='member'`,
        ),
        1,
      );
      assert.equal(
        await scalar(
          `select count(*) from public.organization_invitations where token='invite-token-a' and accepted_at is not null`,
        ),
        1,
      );
      await assert.rejects(
        asUser(invitee, `select public.accept_organization_invitation('invite-token-a');`),
        /invitation_unavailable/,
      );
    });

    it("is not callable without a session", async () => {
      await assert.rejects(asAnon(`select public.accept_organization_invitation('invite-token-b');`));
    });
  });

  describe("H3: ticket writes follow the lifecycle rules", () => {
    it("rejects edits from a member who is neither author, assignee nor admin", async () => {
      await assert.rejects(
        asUser(bystander, `update public.tickets set title='Hijacked' where id='${ticket}';`),
        /permission to edit/,
      );
      await assert.rejects(
        asUser(bystander, `update public.tickets set assigned_to='${bystander}' where id='${ticket}';`),
      );
    });

    it("rejects status changes the lifecycle does not allow", async () => {
      await assert.rejects(
        asUser(bystander, `update public.tickets set status='in_progress' where id='${ticket}';`),
        /status change is not allowed/,
      );
      await assert.rejects(
        asUser(assignee, `update public.tickets set status='closed' where id='${ticket}';`),
        /status change is not allowed/,
      );
    });

    it("rejects forged SLA breach flags and does not queue breach webhooks", async () => {
      await assert.rejects(
        asUser(assignee, `update public.tickets set first_response_breached=true where id='${ticket}';`),
        /breach flag/,
      );
      await assert.rejects(
        asUser(owner, `update public.tickets set resolution_breached=true where id='${ticket}';`),
        /breach flag/,
      );
      assert.equal(
        await scalar(`select count(*) from public.webhook_deliveries where event_type='sla.breached'`),
        0,
      );
    });

    it("rejects deadline changes that are not part of a priority change", async () => {
      await assert.rejects(
        asUser(
          owner,
          `update public.tickets set first_response_due_at='2099-01-01T00:00:00Z' where id='${ticket}';`,
        ),
        /priority/,
      );
    });

    it("rejects milestone times that do not match the transition", async () => {
      await assert.rejects(
        asUser(
          assignee,
          `update public.tickets set status='in_progress', first_responded_at='2020-01-01T00:00:00Z' where id='${ticket}';`,
        ),
        /first response time/,
      );
    });

    it("keeps bookkeeping columns out of client inserts", async () => {
      await assert.rejects(
        asUser(
          assignee,
          `insert into public.tickets(organization_id,title,created_by,first_response_breached) values ('${org}','Forged','${assignee}',true);`,
        ),
      );
      await assert.rejects(
        asUser(
          assignee,
          `insert into public.tickets(organization_id,title,created_by,first_response_due_at) values ('${org}','Far deadline','${assignee}','2099-01-01T00:00:00Z');`,
        ),
        /deadline is out of range/,
      );
    });

    it("accepts the assignee's legitimate first response and logs it", async () => {
      await asUser(
        assignee,
        `update public.tickets set status='in_progress', first_responded_at=now() where id='${ticket}';`,
      );
      assert.equal(
        await scalar(
          `select count(*) from public.tickets where id='${ticket}' and status='in_progress' and first_responded_at is not null`,
        ),
        1,
      );
      assert.equal(
        await scalar(
          `select count(*) from public.ticket_activities where ticket_id='${ticket}' and activity_type='status_changed' and actor_id='${assignee}' and old_value='open' and new_value='in_progress'`,
        ),
        1,
      );
    });

    it("keeps milestones in step with status changes made without them", async () => {
      await asUser(assignee, `update public.tickets set status='resolved' where id='${ticket}';`);
      assert.equal(
        await scalar(`select count(*) from public.tickets where id='${ticket}' and resolved_at is not null`),
        1,
      );
      await asUser(assignee, `update public.tickets set status='in_progress' where id='${ticket}';`);
      assert.equal(
        await scalar(
          `select count(*) from public.tickets where id='${ticket}' and resolved_at is null and not resolution_breached`,
        ),
        1,
      );
    });

    it("does not let SLA results be toggled to replay breach events", async () => {
      // Give the ticket deadlines that have already passed, as the sweep would see them.
      await db.exec(
        `update public.tickets set first_response_due_at=now() - interval '1 hour', resolution_due_at=now() - interval '1 hour' where id='${ticket}';`,
      );
      await assert.rejects(
        asUser(bystander, `update public.tickets set resolution_breached=true where id='${ticket}';`),
        /permission to change SLA results/,
      );
      await asUser(owner, `update public.tickets set resolution_breached=true where id='${ticket}';`);
      await assert.rejects(
        asUser(owner, `update public.tickets set resolution_breached=false where id='${ticket}';`),
        /breach flag/,
      );
      assert.equal(
        await scalar(
          `select count(*) from public.ticket_activities where ticket_id='${ticket}' and activity_type='sla_breached'`,
        ),
        1,
      );
    });

    it("does not let a priority change remove the SLA deadlines", async () => {
      await assert.rejects(
        asUser(
          owner,
          `update public.tickets set priority='low', first_response_due_at=null, resolution_due_at=null where id='${ticket}';`,
        ),
        /cannot be removed/,
      );
    });

    it("still allows edits to a ticket that has only one SLA deadline", async () => {
      await db.exec(
        `update public.tickets set first_response_due_at=now() + interval '1 hour', resolution_due_at=null where id='${ticket}';`,
      );
      await asUser(owner, `update public.tickets set title='Partial SLA ticket' where id='${ticket}';`);
      assert.equal(
        await scalar(`select count(*) from public.tickets where id='${ticket}' and title='Partial SLA ticket'`),
        1,
      );
      await assert.rejects(
        asUser(
          owner,
          `update public.tickets set priority='low', first_response_due_at=null where id='${ticket}';`,
        ),
        /cannot be removed/,
      );
    });

    it("bounds ticket descriptions", async () => {
      await assert.rejects(
        asUser(
          owner,
          `insert into public.tickets(organization_id,title,description,created_by) values ('${org}','Long','${"x".repeat(10001)}','${owner}');`,
        ),
      );
    });
  });

  describe("M2: the audit log is written by the database", () => {
    it("does not let members insert activity rows", async () => {
      await assert.rejects(
        asUser(
          assignee,
          `insert into public.ticket_activities(organization_id,ticket_id,actor_id,activity_type,old_value,new_value)
            values ('${org}','${ticket}','${owner}','status_changed','open','closed');`,
        ),
      );
    });

    it("records a created activity for the real author", async () => {
      await asUser(
        bystander,
        `insert into public.tickets(id,organization_id,title,created_by) values ('dddddddd-dddd-dddd-dddd-dddddddddddd','${org}','Bystander ticket','${bystander}');`,
      );
      assert.equal(
        await scalar(
          `select count(*) from public.ticket_activities where ticket_id='dddddddd-dddd-dddd-dddd-dddddddddddd' and activity_type='created' and actor_id='${bystander}'`,
        ),
        1,
      );
    });

    it("rejects activity rows whose organization does not match the ticket", async () => {
      await db.exec(
        `insert into public.organizations(id,name,slug,created_by) values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb','Beta','beta','${outsider}');`,
      );
      await assert.rejects(
        db.exec(
          `insert into public.ticket_activities(organization_id,ticket_id,activity_type) values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb','${ticket}','created');`,
        ),
      );
    });
  });

  describe("Resilience of the new rules", () => {
    it("does not let an older, longer description block trusted updates", async () => {
      await db.exec(
        `update public.tickets set description=repeat('y', 10001) where id='dddddddd-dddd-dddd-dddd-dddddddddddd';`,
      );
      await db.exec(
        `update public.tickets set first_response_breached=true where id='dddddddd-dddd-dddd-dddd-dddddddddddd';`,
      );
      await asUser(
        bystander,
        `update public.tickets set title='Still editable' where id='dddddddd-dddd-dddd-dddd-dddddddddddd';`,
      );
      assert.equal(
        await scalar(
          `select count(*) from public.tickets where id='dddddddd-dddd-dddd-dddd-dddddddddddd' and title='Still editable'`,
        ),
        1,
      );
    });

    it("caps how fast one account can post comments through the API", async () => {
      const values = Array.from(
        { length: 30 },
        (_, i) => `('${ticket}','${org}','${bystander}','Comment ${i}')`,
      ).join(",");
      await asUser(
        bystander,
        `insert into public.ticket_comments(ticket_id,organization_id,author_id,content) values ${values};`,
      );
      await assert.rejects(
        asUser(
          bystander,
          `insert into public.ticket_comments(ticket_id,organization_id,author_id,content) values ('${ticket}','${org}','${bystander}','One too many');`,
        ),
        /Too many requests/,
      );
    });

    it("counts backdated and deleted comments toward the cap", async () => {
      const values = Array.from(
        { length: 30 },
        (_, i) => `('${ticket}','${org}','${assignee}','Old comment ${i}', now() - interval '1 hour')`,
      ).join(",");
      await asUser(
        assignee,
        `insert into public.ticket_comments(ticket_id,organization_id,author_id,content,created_at) values ${values};`,
      );
      const oneMore = `insert into public.ticket_comments(ticket_id,organization_id,author_id,content) values ('${ticket}','${org}','${assignee}','One too many');`;
      await assert.rejects(asUser(assignee, oneMore), /Too many requests/);
      await asUser(assignee, `delete from public.ticket_comments where author_id='${assignee}';`);
      await assert.rejects(asUser(assignee, oneMore), /Too many requests/);
    });

    it("does not give comment quota back when the ticket is deleted", async () => {
      const own = "dddddddd-0000-0000-0000-000000000001";
      await asUser(
        invitee,
        `insert into public.tickets(id,organization_id,title,created_by) values ('${own}','${org}','Throwaway','${invitee}');`,
      );
      const values = Array.from(
        { length: 30 },
        (_, i) => `('${own}','${org}','${invitee}','Comment ${i}')`,
      ).join(",");
      await asUser(
        invitee,
        `insert into public.ticket_comments(ticket_id,organization_id,author_id,content) values ${values};`,
      );
      await db.exec(`delete from public.tickets where id='${own}';`);
      assert.equal(await scalar(`select count(*) from public.ticket_comments where author_id='${invitee}'`), 0);
      await assert.rejects(
        asUser(
          invitee,
          `insert into public.ticket_comments(ticket_id,organization_id,author_id,content) values ('${ticket}','${org}','${invitee}','Still capped');`,
        ),
        /Too many requests/,
      );
    });

    it("lets an organization with assigned tickets be deleted", async () => {
      const gamma = "ffffffff-ffff-ffff-ffff-ffffffffffff";
      await db.exec(
        `insert into public.organizations(id,name,slug,created_by) values ('${gamma}','Gamma','gamma','${owner}');
         insert into public.organization_members(organization_id,user_id,role) values ('${gamma}','${assignee}','member');
         insert into public.tickets(organization_id,title,created_by,assigned_to) values ('${gamma}','Assigned','${owner}','${assignee}');`,
      );
      await db.exec(`delete from public.organizations where id='${gamma}';`);
      assert.equal(await scalar(`select count(*) from public.tickets where organization_id='${gamma}'`), 0);
    });
  });

  describe("L1/L8/L9: smaller hardening", () => {
    it("lets users change their name but not their profile email", async () => {
      await assert.rejects(
        asUser(assignee, `update public.profiles set email='spoof@example.com' where id='${assignee}';`),
      );
      await asUser(assignee, `update public.profiles set full_name='Assignee' where id='${assignee}';`);
      assert.equal(
        await scalar(`select count(*) from public.profiles where id='${assignee}' and full_name='Assignee'`),
        1,
      );
    });

    it("does not keep deleted comment text in the audit log", async () => {
      await asUser(
        owner,
        `insert into public.ticket_comments(id,ticket_id,organization_id,author_id,content) values ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee','${ticket}','${org}','${owner}','Secret comment text');`,
      );
      await asUser(owner, `delete from public.ticket_comments where id='eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';`);
      const rows = await db.query<{ metadata: Record<string, unknown> }>(
        `select metadata from public.ticket_activities where activity_type='comment_deleted' and metadata->>'comment_id'='eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'`,
      );
      assert.equal(rows.rows.length, 1);
      assert.equal(JSON.stringify(rows.rows[0].metadata).includes("Secret comment text"), false);
    });

    it("does not let admins delete the organization's SLA policy", async () => {
      await assert.rejects(
        asUser(owner, `delete from public.organization_sla_policies where organization_id='${org}';`),
      );
      assert.equal(
        await scalar(`select count(*) from public.organization_sla_policies where organization_id='${org}'`),
        1,
      );
    });
  });
});
