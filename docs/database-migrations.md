# Database migrations

Schema changes live in `supabase/migrations/` and are applied with the Supabase CLI.
In production they are applied by the **Database migrations** GitHub Actions workflow,
which runs on every push to `main`, alongside Vercel's production build. It doesn't wait
for the build, so migrations can land even if the build fails. What waits is the release:
Vercel's Deployment Check keeps the new version off `tenantflow.tehseenahmed.me` until the
migrations have succeeded.

## Running migrations from the project folder

You need the project's **reference ID** (the part of the Supabase dashboard URL after
`/project/`) and its **database password** (Project Settings > Database).

```bash
npx supabase login                               # opens the browser once
npx supabase link --project-ref <project-ref>    # asks for the database password
npx supabase migration list --remote             # Local vs Remote columns
npx supabase db push --remote                    # applies every migration missing on Remote
```

`db push` lists the migrations it is about to apply and asks for confirmation.

Pull the latest `main` first (`git checkout main && git pull`). `db push` only knows the
migration files in your folder, so an out-of-date folder reports "Remote database is up
to date" even when production is missing a migration.

### First time only: record what is already applied

Already done for production on 2026-12-20: its history records every migration through
`20261212090000`. Use this only for a database whose migrations were run by hand.

`db push` decides what to apply from the `supabase_migrations.schema_migrations`
table. Migrations that were run by hand in the SQL editor are not recorded there, so
`migration list` shows them with an empty **Remote** column and `db push` would try to
run them again and fail.

Mark each migration that is already in the database as applied, then check again:

```bash
npx supabase migration repair --status applied --remote 01 02 03 04 05 20261112220208 20261113174538
# add 20261212090000 too if the security review migration was already run by hand
npx supabase migration list --remote
```

Without `--remote` the CLI targets a local Supabase stack and fails to connect. Only repair
versions you know are in the database. After that, `db push` applies just
the new ones.

## Production: applied automatically before each release

`.github/workflows/database-migrations.yml` runs on every push to `main`, the same commit
Vercel builds for production. It runs `supabase db push` against the session pooler
connection string and records a commit status named `Vercel - tenantflow: migrate-database`,
which Vercel uses as a Deployment Check: the new version only goes live after the
migrations succeed. If the migrations fail, the current version stays live and nothing is
promoted. Pushes run one at a time; if several pushes queue up, an older waiting one is
reported as failed and the newest one is the one that goes live.

(It first listened for Vercel's `vercel.deployment.ready` event, but Vercel never sent it
to this repository, so releases were held with no result.)

### One-time setup

Done for production on 2026-12-20. The steps stay here for a new project or environment.

1. Do the first-time history repair above, so the workflow starts from a clean history.
2. Add one repository secret (GitHub > Settings > Secrets and variables > Actions):
   - `SUPABASE_DB_URL`: the **Session pooler** connection string from the Supabase
     dashboard (**Connect** button at the top of the project), with your database
     password in place of `[YOUR-PASSWORD]`. If the password has characters such as
     `@`, `#`, `/` or `%`, URL-encode them. GitHub's runners have no IPv6, and the
     direct connection string needs it; the session pooler works over IPv4.
3. Merge the workflow to `main`.
4. Run the workflow once by hand from the Actions tab (**Database migrations > Run
   workflow** on `main`). With nothing pending it applies nothing, and it records the
   status `Vercel - tenantflow: migrate-database` on the latest commit.
5. In Vercel, open the project's **Settings > Build and Deployment > Deployment Checks**,
   choose **Add Checks > GitHub**, and under **Select checks to add** pick
   `Vercel - tenantflow: migrate-database` (Vercel only lists checks it has seen on a
   commit, which is why step 4 comes first). Make sure automatic production aliasing is
   on (Settings > Environments > Production).

### When a migration fails

The release is held and the site keeps serving the previous version. Fix the migration
in a new pull request and merge it; Vercel builds again and the workflow retries. A held
deployment can also be released from its Vercel page with **Force Promote**, but only
do that once the database matches what the code expects.

## Writing migrations

- Create a file with `npx supabase migration new <name>`; it gets a timestamped name.
- Migrations run while the previous version of the site is still live, so keep each one
  working for both versions: add new columns, functions and policies first, and remove
  old ones in a later release.
- Never edit a migration that has already been applied; add a new one.
