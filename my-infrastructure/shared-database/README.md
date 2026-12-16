# Shared PostgreSQL Flexible Server

This Terraform root creates one Azure Database for PostgreSQL Flexible Server
shared by dev and prod, replacing the ephemeral PostgreSQL sidecar in the
backend Container App. Each environment has its own database and login role:

```
rg-sed-shared
└── psql-sed-shared (PostgreSQL 17, B_Standard_B1ms, 32 GiB, 7-day PITR)
      ├── database sed_dev    owner role sed_dev   -> dev backend
      └── database sed_prod   owner role sed_prod  -> prod backend
```

It is a separate root (state key `backend-shared-database.tfstate`) so that the
dev and prod pipelines can never destroy it. **CI does not apply it; only an
operator does.** Neither the dev nor the prod pipeline needs new Azure
permissions: each backend only receives a new `database-url` value in its Key
Vault.

## Cost

Applying this root starts billing immediately, 24/7, whether or not anything
connects: roughly **£14/month** for B1ms compute plus 32 GiB storage in UK
South. Backup storage up to the provisioned 32 GiB is included. The lock,
firewall rules and databases are free. Check the Azure pricing calculator
before applying. Do not stop the server to save money: it is shared, so
stopping it takes prod down.

## Security trade-offs (accepted)

- Public access with the "Allow Azure services" rule (0.0.0.0) admits
  connections from any Azure IP, including other tenants. Protection relies on
  enforced TLS, strong per-role passwords and `CONNECT` revoked from `PUBLIC`.
- The `pgadmin` server admin is for operators only; apps never use it.
- Heavy dev load, restarts and maintenance windows also affect prod.
- Point-in-time restore restores the whole server to a new server.
- Checkov findings CKV_AZURE_136 (geo-redundant backup), CKV2_AZURE_57
  (private endpoint) and CKV2_AZURE_26 (Azure-services firewall rule) are
  suppressed inline in [main.tf](main.tf) for these reasons. Remove the
  suppressions when private networking is added.

## 1. Pre-flight

1. Check B1ms and PostgreSQL 17 availability in UK South:
   `az postgres flexible-server list-skus -l uksouth -o table`.
2. Confirm `psql-sed-shared.postgres.database.azure.com` is not taken; change
   `server_name` in [shared.tfvars](shared.tfvars) if it is.
3. The operator needs Contributor on the subscription (or the new resource
   group) and access to the `sedtfstate4644` state container. Creating the
   delete lock needs Owner or User Access Administrator, which the team does
   not have, so [shared.tfvars](shared.tfvars) sets `create_delete_lock = false`
   and `prevent_destroy` is the safeguard. An Owner can add the lock in the
   portal (server > Locks > Add, type **Delete**) or set it to `true` and apply.
4. Generate three strong passwords in a password manager: server admin,
   `sed_dev` and `sed_prod`. Never commit them.

## 2. Apply

```sh
az login
export ARM_SUBSCRIPTION_ID="$(az account show --query id -o tsv)"   # AzureRM 4.x requires it
read -s TF_VAR_admin_password; export TF_VAR_admin_password
cd my-infrastructure/shared-database
terraform init
terraform plan -var-file=shared.tfvars -out=tfplan
terraform apply tfplan
```

`admin_password` is ephemeral, so it must still be set in the same shell when
running `terraform apply tfplan`.

The admin password is write-only and is not stored in Terraform state.
To rotate it, change `TF_VAR_admin_password` and increment
`admin_password_version`. For `psql` access from a laptop, add its IP via
`-var 'admin_ip_allowlist={laptop="203.0.113.10"}'`.

Verify in the portal: status **Ready**, version 17; Networking shows public
access and "Allow public access from any Azure service" ticked; databases
`sed_dev` and `sed_prod` exist; server parameter `require_secure_transport` is
**ON**; the delete lock is present.

## 3. Create the per-environment roles (one-off)

The azurerm provider cannot manage roles inside PostgreSQL. Open the server's
**Connect > Cloud Shell** (or `psql` from an allow-listed IP), connect as
`pgadmin` to database `postgres` with `sslmode=require`, and run:

```sql
-- \password keeps passwords out of shell history.
CREATE ROLE sed_dev  LOGIN CONNECTION LIMIT 20;
\password sed_dev
CREATE ROLE sed_prod LOGIN CONNECTION LIMIT 20;
\password sed_prod

-- PG16+: the creator must be a member to hand over ownership.
GRANT sed_dev  TO pgadmin;
GRANT sed_prod TO pgadmin;

ALTER DATABASE sed_dev  OWNER TO sed_dev;
ALTER DATABASE sed_prod OWNER TO sed_prod;

REVOKE CONNECT, TEMPORARY ON DATABASE sed_dev  FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE sed_prod FROM PUBLIC;
```

On Azure, the `public` schema of a database created through Azure is owned by
`azure_pg_admin`, not the database owner, so each role cannot create tables
until it owns its schema. Connect as `pgadmin` to **each** database and run:

```sql
-- In sed_dev:
ALTER SCHEMA public OWNER TO sed_dev;
-- In sed_prod:
ALTER SCHEMA public OWNER TO sed_prod;
```

Each role can then run `prisma migrate deploy` in its own database.

Check isolation: connecting as `sed_dev` to `dbname=sed_prod` must fail with
*permission denied for database*; connecting to `dbname=sed_dev` must succeed.

The B1ms tier allows about 50 connections; the 20-connection limit per role
stops one environment starving the other.

## 4. Dev cutover (fresh database)

1. In the **dev** Key Vault, add a new version of the `database-url` secret
   (URL-encode the password):

   ```
   postgresql://sed_dev:<url-encoded-password>@psql-sed-shared.postgres.database.azure.com:5432/sed_dev?sslmode=require
   ```

2. In a PR, set `use_shared_database = true` in
   [dev.tfvars](../dev.tfvars) and merge. CI's dev deployment removes the
   `postgres` sidecar and the `postgres-password` secret reference, and the new
   revision reads the latest `database-url`.
3. On startup the backend runs `prisma migrate deploy` against the empty
   `sed_dev` database, then the seed creates the customers, admins, catalogue
   and sample orders. The seed only creates missing rows, so later starts never
   overwrite existing data.
4. Verify: register a user, place an order, edit a product, then merge another
   PR and confirm the data is still there.

Rollback: revert the `dev.tfvars` change and restore the previous
`database-url` version. The sidecar comes back empty; the shared server keeps
its data.

## 5. Prod cutover (copy data)

Production is applied by the manual **Backend CI/CD** workflow after `prod`
approval. The sidecar has no volume: **any** restart of the prod backend
revision (step 4, a deploy, a crash) recreates it empty. So the copy in
`sed_prod`, verified in step 3, is the only backup once step 4 starts.

1. Announce a write freeze (no prod runs or changes) for about 15 minutes.
2. Open the prod backend Container App > **Monitoring > Console**, select the
   **`postgres`** container and `/bin/sh` (or
   `az containerapp exec -g <prod-rg> -n <prod-backend-app> --container postgres --command sh`), then run:

   ```sh
   read -s PGPASSWORD; export PGPASSWORD   # sed_prod role password
   umask 077
   # The restore only runs if pg_dump exits successfully, so a partial dump is never loaded.
   pg_dump -h /var/run/postgresql -U prod -d app_prod --no-owner --no-privileges \
     > /tmp/prod-cutover.sql &&
   psql "host=psql-sed-shared.postgres.database.azure.com port=5432 dbname=sed_prod user=sed_prod sslmode=require" \
     -v ON_ERROR_STOP=1 --single-transaction -f /tmp/prod-cutover.sql
   rm -f /tmp/prod-cutover.sql   # contains customer PII; delete even if the restore failed
   ```

   The dump includes `_prisma_migrations`, so the next `migrate deploy` does
   nothing, and all objects end up owned by `sed_prod`. If either command
   fails, stop: nothing has changed for prod, and `sed_prod` is left empty
   (single transaction), so the step can be retried.
3. Compare `SELECT count(*)` for `"User"`, `"Product"`, `"Order"`,
   `"AdminUser"` and `"Inventory"` in both databases. **Do not continue unless
   they match**: from step 4 onwards there is no way back to the sidecar's data.
4. **Point of no return.** In the **prod** Key Vault, add a new `database-url`
   version pointing at `sed_prod` (same format as dev, with `sed_prod`).
   Restart the active backend revision and confirm an existing customer can log
   in and see their orders. The restart recreates the sidecar empty; it is
   still present but no longer used.
5. In a PR, set `use_shared_database = true` in [prod.tfvars](../prod.tfvars)
   and merge. Then run the manual prod workflow. The plan should only remove
   the `postgres` container and the `postgres-password` secret reference from
   the backend; review it carefully before approving.
6. After apply: check backend logs for TLS or authentication errors and the
   server's active-connections metric. End the freeze, then disable the old
   `postgres-password` secret in the prod Key Vault.

Rollback:

- **Before step 4:** nothing to undo; prod is still on its sidecar. Optionally
  empty `sed_prod` (drop and recreate its `public` schema as `sed_prod`) before
  retrying the copy.
- **From step 4 onwards: fix forward.** Pointing `database-url` back at the
  sidecar would give prod an empty database, because the restart already
  recreated it. Fix issues on `sed_prod`, which holds the verified copy; for
  data problems, use the server's point-in-time restore (see below).

Once both environments are cut over, the CI steps that push and promote
`postgres:17-alpine`, the sidecar branch in `main.tf`, and the one-replica
validations in `variables.tf` can be removed in a follow-up.

## Ongoing operations

- **Restore:** server > *Backup and restore* > **Restore** (point-in-time) to a
  new server. Then `pg_dump` the affected database from the new server into
  the live one, or point that environment's `database-url` at the new server.
  Practise this once after go-live.
- **App password rotation:** `ALTER ROLE sed_dev PASSWORD ...` (or `sed_prod`),
  add a new `database-url` version in that environment's Key Vault, then
  restart the backend revision.
- **Migrations now matter:** both databases persist, so review Prisma
  migrations for data loss before merging. Dev runs them on merge; prod runs
  them on the next prod deployment.
