# Acrodont runbook

For whoever operates the production instance. It follows PLAN.md § Deployment
and Operations and § Backups. Where this page and the plan disagree, the plan
wins and this page is wrong.

Every multi-step procedure is a script under `scripts/`, tested in CI against
stand-ins for `aws`, `terraform`, `gh` and `docker` (`make ops-check`). Don't
paste commands from memory; run the script. Each script's header says what it
checks and what it changes. `scripts/runbook-check.sh` checks every block on
this page parses.

| Script | What it does |
|---|---|
| `scripts/onboard-deployer.sh` | Sets up a machine to deploy. Changes nothing in AWS |
| `scripts/deploy.sh` | Ships the checked-out commit of `main` |
| `scripts/rollback.sh` | Puts an earlier release back |
| `scripts/set-setting.sh KEY=VALUE` | Changes a Terraform setting through the same plan gate |
| `scripts/prod-sql.sh "SQL"` | Runs one batch of SQL from an ops task inside the VPC |
| `scripts/prod-shell.sh` | Opens a shell in an ops task: psql, pg_restore, restore.py |
| `scripts/confirm-user.sh [--admin] USER` | Confirms a registration by hand (within 24 hours of registering), and can grant admin |
| `scripts/init-db-roles.sh` | First-time database roles and SSM secrets |
| `scripts/rotate-db-password.sh` | Rotates the app or backup password, or the signing key |
| `scripts/cutover-db.sh DATABASE` | Points the site and the nightly backup at a restored database |
| `scripts/check-alerts.sh` | Proves alarms reach your inbox |

Terraform is the only deployer: `deploy.sh` sets `image_tag` in `prod.tfvars`
and applies. The state therefore always says what is running. The
authoritative `prod.tfvars` lives in the state bucket. The scripts fetch it and
refuse to upload over a copy someone else changed. There is no GitHub Actions
deploy.

## One-time setup

Done once, by an operator with admin access to the AWS account, the domain's
DNS and the GitHub repository.

1. **Tools and login.** Install the AWS CLI, Terraform 1.11 or later (1.16.5 is
   what CI uses), `gh`, Docker, `jq` and the Session Manager plugin. Install
   Terraform from HashiCorp's release zip: their apt repository fails on Ubuntu
   20.04. Then sign in with `aws configure sso`, which gives you a profile name.

2. **The state bucket.** Put it in a region other than the stack's, so losing
   the stack's region does not also lose the state. Versioning is on so a bad
   state write can be undone:

   ```bash
   export AWS_PAGER=""
   aws s3api create-bucket --bucket acrodont-tfstate-ACCOUNT --region us-east-2 \
     --create-bucket-configuration LocationConstraint=us-east-2
   aws s3api put-bucket-versioning --bucket acrodont-tfstate-ACCOUNT \
     --versioning-configuration Status=Enabled
   ```

3. **The first `prod.tfvars`.** Write `infra/prod.tfvars` and upload it to
   `s3://acrodont-tfstate-ACCOUNT/acrodont/prod.tfvars`. Use `image_tag =
   "bootstrap"`, a placeholder `deploy.sh` replaces, and `desired_count = 0`, so
   no task starts before its secrets exist:

   ```text
   domain_name   = "acrodont.example.org"
   alarm_email   = "you@example.org"
   image_tag     = "bootstrap"
   desired_count = 0
   ```

   Check that the database class can be ordered today. Birdtest's first apply
   failed half-way on a class that was not orderable that day:

   ```bash
   export AWS_PAGER=""
   aws rds describe-orderable-db-instance-options --engine postgres \
     --db-instance-class db.t4g.micro --output text \
     --query 'OrderableDBInstanceOptions[?starts_with(EngineVersion,`16.`)].EngineVersion'
   ```

   If it prints nothing, set `db_instance_class = "db.t3.micro"`. (The
   command takes no `--engine-version 16`: AWS wants a full version there.)

   To have `www.` redirect to the bare domain, add `redirect_www = true`.

4. **Onboard.** Run `scripts/onboard-deployer.sh`. It writes `~/.acrodont-env`,
   initialises Terraform against the state bucket and fetches `prod.tfvars`.
   On the very first setup the state holds no stack, and the script says so:
   its closing plan must then show the whole stack to add. On any later
   machine the plan must show no changes.

5. **The first apply.** Run `terraform -chdir=infra apply -var-file=prod.tfvars`.
   It waits on certificate validation, so create the DNS records in step 6
   while it waits.

6. **DNS**, from `terraform -chdir=infra output`:
   - `acm_validation_records`: the CNAMEs that validate the certificate. The
     apply is still waiting on them, and an output may not be readable until
     it ends: read them from the certificate itself (`aws acm
     list-certificates`, then `aws acm describe-certificate`, under
     `DomainValidationOptions`).
   - `ses_dns_records`: three DKIM CNAMEs, the `mail.` MX and SPF TXT for the
     MAIL FROM domain, and a `_dmarc` TXT. The DMARC record is
     `v=DMARC1; p=none` with no `rua`: it publishes no address, so no
     aggregate reports are sent anywhere. Add `rua` in `infra/outputs.tf`
     when there is a mailbox meant for them.
   - The domain itself: an alias (or CNAME) to `alb_dns_name`; with
     `redirect_www`, another for `www`.

7. **Confirm the alarm subscription.** SNS mails `alarm_email` a confirmation
   link. Until it is clicked, every alarm goes nowhere.

8. **The anomaly monitor.** An account allows only one AWS-services cost
   monitor, and new accounts often have one already. If the first apply failed
   on `aws_ce_anomaly_monitor`, find the existing monitor's ARN, set it with
   `scripts/set-setting.sh anomaly_monitor_arn=ARN`, and apply again:

   ```bash
   export AWS_PAGER=""
   aws ce get-anomaly-monitors --query 'AnomalyMonitors[].[MonitorArn,MonitorName,MonitorType]'
   ```

   If the account is shared with other projects, set `cost_scope = "tag"`. First
   activate the `Project` cost allocation tag in Billing, so the budget and the
   monitor count only acrodont's resources.

9. **The first release.** Run `scripts/deploy.sh`. It builds and pushes the
   backend, ops and frontend images, sets `image_tag` and applies. The
   service is still at no tasks, so nothing starts and it needs no secret.
   It comes before the roles because they are made from an ops task, and
   the ops task's image is one this builds: under the placeholder
   `image_tag` there is none to run.

10. **Database roles and secrets.** Run `scripts/init-db-roles.sh`. It creates
    the three SSM parameters if they don't exist yet (it never overwrites
    one). Then, as the RDS master user, it creates the `acrodont_app` and
    `acrodont_backup` roles from those values. Terraform never sees a secret.
    Then start the service, and pin the zones the first apply chose (a subnet
    cannot change zone later):

    ```bash
    scripts/set-setting.sh desired_count=1
    scripts/set-setting.sh 'azs=["us-east-1a","us-east-1b"]'
    ```

    Use the zones `terraform -chdir=infra output azs` prints.

11. **Prove the alarms work.** Run `scripts/check-alerts.sh` and expect an ALARM
    mail, then an OK mail.

12. **SES production access.** A new account's SES only sends to verified
    addresses. Request production access for the region (type
    "Transactional"; mention the suppression list and the bounce and complaint
    alarms). It took birdtest about a day. **Don't announce the site until it is
    granted.** Until then, confirmation mail reaches no one else. Once granted,
    raise the send rate to 5 a second. The account's rate (usually 14) is
    shared with birdtest, so Acrodont does not take all of it:

    ```bash
    scripts/set-setting.sh mail_max_per_second=5
    ```

13. **The first admin and the first catalog.** Register through the site, then
    confirm and promote yourself (the mail may not arrive while SES is in the
    sandbox). A registration is not an account until it is confirmed, and it
    is deleted 24 hours after registering: run this within the day, or
    register again first.

    ```bash
    scripts/confirm-user.sh --admin YOUR_NAME
    ```

    Upload the licensed catalog at `/admin` from your own files:
    distributions, then lexicons, then leave values. They are stored only as
    rows. Later corrections need no new lexicon: **Replace definitions** and
    **Replace values** on `/admin` take the same file with new definitions,
    or new leave values, and every cascade then shows them. **Replace
    playability** takes the lexicon's file with new playability values:
    Playability Order and Limit by Playability Order then rank by them in
    every search, saved searches included, while a cascade that exists keeps
    the questions it was made with (Duplicate cascade picks them again). A
    lexicon file that changes both definitions and playabilities is refused
    by both pages: upload one that differs from the lexicon in the
    playabilities alone to Replace playability first, then the full file to
    Replace definitions. Each replacement builds the lexicon's index again on
    every task while the old one still serves, so it peaks at two indexes in
    memory, as a definitions replacement does. Then compare the in-memory index sizes `/admin` shows (hover a
    lexicon's or leave value set's Storage) with `task_memory` (2 GiB by
    default). The `acrodont-backend-memory-high` alarm watches this from now
    on.

## Deploying

```bash
scripts/deploy.sh
```

Run it from a clean checkout of `main` once CI's run on `main` is green on
that commit (a branch's run of the same commit is only the Push tier, which
does not count). It refuses otherwise; `--skip-ci-check` exists for
emergencies. In order, it:

1. checks the checkout (clean, with no untracked file where the images are
   built from), the AWS login and account, and that ECS is running what
   `prod.tfvars` names. If ECS's circuit breaker rolled a release back, the
   two disagree, and it tells you to run `scripts/rollback.sh` first. (If the
   service already runs the commit being deployed, an apply of it stopped
   part-way, and this run finishes it.);
2. refuses any change under `backend/migrations/` that is not an added file
   (see below);
3. builds and pushes only the images ECR lacks, tagged with the commit;
4. sets `image_tag`, then runs the **plan gate**: the plan must not delete or
   replace the database, a bucket, the network, a KMS key, an ECR repository,
   the load balancer or its target group, the certificate, the cluster, the
   service or the alarm topic.
   The override is `ACRODONT_ALLOW_DESTRUCTIVE_PLAN=yes` plus typing `destroy`;
5. applies the saved plan;
6. waits for the rollout. The running task must have the new image **and** the
   applied CPU and memory, because a circuit-breaker rollback of a CPU change
   would otherwise still look deployed. It then waits for healthy targets and
   checks `/health`.

A docs-only commit deploys nothing. `infra/` changes plan and apply without
building. The service rolls: the new task serves before the old one drains,
so a deploy has no gap. A warning about the scheduled run means the last
nightly CI run (the Main tier and the scale suite) failed, or is more than
two days old, or does not exist. An old one means the nightly has stopped:
GitHub disables a repository's scheduled workflows after 60 days without
activity, and the last green result would otherwise stand for good. Turn it
back on with `gh workflow enable ci.yml` and start one run
(`gh workflow run ci.yml --ref main`). The warning does not stop the deploy.

**Migrations are append-only and additive.** Never edit or remove an applied
migration. Add a numbered file instead.
- Additive changes are new tables, nullable or defaulted columns, and indexes.
- Drops and renames wait a release.
- A new enum or CHECK value is **not** additive: ship the code that reads it one
  release before the code that writes it.
- The backend runs its migrator with `ignore_missing`, so the previous image
  starts on the newer schema. That is what makes a rollback possible.

**Before launch only: a release that edited `0001_initial.sql` in place**
(each edit is logged in `docs/migration-edits.md`) cannot go on the database
the earlier file made, because sqlx refuses a migration whose checksum changed.
Deploy it with an empty database:

```bash
scripts/deploy.sh --reset-database
```

It deletes every account and everything the app has stored, for good. Never
use it once real users have accounts. After the usual checks it names the
edited migrations and asks for `reset` to be typed. Then it builds the images
while the old release still serves, and works in two applies, each through
the plan gate:

1. The first applies the new release at desired count 0, so the old
   release's deployment is replaced with nothing running. It then waits until
   every task has stopped, including one still draining its connections.
2. It drops and makes again the `public` schema as the app role, in one
   transaction. The roles and their grants are untouched.
3. The second apply sets the desired count back to `prod.tfvars`' value, so
   the only release that can start is the new one, and it migrates the empty
   database as it starts.

A single apply that both changed the image and restored the count let ECS
start a task of the old release to keep the service at its minimum healthy
percent, and that task migrated the empty database with the old file. The
site is down from the first apply until the new release is healthy. If a run
stops part-way, or ECS rolls the release back, run the same command again:
it accepts a rolled-back service, which `scripts/rollback.sh` would refuse
(the releases' `0001_initial.sql` differ), and empties the database again.
Afterwards, every browser that used the site
holds the old accounts' data: log out on the Account page with "Remove this
account's data from this device" on, or clear the site's data in the browser,
and register again. `scripts/rollback.sh` refuses
every release from before the reset, since their `0001_initial.sql` differs.

**Sync compatibility.** A sync API change must stay compatible with the
previous app version for at least `SYNC_RETENTION_DAYS` (30). Devices can be
offline that long. To retire old builds, raise `min_app_version` with
`scripts/set-setting.sh`. Devices below it get `426` after their operations
are applied, and they offer "reload to keep syncing".

A device whose sync request the server itself refuses outright (a `4xx` other
than `401`, `426` and `429`, with the API's JSON `error` body) shows "Can't
sync: reload". It keeps everything it has
not sent, never drops the batch, and asks again every five minutes and after a
reload. A user who reports it has a request the server will not take: look
for the `4xx` on `POST /api/sync` in the app's log. A `4xx` from anything in
front of the app (Nginx's or the load balancer's `408`, a network's sign-in
page) has no such body and reads "Offline" on the device.

Settings are changed the same way:

```bash
scripts/set-setting.sh task_cpu=1024 task_memory=4096
```

**`desired_count=2` doubles every rate limit.** The limits are counted in each
task's memory, not shared, so with two tasks a caller gets each limit twice:
the login limit becomes twenty failures a minute per username instead of ten
(and forty logins a minute per username instead of twenty),
and the same goes for the per-address, search, sync, export and mail limits
(the hourly mail cap and the registrations a day per address among them),
for the event streams an account may hold open (16 a task) and for the Argon2
turns. Terraform refuses more than two tasks. Run two only
when one cannot carry the load, and go back to one afterwards. (A deploy's
minute of two tasks has the same effect and is accepted.)

## Rolling back

```bash
scripts/rollback.sh
```

By default it targets what ECS already rolled back to, if the circuit breaker
acted. Otherwise it offers the previous release in ECR. `--to TAG` names one.
It builds nothing, because ECR's tags are immutable, so the images are still
there. It refuses a target whose migrations were edited, and asks before
running an older image on a schema with newer (additive) migrations. Then it
ships through the same plan gate.

**A `acrodont deploy FAILED` mail** means ECS's circuit breaker rolled a
release back. Terraform's state still names the failed release, so run
`scripts/rollback.sh` before any other apply. The stopped tasks and the log
group say why the release failed.

**Old task definition revisions stay registered.** Each release makes a new
revision of the `acrodont` task definition, and Terraform leaves the earlier
ones `ACTIVE` (`skip_destroy`), so the revision the circuit breaker rolls
back to always exists. The plan still shows the task definition as one to
add and one to destroy: the destroy only drops the old revision from
Terraform's state. `scripts/rollback.sh` does not use the old revisions: it
applies the earlier image tag, which registers a new one. They cost nothing,
hold no secret (only the names of the SSM parameters), and nothing prunes
them, nor needs to: one a release is far from any ECS limit. To tidy the
list, deregister by hand every revision but the one the service runs and the
one before it:

```bash
export AWS_PAGER=""
aws ecs list-task-definitions --family-prefix acrodont --status ACTIVE --sort DESC
aws ecs deregister-task-definition --task-definition acrodont:REVISION
```

The ops, backup and drill task definitions are not kept this way: nothing
rolls back to them. `terraform destroy` leaves the app revisions behind.

## Moving to the shared load balancer

The site can be served by birdtest's load balancer instead of its own
(`infra/shared_alb.tf`), which saves the load balancer and its two public
addresses, about $24 a month. The tasks stay in this VPC; birdtest's stack
peers the two VPCs, and this one registers the tasks in a target group in
birdtest's VPC, across the peering. In order, each step a normal deploy:

1. **This release first, on this stack's own load balancer alone.** Its Nginx
   keeps connections 310 s (the shared load balancer's idle timeout is 300 s,
   this one's 120 s) and trusts `X-Forwarded-For` from `REAL_IP_FROM_PEER`
   too, which stays `127.0.0.1` until step 3.
2. **birdtest names this VPC** (birdtest's RUNBOOK, "Serving another site from
   the load balancer", step 1), and prints the value for step 3 (its step 2).
3. **Both load balancers.** With birdtest's value:

   ```bash
   scripts/deploy.sh --set 'shared_alb={https_listener_arn="...",http_listener_arn="...",security_group_id="sg-...",vpc_id="vpc-...",vpc_cidr="10.20.0.0/16",peering_connection_id="pcx-...",dns_name="...",zone_id="..."}'
   ```

   The plan adds a target group in birdtest's VPC, this site's certificate on
   its https listener, its rules (priority 1000 and up), the route back over
   the peering and the tasks' ingress from its group, and gives the service a
   second target group (a rolling deployment). The deploy's health wait now
   watches the shared target group: the tasks registered across the peering
   and passed its checks. If they never do, `--set shared_alb=null` takes it
   all back out.
4. **Check it through the shared load balancer**, before DNS moves:

   ```bash
   SITE=$(terraform -chdir=infra output -raw site_host)
   SHARED=$(dig +short "$(terraform -chdir=infra output -raw shared_alb_dns_name)" | head -1)
   curl -fsS --resolve "$SITE:443:$SHARED" "https://$SITE/health" && echo ok
   curl -sI --resolve "www.$SITE:443:$SHARED" "https://www.$SITE/" | grep -i '^location'   # with redirect_www
   ```

5. **DNS.** In the domain's Route 53 zone, point the bare name's alias
   record, and www's, at `shared_alb_dns_name` in zone `shared_alb_zone_id`
   (`terraform -chdir=infra output`). Then wait until this stack's own load
   balancer sees no requests (`RequestCount` for `app/acrodont/...`, an hour
   is plenty: an alias answers with a 60-second TTL).
6. **This stack's load balancer goes.** The plan gate refuses deleting a load
   balancer, so it needs the override, and lists what goes: the load
   balancer, its listeners, `acrodont-web` and its group. The alarms move to
   the shared target group.

   ```bash
   ACRODONT_ALLOW_DESTRUCTIVE_PLAN=yes scripts/deploy.sh --set own_alb=false
   ```

To go back after step 6, `--set own_alb=true` makes a new load balancer,
with a new DNS name: point the records at it (step 5 in reverse) before
removing `shared_alb`.

On the shared load balancer, `acrodont-api-5xx` counts the whole load
balancer's own 5xx answers, birdtest's among them: the metric has no target
group. `acrodont-app-5xx` and `acrodont-down` are this site's target group
alone.

## Running SQL in production

The database has no public address. SQL runs from an ops task inside the VPC:

```bash
scripts/prod-sql.sh "SELECT count(*) FROM users"
scripts/prod-shell.sh
```

The SQL travels as an environment override that AWS keeps in the task's
record, and psql's output stays in CloudWatch Logs for 30 days. So **never
select personal columns** (email, password_hash, tokens), and never put a
secret in the SQL. `--as-master` runs as the RDS master user, whose password
RDS keeps and rotates in Secrets Manager. A shell task stops itself after 4
hours, and leaving the shell does not stop it. ECS Exec sessions are not
logged.

Granting admin, or confirming a registration while SES is in the sandbox
(it makes the account from the username's latest registration, which must be
less than 24 hours old; it fails, changing nothing, when the username is
neither an account nor a registration still waiting):

```bash
scripts/confirm-user.sh --admin USERNAME
```

## Rotating secrets

```bash
scripts/rotate-db-password.sh
```

- No option: the app role. `--backup`: the dump's role. `--signing-key`: the
  session key, which signs everyone out.
- The new value goes to SSM first, then the role's password is set from it by
  an ops task, so the password never passes through the operator's machine or
  a log.
- `--resume` finishes an interrupted run without making a new password.
- The RDS master password needs nothing: RDS rotates it.

## Alarms

All alarms go to the `acrodont-alarms` SNS topic and on to `alarm_email`.

| Alarm | Means | First step |
|---|---|---|
| `acrodont-down` | No healthy target for 10 minutes | The service's events and the newest stopped task's reason. A Spot interruption replaces the task within minutes; if Spot capacity cannot place one, `scripts/set-setting.sh use_fargate_spot=false` |
| `acrodont-api-5xx` | The load balancer itself answered 5xx for 15 minutes: no target to send to, or a dropped connection | The service's events and the target group's health; then the Nginx lines in the log group |
| `acrodont-app-5xx` | The application answered 5xx for 15 minutes, though `/health` may still pass | The log group, `level = ERROR` |
| `acrodont-backend-cpu-high` | Over 85% CPU for 15 minutes | Searches or exports? Consider `task_cpu=1024` (and `search_concurrency`) |
| `acrodont-backend-memory-high` | Over 85% memory for 10 minutes | The in-memory index sizes in `/admin` (hover each Storage) against `task_memory`; raise it |
| `acrodont-db-cpu-high` | Database over 80% CPU for 15 minutes | Raise `db_instance_class`; the change applies at once with a short restart, during which the API answers errors and the task stays up (its health checks allow five minutes) |
| `acrodont-db-events` (RDS events) | Low storage, failure, or allocation near the autoscaling ceiling | Raise `db_allocated_storage` |
| `acrodont-no-dump-36h` | No successful dump in 36 hours | The last `backup` log stream; the `acrodont-backup-failed` mail says why |
| `acrodont-no-drill-7d` | No restore drill has passed in seven days: two in a row failed, or the drill is not being started at all | The newest `drill/` log stream. None in the last four days: the schedule `acrodont-drill` (EventBridge Scheduler: is it enabled, and what do its target's errors say?). Then run the drill by hand (The drill, below). It is in ALARM from the first apply until the first drill passes |
| `acrodont-dump-shrank` | A finished dump at least 30% smaller than the last finished one | Check the database size first |
| `acrodont-backup-failed`, `acrodont-drill-failed` | The task exited non-zero, or never started (no image, no secret) | Its log stream, named in the mail; for one that never started, the reason in the mail |
| `acrodont-deploy-failed` | ECS rolled a release back | `scripts/rollback.sh` (above) |
| `acrodont-sync-error-rejection` | A sync operation rejected as `error`: a database error the rules did not expect | Find `sync operation failed with a database error` in the logs |
| `acrodont-ses-bounce-rate`, `-complaint-rate` | Nearing the rate at which SES pauses sending | Who is registering with bad addresses? Bounced addresses are suppressed automatically |
| `acrodont-mail-failed` | An account mail failed to send | The log line has SES's reason |
| `acrodont-mail-capped` | More than `MAIL_MAX_PER_HOUR` (200) account mails were asked for in an hour, and the rest are not being sent: registrations past it are not kept, resets past it send nothing | Who is registering? The Nginx lines for `POST /api/auth/register` in the log group, by client address. A script: it is held to 10 registrations a day per address and the cap is doing its work. Real people: the cap is a backend setting (`MAIL_MAX_PER_HOUR`) |
| Budget, cost anomaly | Spending above 85% of `monthly_budget_usd`, or an anomaly of `anomaly_threshold_usd` or more | Cost Explorer, by service |

The `acrodont-sync` dashboard graphs sync rejections by type and reason. Some
reasons are what ordinary two-device use produces:
- `stale_attempt`, `stale`, `not_active` and `not_deepest`;
- `not_found`, when it follows one of those in the same batch.

A rise in any other reason points to a divergence between the Rust and
TypeScript rules.

## What it costs

The stack is sized for one user at first and 750 accounts at most (`MAX_ACCOUNTS`), each
holding at most 10 MB (`MAX_STORAGE_BYTES_PER_USER`). Approximate us-east-1 prices:

| Item | Monthly |
|---|---|
| App task, 0.5 vCPU and 2 GiB on Fargate Spot (~$21 on demand) | ~$7 |
| Load balancer | ~$18 |
| Public IPv4: the load balancer's two and the task's one | ~$11 |
| RDS `db.t4g.micro`, 20 GiB gp3, 7-day point-in-time recovery | ~$14 |
| Logs, alarms past the free ten, ECR, S3 backups, the master secret | ~$3 |
| **Total** | **~$53** (~$67 with `use_fargate_spot=false`) |

On birdtest's load balancer with `own_alb = false` ("Moving to the shared load
balancer"), the load balancer row and two of the three addresses go: about
$25 less, ~$28 in all.

The domain's registration is extra. `monthly_budget_usd` defaults to 70.

## Backups

| What | Where | Kept |
|---|---|---|
| RDS automated backups, point in time | RDS, same region | 7 days (`db_backup_retention_days`) |
| Nightly `pg_dump --format=custom` and `--schema-only` | `s3://acrodont-production-backups-<account>/daily/YYYY-MM-DD.*`, second region, versioned, object-locked | 90 days |
| The first-of-month dump | `…/monthly/YYYY-MM.*` | a year |

The dump runs at 03:15 UTC as the `acrodont-backup` task: `scripts/backup.py`
on the ops image, with the read-only `acrodont_backup` role. It reports
`Acrodont/Backups` metrics `DumpSucceeded`, `DumpBytes` and `DumpSizeRatio`.
A run that succeeds writes `daily/YYYY-MM-DD.ok` last, holding the dump's
size. A run that fails part-way still leaves a (truncated) `.dump` under the
day's key, locked like any other, but no `.ok`: `restore.py` and the drill
refuse a dump without its marker, or whose size is not the one it names.
The backup role can write dumps but read only the daily dump it copies to
`monthly/`. The drill role can only read. No role may bypass the object lock.

## Restoring

1. **Restore into a new database on the live instance, never over the live
   one.** The new database must be **owned by `acrodont_app` and restored as
   that role**. One the master user makes is one the app role cannot create
   in (the restore stops at its first statement), and one the master user
   restores is one the app can neither read nor migrate. Both routes run in
   `scripts/prod-shell.sh`, whose `DATABASE_URL` is the app role's.
   - **From a nightly dump** (`BUCKET` is the `backups_bucket` output, `DAY`
     the dump's date):

     ```bash
     acrodont-master-psql -c 'CREATE DATABASE acrodont_restored OWNER acrodont_app'
     NEW_URL=$(python3 -c 'import os, urllib.parse as u
     print(u.urlsplit(os.environ["DATABASE_URL"])._replace(path="/acrodont_restored").geturl())')
     python3 /opt/acrodont/scripts/restore.py s3://BUCKET/daily/DAY.dump \
       --s3-region us-west-2 --database-url "$NEW_URL"
     ```

   - **From point-in-time recovery:** restore the RDS instance to a new,
     temporary identifier, **in the `acrodont` DB subnet group and with the
     `acrodont-db` security group**: without both, nothing in the VPC can
     reach it. Then copy it into a new database on the live instance, as a
     dump would be. The temporary instance has the roles and passwords of its
     restore point, so `DATABASE_URL`'s work on it unless the app password was
     rotated since. `TEMP_HOST` is its endpoint:

     ```bash
     acrodont-master-psql -c 'CREATE DATABASE acrodont_restored OWNER acrodont_app'
     NEW_URL=$(python3 -c 'import os, urllib.parse as u
     print(u.urlsplit(os.environ["DATABASE_URL"])._replace(path="/acrodont_restored").geturl())')
     TEMP_URL=$(HOST=TEMP_HOST python3 -c 'import os, urllib.parse as u
     p = u.urlsplit(os.environ["DATABASE_URL"])
     print(p._replace(netloc=p.netloc.rsplit("@", 1)[0] + "@" + os.environ["HOST"] + ":5432").geturl())')
     pg_dump --dbname "$TEMP_URL" --format=custom --file /tmp/pitr.dump
     python3 /opt/acrodont/scripts/restore.py /tmp/pitr.dump --database-url "$NEW_URL"
     ```

     Delete the temporary instance once the cutover has held. Terraform never
     knew it.
2. **Check it before any cutover.** Restore a copy locally with
   `./scripts/dev.py --restore DUMP`. It is scrubbed (every address replaced,
   every password the dev password) and the sequences are bumped. Then open a
   few cascades. `/health` stays not-ready until every catalog index is built
   from the rows. Nothing has to be re-uploaded.
3. **The resync step.** `restore.py` does this every time, and on its own with
   `--bump-only`. It sets every user's `sync_seq` and `sync_floor_seq` to
   `sync_seq + 2^32`. Every device's next sync then answers `resync_required`
   and rebuilds from the server, pushing its unsent operations with that
   pull. It is easy to forget and impossible to skip: without it, a
   device that synced after the restore point would silently ignore rows it
   should pull.
4. **Cut over**, from your own machine:

   ```bash
   scripts/cutover-db.sh acrodont_restored
   ```

   It first checks, as the app role, that the database is owned by that role
   and holds the schema and at least one account, and changes nothing
   otherwise. Then it points **both** `DATABASE_URL` and
   `BACKUP_DATABASE_URL` at it (repointing the app alone leaves the nightly
   dump reading the abandoned database and reporting success), restarts the
   service and checks the site. It says "done" only when the restart is the
   deployment the service settled on: if it says "the restart did not take",
   the tasks serving may still be on the old database, so read the service's
   events, fix the cause and run it again. If it stops anywhere after the
   question ("STOPPED PART-WAY"), run it again with the same name: it writes
   nothing that is already written and restarts the service all the same,
   since until the restart the running tasks hold the old database while the
   nightly dump reads the new one. Run with the old name, it goes back. Tell users what was lost: work pushed after
   the restore point that lived only on the server. Anything still in a
   device's outbox is pushed again and survives. The old database stays
   until you drop it.

## The drill

**Twice a week, automatically.** On Sundays and Wednesdays at 05:00 UTC, the `acrodont-drill` task
(`scripts/drill.py`) restores the newest finished nightly dump into a Postgres
started inside its own task, never on production, as the app role into a
database that role owns, the way step 1 of Restoring does. It then checks:
- every table the schema-only dump names is present;
- migrations are recorded;
- there are users, and every cascade has its questions;
- the sequence bump forces a resync.

It reports `DrillSucceeded` and `DrillSeconds`. A failure mails
`acrodont-drill-failed`. A drill that is never started fails nothing and
mails nothing, so `acrodont-no-drill-7d` alarms when seven days pass with no
drill that passed. Seven days is the longest a CloudWatch alarm can look
back, which is why the drill runs twice a week and not once: drills a week
apart would leave that alarm no margin. Each run is a few minutes of a small
Fargate task and one download of the dump from the second region: cents a
month.

To run one by hand:

```bash
export AWS_PAGER=""
subnets=$(terraform -chdir=infra output -json task_subnets | jq -r 'join(",")')
sg=$(terraform -chdir=infra output -raw task_security_group)
aws ecs run-task --cluster acrodont --task-definition acrodont-drill --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[$subnets],securityGroups=[$sg],assignPublicIp=ENABLED}" \
  --query 'tasks[0].taskArn' --output text
```

**Quarterly, by hand**, the part a machine cannot do:

1. Restore the latest dump locally with `./scripts/dev.py --restore DUMP`, but
   first sign a second browser profile in to the local stack. Its cursor must be
   ahead of the restored server, with unsent grades in its outbox.
2. After the restore, reconnect that profile and check three things: the grades
   were applied, the device resynced rather than diverging, and no operation was
   rejected as `invalid`.
3. Record the date and the drill's `DrillSeconds` below.

| Date | Dump | Restore time | By | Notes |
|---|---|---|---|---|
| | | | | |

## Locally

`./scripts/dev.py --snapshot NAME` saves the development stack's database, and
`./scripts/dev.py --restore NAME` puts it back. Do this before a risky
migration edit. A restore goes into a new database and is swapped in with both
renames in one transaction, so a failed restore leaves the stack as it was. A
production dump is always scrubbed (`scripts/scrub.sql`).
