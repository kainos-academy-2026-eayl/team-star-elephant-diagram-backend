# Technologist Academy Node Service Template

A starter repository for building Node.js HTTP services in the Technologist Academy.

It gives you an API-only Express service with TypeScript and a production build. `GET /health` reports service status and the current timestamp. There is no home page: `GET /` returns 404.

## Requirements

| Tool | Version | Notes |
| --- | --- | --- |
| [nvm](https://github.com/nvm-sh/nvm) | latest | Required. Manages your Node version per project. |
| Node.js | 22 | Pinned in [.nvmrc](.nvmrc). Install it with nvm, not with a system installer. |
| npm | 10+ | Ships with Node 22. |

Install nvm, then from the repository root run:

```sh
nvm install   # reads .nvmrc and installs Node 22
nvm use       # switches this shell to Node 22
```

Run `nvm use` every time you open a new terminal in this project, or configure your shell to do it automatically. Using a different Node version may cause confusing build failures.

Verify you are on the right version:

```sh
node -v   # should print v22.x.x
```

## Quick start

```sh
nvm use
npm ci             # install exact dependency versions from package-lock.json
cp .env.example .env
# Configure DATABASE_URL and all three signing secrets (see Authentication below).
npm run dev        # start the service with hot reload
```

Then in another terminal:

```sh
curl http://localhost:3001/health
# {"status":"UP","time":"2026-10-15T14:30:00.000Z"}
curl http://localhost:3001/
# 404 Not Found
```

The health check's `time` is the current UTC time in ISO 8601 format.

## Login, registration and shipping-address validation

`POST /login` and `POST /admin/login` accept only `email` and `password`.
`POST /register` accepts only `forename`, `surname`, `email` and `password`.
Unexpected fields return HTTP 400 before credential lookup or account creation.
Existing email/name normalisation and password length limits are unchanged.
The frontend already excludes form-only fields such as `confirmPassword` and
`returnTo` from these API requests.

`PUT /profile/shipping-address` requires customer authentication and accepts only
`addressLine1`, optional `addressLine2`, `city` and `postcode`. Values are trimmed;
required fields cannot be blank. Address lines are limited to 100 characters,
city to 50 and postcode to 20. Invalid requests return HTTP 400 before updating
the address.

For these endpoints, invalid known fields are reported in `details`, and
unexpected fields or invalid body shapes are reported in `formErrors`.
Shipping-address authentication is checked before schema validation.

## Payment request validation

`POST /login` and `POST /admin/login` accept only `email` and `password`.
`POST /register` accepts only `forename`, `surname`, `email` and `password`.
Unexpected fields return HTTP 400 before account lookup or creation, with their
names reported in `formErrors`; invalid known fields are reported in `details`.
Existing email/name normalisation and password length limits are unchanged.
Form-only values such as `confirmPassword` and `returnTo` must not be sent to
these backend endpoints; the frontend already filters them out.

`POST /payment/complete-payment` requires a customer access token and a JSON
body containing only `reservationId`, a numeric integer from 1 to 2,147,483,647.
Numeric strings, out-of-range values and additional fields are rejected with
HTTP 400 before the order service is called. Authentication is checked first.
Validation responses use `error: "Invalid payment request"` and a `details`
object containing message arrays for each invalid or unexpected field.

Product IDs for `GET /products/:id` and
`GET /products/:productId/available-quantity` must resolve to positive integers
no larger than 2,147,483,647. Invalid IDs return HTTP 400 before database access.

## Dashboard request validation

`GET /admin/dashboards/:key` accepts only dashboard keys defined by the role
mapping: `super-admin`, `admin`, `inventory`, `finance` and `customer-service`.
Unknown keys return HTTP 400 with `details.key`, including for SuperAdmin.
Authentication and role checks run first, preserving HTTP 401/403 responses.

## Basket request validation

Customer basket additions accept only `productId` and optional `quantity`
(default 1); quantity updates accept only `quantity`. Product IDs must be positive
32-bit integers and quantities must be whole numbers from 1 to 99. Numbers and
numeric strings remain supported; booleans, arrays and null are rejected.
Admin basket item mutations share these rules, but additions require `quantity`.
Admin basket creation accepts only `email`; basket searches accept only `search`,
`q` and `page`. Unexpected fields return HTTP 400 with `formErrors`; invalid
known fields are reported in `details`, before basket service operations.

## Admin request validation

Admin user searches accept only `search` and `page`; order searches accept only
`search`, `q`, `status` and `page`. Order-status updates accept only `status`.
Product creation accepts only `imageURL`, `name`, `description`, `category` and
`price`. Unexpected fields return HTTP 400 with `formErrors`; invalid known
fields are reported in `details`, before the corresponding resource operations.
Existing normalisation, numeric prices and order-status transitions are unchanged.

Dashboard keys are limited to `super-admin`, `admin`, `inventory`, `finance` and
`customer-service`, including for SuperAdmin. An unknown key returns HTTP 400
after authentication and role checks. Resource ID validation retains the existing
HTTP 404 behaviour. These schemas supplement, not replace, admin permissions.

## Docker

### CI vulnerability scanning

[CI](.github/workflows/ci.yml) runs Trivy filesystem and runtime-image scans on
pull requests and pushes to `main` (and `master` for this repository). It scans
the project root and `team-star-elephant-backend:<github.sha>`, reporting fixable
HIGH or CRITICAL vulnerabilities (`--severity HIGH,CRITICAL --ignore-unfixed
--exit-code 0`) without failing the pipeline for findings. Both scans run after
a successful container build in a separate `trivy` job with `needs: build`.
The build job exports its exact image as the `container-image` artifact (retained
for one day); Trivy downloads and loads it rather than rebuilding the image.
Scanner and report-upload errors still fail the Trivy job. The Terraform plan
job continues to depend on `build`, not `trivy`.

SARIF reports upload to **Security > Code scanning** under separate `trivy-fs`
and `trivy-image` categories. The workflow run summary shows the scanned image,
finding counts and expandable findings, styled like the Terraform plan summary.
Each scan preview shows up to 50 findings, with full details in the SARIF files.
Missing reports are explicitly marked unavailable, not reported as clean.
Download both SARIF files from the workflow run's
**Artifacts > trivy-reports** for seven days. Only the Trivy job
receives `security-events: write`; other job permissions remain unchanged.
Direct action references in CI are pinned to commit SHAs. The Trivy action is
v0.36.0 with scanner v0.77.0 explicitly selected. This is an approved deviation
from the ticket's v0.28.0: that action references the unavailable
`aquasecurity/setup-trivy@v0.2.1`, and its default scanner release assets are
also unavailable.
GitHub controls token permissions for fork and Dependabot pull requests; SARIF
uploads remain subject to GitHub's code-scanning permissions.

This is a CI check, not a deployment gate: the separate
[publishing workflow](.github/workflows/backend.yml) is unchanged and does not
wait for these scans. Requiring CI before merging and gating publishing are
separate follow-up work.

To collect acceptance evidence, open a disposable, unmerged pull request with a
known vulnerable locked npm dependency or runtime-image package. Verify both
scan steps execute and exit 0 despite findings, the SARIF artifact is available,
and findings appear in Code scanning. Record the Actions run URL in the ticket,
then close the test PR without merging. This live verification is still pending.
Advisory scanning intentionally differs from the original ticket's requirement
to fail the job on vulnerabilities; that acceptance criterion is not met.

Docker Compose tags the backend image as `team-star-elephant-backend:${GIT_SHA:-local}`.
CI supplies `GIT_SHA` from GitHub Actions' commit SHA; local builds default to
`local`. To tag a local build with the current commit, run
`GIT_SHA=$(git rev-parse HEAD) docker compose build backend`.
This names the image locally; it does not push it to Docker Hub.

The [backend GitHub Actions workflow](.github/workflows/backend.yml) publishes
images to ACR on pushes to `main` as
`<ACR_LOGIN_SERVER>/backend:<environment>-<full-commit-SHA>`.
The publishing job explicitly selects `ENVIRONMENT: dev`, giving tags
such as `dev-<full-commit-SHA>`, and passes that newly pushed `dev-<full-commit-SHA>`
tag directly to the dev Terraform deployment job.

For the frontend image (and for PR `terraform plan` previews in [ci.yml](.github/workflows/ci.yml)),
workflows automatically resolve the latest image tag from the dev ACR (`ACR_NAME`).
The optional GitHub Actions repository variables `BACKEND_IMAGE_TAG` (used in PR
plans only) and `FRONTEND_IMAGE_TAG` can still be set to pin or override a specific
tag if needed; leave them unset/empty for automatic resolution. If set, provide
tags only, not full image URLs. Each backend deployment applies both resolved
tags, and changing the backend image can replace its replica and erase the
PostgreSQL sidecar's ephemeral data (until that environment sets
`use_shared_database = true`; see
[shared-database](my-infrastructure/shared-database/README.md)).

For local Terraform commands, provide the same values through
`TF_VAR_backend_image_tag` and `TF_VAR_frontend_image_tag` (or Terraform's
other variable input mechanisms). Both values are required.

The Terraform deployment job uses the `terraform-dev` concurrency group
to prevent overlapping dev deployments within this repository. The lock is
held through the post-deployment ZAP scan, so another deployment in this
concurrency group cannot change dev during the scan. An active deployment
is not cancelled when another run arrives. GitHub Actions keeps
at most one pending job in the group; newer pending jobs replace older ones,
so this is not a FIFO deployment queue. Azure remote state locking remains
enabled to protect against Terraform runs outside this workflow.

### Dev security scan

Set the GitHub Actions repository variable `DEV_APP_URL` to the HTTPS origin
of the **dev frontend**, for example `https://your-dev-frontend.example.com`.
Confirm it is not the production URL; update it if the dev app is recreated.
After a successful dev deployment on a push to `main`, the workflow runs an
OWASP ZAP baseline scan and publishes the `zap-baseline-dev-report` artifact
on the Actions run. High and medium findings appear in the job summary; the
artifact contains the full report, including lower-risk findings. Review the
report and record its run link in the threat table. Findings do not fail the
job; check the scan logs and report for errors.
If the scan step fails, the deployment job fails and the production plan does
not run for that push, even if Terraform already applied successfully.

The backend has internal-only ingress, so this scan covers only pages and
routes reachable through the public frontend. It is unauthenticated and is
not a substitute for testing authenticated endpoints or active XSS attacks.
Manual workflow dispatch currently runs the production workflow, not this
post-dev-deployment scan.

### Local production state selection

`prod.tfvars` selects resource settings, not the Terraform state file.
Before planning production locally, explicitly select the existing production
backend and the default workspace:

```sh
cd my-infrastructure
terraform init -reconfigure -input=false -backend-config="key=backend-prod.tfstate"
terraform workspace select default
terraform state list
terraform plan -var-file=prod.tfvars
```

Authenticate to the production Azure subscription and set
`ARM_SUBSCRIPTION_ID`, `TF_VAR_backend_image_tag`, and
`TF_VAR_frontend_image_tag` before running these commands. Use the intended
production image tags. `state list` should show the existing production
resources before planning. Do not apply a plan that unexpectedly creates or
replaces them.

Use `-reconfigure`, not `-migrate-state`: this selects the existing state
without copying another backend's state into production. To return to dev,
reinitialize with `key=backend-dev.tfstate` and plan with `dev.tfvars`.

Both Container Apps explicitly select the `Consumption` workload profile.
Defining that profile on the environment does not set the apps'
`workload_profile_name`; omitting it can produce an explicit-name-to-null diff.

### Manual production deployment

The same workflow supports a manual production plan and approval-gated apply.
Configure this in the backend repository before running it:

1. Use the existing GitHub environment named `prod`. The plan job has no
   environment so the plan is available before approval. In `prod`, configure
   **Required reviewers**, enable **Prevent self-review**, and disable
   administrator bypass where available. Referencing an environment in YAML
   does not itself require approval. If your repository's GitHub plan does not
   support required reviewers, do not use this workflow for production until
   an equivalent protection is available.
2. Reuse the repository secrets `CLIENT_ID`, `TENANT_ID`, and `SUBSCRIPTION_ID`
   targeting the production subscription. The plan job cannot access secrets
   stored only in an environment. Configure Azure OIDC federated credentials
   for the branch subject
   `repo:<owner>/<repository>:ref:refs/heads/main`.
   The apply job uses the same secret names after `prod` approval; any secrets
   with those names in `prod` override the repository values and must target
   the same tenant and subscription. Configure its OIDC subject as
   `repo:<owner>/<repository>:environment:prod`.
   The identity needs state access (including state locking), permissions to
   read production resources, and permissions to apply the planned changes.
   Restrict the `prod` environment to `main`. Repository secrets are not
   protected by environment approvals, so protect `main` and restrict who can
   change workflows. No `prod-plan` GitHub environment is needed.
3. Ensure both selected application images and `postgres:17-alpine` exist in
   either the production ACR or the dev ACR (`ACR_NAME`). During planning, the
   workflow verifies each tag is available; any `dev-*` tag is automatically
   mapped to `prod-*` for production. After `prod` approval, the apply job
   promotes any missing images from dev ACR to prod ACR via `az acr import`
   before running `terraform apply` (and skips images already in prod ACR, so
   rollbacks work without dev ACR).
4. Open **Actions > Backend CI/CD > Run workflow**, select `main`, and
   optionally enter `backend_image_tag` and `frontend_image_tag` as tags only
   (e.g. `dev-<sha>` or an existing `prod-<sha>` tag for rollbacks). Leaving
   either input blank defaults to the latest tag in the dev ACR.
5. After tests and the build pass, review **Terraform Prod Plan** in the run
   summary. It uses `prod.tfvars` and the separate `backend-prod.tfstate` key.
   The summary preview is limited to 60,000 bytes; the `prod-plan` artifact
   includes the full `plan.txt` and the saved binary plan.
6. Use **Review deployments** to approve `prod` only after checking that plan.
   The apply job downloads that exact saved plan and uses the same Terraform
   version and committed provider lockfile; it does not generate a new plan.

Production runs are serialized across planning, approval, and apply using the
`terraform-prod` workflow concurrency group. Existing automatic dev deployments
remain unchanged. Other tools can still update production state while approval
is pending; if the saved plan becomes stale, start a new run and review the new
plan rather than bypassing Terraform's checks.

Plan artifacts can contain sensitive values and are retained for one day.
Approve within that window or start a fresh run. The job summary also exposes
non-redacted plan output to repository readers; do not put secrets in ordinary
Terraform values or outputs. Applying production changes can replace the
PostgreSQL sidecar and erase its ephemeral data; arrange a backup before
approval. This stops applying once prod has completed the
[shared database cutover](my-infrastructure/shared-database/README.md#5-prod-cutover-copy-data).

From this backend directory, build the [Dockerfile](Dockerfile):

```sh
docker build \
  --secret id=company_ca,src="$HOME/certificates/KAINOS-ZSCALER G2_2027.pem" \
  -f Dockerfile -t elephant-backend .
```

On the company network, pass the approved company CA certificate (no private
key) as the `company_ca` BuildKit secret. The Dockerfile installs it into the
build and runtime trust stores without copying it into the repository.
Compose passes this secret to both backend and migration builds from
`~/certificates/KAINOS-ZSCALER G2_2027.pem`; set `CERTIFICATES_DIR` in `.env`
if the directory differs. Rebuild with `docker compose up -d --build`.
When first adding or replacing the certificate, run
`docker compose build --no-cache backend migrate` before starting the stack:
BuildKit secret changes do not invalidate cached certificate-install layers.
The secret is optional in the Dockerfile, so GitHub-hosted Azure publishing
can continue using `docker build` without a local certificate or this flag.

The multi-stage build uses Node.js 22 on Debian Bookworm for both compilation
and the slim runtime. Only compiled code, package metadata and production
dependencies, including the generated Prisma Client, enter the runtime image.
Development and optional dependencies are pruned after generation so Prisma
Client's optional Prisma CLI and TypeScript peers do not enter the runtime.
The runtime image does not include npm or npx; use the build or migrations
stage for npm commands. The application runs as the non-root `node` user.

Supply configuration at runtime; `.env` files are excluded from the build:

```sh
docker run --rm -p 3001:3001 --env-file .env elephant-backend
```

The image sets `NODE_ENV=production` and `PORT=3001`. Values in `.env` override
them, so remove or change `NODE_ENV=development` there, or add
`-e NODE_ENV=production` after `--env-file`. Without `--env-file`, startup fails
with `JWT_SECRET, ADMIN_ACCESS_TOKEN_SECRET and ADMIN_REFRESH_TOKEN_SECRET must
be set`.

Docker env files require literal `KEY=value` entries: do not surround values
with quotes or use `${VARIABLE}` interpolation. Provide `DATABASE_URL`,
`JWT_SECRET`, `ADMIN_ACCESS_TOKEN_SECRET` and `ADMIN_REFRESH_TOKEN_SECRET`.
For PostgreSQL exposed on the Mac host, use `host.docker.internal` and the
published database port in `DATABASE_URL`, not `localhost`. For PostgreSQL on
a shared Docker network, use its service name and attach the backend to that
network with `--network`.

The runtime excludes the Prisma CLI. Build the separate migration target and
run it against the intended database before starting the application:

```sh
docker build \
  --secret id=company_ca,src="$HOME/certificates/KAINOS-ZSCALER G2_2027.pem" \
  --target migrations -f Dockerfile -t elephant-backend-migrations .
docker run --rm --env-file .env elephant-backend-migrations
```

Migration execution changes the configured database; confirm `DATABASE_URL`
first. Add `--network` to the migration command too if using a Docker network.
Migrations and seeding are not performed during image builds or application
startup.

Fresh-database validation currently fails at migration
`20261104150000_add_reservation_tables` with `relation "Reservation" already
exists`. Resolve the migration-history issue with the team before deploying
to a fresh database; the Docker image does not repair or bypass migrations.

Check HTTP connectivity with `curl http://localhost:3001/health`. This endpoint
does not check database connectivity.

## Observability workbook audit

Terraform does not manage workbook editor role assignments or the
subscription-level diagnostic setting: the deployment identity cannot manage
those permissions. Workbook access therefore depends on existing Azure RBAC
assignments, including inherited Contributor and Owner roles. Workbook
write/delete audit data appears in the workbook only if an existing
subscription diagnostic setting sends Administrative activity logs to the
Log Analytics workspace. The storage archive receives those logs only if an
existing setting sends them there; this is not configured by Terraform.

The audit storage account, private container, locked 365-day immutability
policy, and storage-access diagnostics remain managed to preserve resources
created by the partially failed deployment. The lock is irreversible and can
prevent deleting the container or storage account. These resources may incur
costs even when no subscription activity logs are being archived.

Existing managed role assignments, the subscription diagnostic setting, and
the separate frontend identity, if present in Terraform state, are detached
without deleting the Azure resources. They must be reviewed separately by an
Azure administrator; this change does not revoke existing access.

## Azure deployment: Stage 1 - Key Vault

[Terraform](my-infrastructure/main.tf) creates an empty Standard Key Vault in
the existing resource group. It uses the authenticated Azure tenant, Azure
RBAC, and the existing environment and random suffix for naming. The frontend
and backend share the existing managed identity, whose Key Vault and ACR access
depends on existing Azure role assignments. Terraform does not configure these
grants. Soft-deleted vaults and secrets are retained for seven days. Purge
protection cannot be disabled once enabled and prevents early permanent deletion.

The vault currently allows public network access because the Container Apps
environment is not VNet-integrated and has no private endpoint path to the
vault. RBAC still controls secret reads, but this is not network isolation;
restricting the vault to private access requires the Container Apps networking
and private DNS remediation described below.

From the backend repository, deploy using the existing remote state:

```sh
az login
# Confirm this is the intended subscription before continuing.
az account show --query '{name:name,id:id}' --output table
export ARM_SUBSCRIPTION_ID="$(az account show --query id --output tsv)"
cd my-infrastructure
terraform init
terraform workspace select default
terraform fmt -check
terraform validate
terraform plan -out=key-vault.tfplan
# Proceed only if the plan adds the vault without unexpected changes.
terraform apply key-vault.tfplan
terraform output key_vault_name
rm key-vault.tfplan
```

Do not commit plan files or state files. The deployment account needs
permission to create the vault and access the existing Terraform state.
Alternatively, the existing backend GitHub Actions Terraform deployment job
can create the vault after these changes are merged.

This stage deliberately does not create secret values. Do not put cloud secret
values into Terraform, GitHub Actions, committed files, or local deployment
env files.

Before adding secrets, provision a private endpoint, private DNS, and an
administration path into its VNet, such as an approved VPN or an accessible
VM. Opening Azure Portal from a computer without that network path does not
bypass the vault firewall. Standard GitHub-hosted runners also lack that
private network path by default; this stage's vault creation uses Azure's
management API and does not require reading or writing secrets.

Once private access works, an authorized administrator must grant your
Azure user the **Key Vault Secrets Officer** role scoped to this vault.
Creating the vault or having Contributor access does not automatically
grant permission to write secrets. In Azure Portal, open the vault, select
**Secrets > Generate/Import**, choose **Manual**, and add each secret.
Backend secrets include `database-url`, `jwt-secret`,
`admin-access-token-secret`, and `admin-refresh-token-secret`.
Key Vault secret names use hyphens, not underscores; the later Container
Apps stage will map them to the application's existing environment variable
names. Use a database URL reachable from Azure, not a localhost URL.
Add any other secrets required by the applications separately.
Non-secret settings and feature flags remain ordinary Container Apps
environment variables.

Do not broaden network access as a workaround for blocked secret creation;
complete the private access setup.

## Database credentials and PII access

The backend and PostgreSQL currently run as containers in the same internal
Container App. The frontend can reach the backend through environment-internal
ingress, while PostgreSQL has no separate ingress. Both apps use the same
user-assigned managed identity for ACR, and the backend uses it for Key Vault
references. Access depends on existing Azure role assignments; Terraform does
not enforce secret-scoped access or isolate the frontend identity.

This does **not** yet remove database credentials or fully restrict database
permissions. The bundled PostgreSQL image does not support Azure Managed
Identity authentication, so the database URL and PostgreSQL password remain
Key Vault secrets. In addition, `POSTGRES_USER` is the environment name
(`dev`/`prod`), which is the PostgreSQL bootstrap superuser and is also used
by the backend connection URL. This gives the application more database
privilege than it needs to serve requests and protect PII. Container Apps
currently has no VNet/private endpoint setup for private Key Vault traffic,
and the sidecar database is ephemeral rather than a managed, persistent
database service.

The first part of the remediation below is in progress: a shared Azure
Database for PostgreSQL Flexible Server with separate `sed_dev` and `sed_prod`
databases and roles, defined in
[my-infrastructure/shared-database](my-infrastructure/shared-database/README.md).
Each environment keeps its sidecar until `use_shared_database = true` is set
in its tfvars file, which must follow that README's cutover order (prod data
is copied first). This shared server uses public access with the
"Allow Azure services" rule and password roles, not private networking or
Microsoft Entra authentication.

Remediation plan:

1. Replace the PostgreSQL sidecar with Azure Database for PostgreSQL Flexible
   Server in private networking, enable Microsoft Entra authentication, and
   connect the backend with its managed identity. Migrate and verify the data
   before cutover; then rotate and remove `database-url` and
   `postgres-password` from Key Vault.
2. Use separate database principals for migrations and application traffic.
   Keep DDL privileges with the deployment/migration identity; grant the
   runtime identity only the required schema access and table/sequence
   operations. Validate each API flow and migration against those grants.
3. Integrate Container Apps with the VNet, add private endpoints and private
   DNS for Key Vault and PostgreSQL, then disable public network access once
   both environments and deployment paths are verified.
4. Have an Azure administrator separate the frontend and backend identities
   and scope the backend's Key Vault permissions to the required secrets.

## Frontend integration

FinanceManager is read-only and dashboard-only (`finance:view`). `GET /admin`
returns revenue, total orders and pending orders without sections, quick actions
or operational rows. Revenue is the all-time value of non-cancelled orders,
not confirmed payments. Other admin resource permissions are denied for this role.

For roles with `inventory:view`, `GET /admin` also returns `lowStock` with
`total` and up to five `items`, ordered by quantity then inventory ID. Items
include inventory ID, product, supplier, quantity and reorder level. A stock
line is low when `quantity <= reorderLevel`, including zero stock. This data
is loaded only for authorized roles; other roles receive `lowStock: null`.

Run this API on port `3001` and the sibling frontend on port `3000`.
Start PostgreSQL with `docker compose up -d`, apply the checked-in migrations
with `npm run db:deploy`, then start the backend with `npm run dev`.
The frontend's `.env` needs `API_BASE_URL=http://localhost:3001`.

Successful payment through `POST /orders/from-reservation` creates the processing
order, updates inventory, and clears the customer's basket in one transaction.
Failed or expired checkout leaves the basket contents intact.

After pulling Prisma schema changes, run `npm run db:deploy`, then restart the
backend. `npm run dev` and `npm run build` regenerate Prisma Client first.
Both the database and generated
client must include the reservation-allocation and order-item unit-price
migrations; a stale client or schema can make payment fail to create an order.

The frontend server forwards registration and login as JSON to `POST /register`
and `POST /login`, and loads products from `GET /products`.
The catalogue reads the Prisma `Product` table; an empty table returns `[]`.
Prices are stored as decimal pounds and returned as JSON numbers, displayed as GBP.
Login creates a 15-minute access JWT and a seven-day rotating refresh session.
See [Authentication](#authentication) for secrets, the new database
migration, HTTPS requirements, `/auth/refresh` and logout behavior.
The catalogue remains public. Basket operations are not implemented by this API.

### Seed the product catalogue

After configuring `DATABASE_URL` and applying migrations, run:

```sh
npm run db:seed
```

The seed inserts 51 fictional hardware products across Laptops, Monitors,
Keyboards, Mice and Headsets, plus 48 team merchandise products across T-Shirts,
Hats, Scarves, Keyrings, Socks, Sliders, Drinkware, Accessories, Bags, Home, Toys,
Pets and Jumpers. [prisma/products.ts](prisma/products.ts)
exports the typed product array.
Prices are representative GBP amounts, not live retail offers. Unsplash category
stock photos are shared within each category and illustrate the hardware type;
they are not photographs of the exact products. Merchandise images use
same-site paths such as `/images/TeamB-tshirt-front.png`, served by the frontend
from `src/pages/images`; each product lists all of its views (front, back,
detail) as gallery images, with the first used as the main image.

Products are matched by name: missing products are created and existing
products are left unchanged, including their gallery images, so admin edits
survive restarts. Gallery images are only added to products that have none.
Existing seeded customers are likewise never overwritten; only placeholder
password hashes are initialised when `CUSTOMER_SEED_PASSWORD` is set.
To pick up changed seed values for an existing product, update it in the admin
pages or the database. Products not in the seed are left unchanged.

The seed also creates the fictional supplier "Elephant Wholesale Ltd"
([prisma/suppliers.ts](prisma/suppliers.ts)) and links every seeded product to
it. Any seeded product without an inventory row gets starting stock (quantity
50, maximum 100, reorder level 10); existing stock levels are never changed, so
re-running the seed is safe.

### Seed sample orders

`npm run db:seed` also adds 25 sample orders and 40 linked order items from
[prisma/orders.ts](prisma/orders.ts), after seeding customers and products.
Amelia Carter, Oliver Hughes, Isla Thompson, George Patel and Freya Williams
each have one order in every status: Pending, Processing, Shipped, Delivered
and Cancelled. Other customers are left without sample orders for testing
empty order histories.

The samples are dated 1-25 October 2026 and contain one to three product lines,
including quantities greater than one. Order costs are calculated in decimal
GBP from the actual product prices and quantities. Only the Star Elephant Logo
T-Shirt, Two-Tone Mug and Steel Water Bottle are used; their images are stored
in the frontend's `src/pages/images` directory. User and product IDs are
looked up rather than hard-coded. Order IDs are generated by the database.
This provides enough orders to exercise pagination, customer/email searches,
order details and status transitions.

The order seed runs in a transaction. Rerunning it skips samples with the same
customer and placement timestamp, preserving their items and any status edits
made during testing. It does not delete orders, change inventory or create
payments. Use this seed only against a development/test database.

Use `npm ci` rather than `npm install`. It installs the exact versions recorded in `package-lock.json`, so everyone on the team runs identical dependencies. Use `npm install` only when you are deliberately adding or upgrading a package.

## Admin inventory (KAN-71)

All `/api/admin/inventory` endpoints require an admin Bearer access JWT and the
existing KAN-97 `requirePermission('inventory', action)` checks against the
**current stored** role. There is no separate inventory role allowlist.
SuperAdmin and InventoryManager have CRUD access; WarehouseStaff may view and
update; other grants follow the existing permission matrix without duplication.
The dashboard returns `inventoryPermissions` from that same permission utility
and `inventorySummary` with separate total, low-stock and out-of-stock product counts.
It also returns `basketPermissions` (`view/create/update/delete`); SuperAdmin
and Admin can manage customer baskets, CustomerService can only view them.

| Method | Path | Payload/query |
| --- | --- | --- |
| GET | `/api/admin/inventory` | `page=1`, `limit=20` (max 100), `search` (name/SKU), `status`, `sort`, `direction=asc\|desc` |
| GET | `/api/admin/inventory/suppliers` | Existing supplier IDs/names; requires inventory:create |
| POST | `/api/admin/inventory` | Product fields, SKU, `stockQuantity`, `lowStockThreshold`, `supplierId`; requires inventory:create |
| PUT | `/api/admin/inventory/:id` | Editable product fields, absolute `stockQuantity`, `lowStockThreshold`, `reason`; requires inventory:update |
| DELETE | `/api/admin/inventory/:id` | Requires inventory:delete; referenced products return 409 |
| GET | `/api/admin/inventory/:id` | Product and latest 20 adjustments |
| PATCH | `/api/admin/inventory/:id/stock` | `{ "adjustment": -4, "reason": "Damaged", "notes": "Packaging destroyed" }` |
| PATCH | `/api/admin/inventory/:id/threshold` | `{ "lowStockThreshold": 10 }` |
| GET | `/api/admin/inventory/:id/history` | `page=1`, `limit=20` (max 100), newest first |

Lists return `{ items, totalItems, totalPages, currentPage }`. Product DTOs retain
the existing integer `productId` and `modifiedAt` fields (not `id`/`updatedAt`).
Product fields include name, description, price (decimal pounds), category and
`imageURL` (HTTP(S) URL or an existing `/images/` path). Sort fields are
`productId`, `name`, `sku`, `price`, `stockQuantity`, `lowStockThreshold`, and
`stockStatus`; results have a stable product-ID tie-breaker.
History includes integer `adjustedById` referencing **AdminUser**, not customer
User, and an `adjustedBy` object containing the staff ID/forename/surname, along
with product, delta, before/after stock, reason, notes and timestamp.
New inventory products require a unique SKU and a real supplier; SKU is immutable
on update. The existing generic product API retains its generated SKU default.
Stock and thresholds are nonnegative PostgreSQL integers; adjustments are signed
integers and reasons are trimmed, 3–255 characters. Unknown body fields are rejected.

The migration backfills product stock from the sum of supplier inventory and
thresholds from the maximum existing reorder level. Database triggers keep
product totals/status synchronized on inventory insert/update/delete (including
checkout, reservation releases and seeds). Zero stock is OUT_OF_STOCK; positive
stock at or below threshold is LOW_STOCK; otherwise IN_STOCK. Thresholds now
belong to products. The existing KAN-104 "Low in stock" dashboard panel still uses
supplier-line reorder levels and supplier names; the new Inventory Management
card uses product statuses and product thresholds. These are distinct metrics.

Staff adjustments run in a serializable Prisma transaction, locking the product
and supplier inventory, and always creating an audit record before commit.
Removal draws from supplier rows in ID order without consuming reserved stock.
Addition uses the first inventory row, or creates one from an assigned product
supplier; assign a supplier before adding stock to an unstocked product.
Checkout/sale changes retain their existing reservation/order records rather than
being represented as staff adjustments. Serialization/deadlock conflicts are
retried up to three times. Reads use consistent repeatable-read snapshots.

Responses: 400 invalid input/negative stock/reserved stock/missing supplier,
401 absent/invalid JWT or deleted staff account, 403 disallowed current role
(including a valid customer JWT), 404 missing product, 409 exhausted concurrent
write retries, duplicate SKUs or protected deletions, and 500 unexpected persistence errors. Failures are logged without
returning internal database details. No staff stock update can commit without its
audit record. Product creation, initial supplier stock and its audit are atomic;
edits atomically update metadata, stock, threshold and the primary gallery image.
Deletion atomically removes the product's supplier stock, supplier links and
adjustment history. Products referenced by orders, baskets, reservations or
reserved stock cannot be deleted; a failed deletion rolls back all changes.
Staff referenced by adjustment history remain protected by audit foreign keys.

Apply with `npm run db:deploy` and regenerate using `npm run db:generate`.
Existing migration history has duplicate reservation-table creation in
`20261104110202_add_reservation_tables` and `20261104150000_add_reservation_tables`.
That pre-existing issue must be resolved separately before replaying all migrations
on an empty database. The inventory migration was verified against a baseline of
the preceding schema, including populated supplier inventory, in an isolated
local database; shared development data was not modified.
Database integration tests require a **dedicated local** migrated database:

```sh
INVENTORY_TEST_DATABASE_URL=postgresql://dev:dev@localhost:5432/inventory_test_kan71 npm test
```

The integration test only deletes its own fixtures. Never use a shared database.

### Existing development database integration

Do not reset or reseed a populated database to enable inventory. Apply the
prerequisite reservation, reserved-stock, shipping-fee, allocation and order-item
price migrations before `20261105140000_admin_inventory`. The inventory migration
backfills totals and thresholds from existing supplier stock; it does not replace
customers or products.

For the known duplicate reservation migration only: after verifying that
`20261104110202_add_reservation_tables` has already created the same tables and
foreign keys, mark `20261104150000_add_reservation_tables` applied with
`npx prisma migrate resolve --applied 20261104150000_add_reservation_tables`
instead of executing its duplicate CREATE statements. Do not mark unrelated
pending migrations applied. Older development databases can also contain
historical migration names absent from this repository; preserve that history.
Database contents, backups and local test-account credentials must not be committed.

KAN-104's existing low-stock DTO/query is retained in
`src/repositories/adminRepository.ts`, `src/services/AdminUserService.ts` and
`src/models/AdminUser.ts`; keep both its supplier-line fields and KAN-71's new
product counts/permission fields when integrating that backend branch.

## Authentication

Customer and admin authentication use standard HS256 JWTs through `jose`:
15-minute access tokens and rotating refresh sessions with an **absolute
seven-day lifetime from login**. Refreshing does not extend that lifetime.

### Setup

1. Generate three independent random secrets with `openssl rand -hex 32`, one
   for each variable in your untracked `.env`:
   - `JWT_SECRET`: customer access tokens.
   - `ADMIN_ACCESS_TOKEN_SECRET`: admin access tokens.
   - `ADMIN_REFRESH_TOKEN_SECRET`: refresh tokens.
   Secrets must contain at least 32 bytes; access and refresh secrets must
   differ. Keep them stable across restarts and instances. Missing secrets
   fail startup in every environment. Set `NODE_ENV=production` in production.
2. Run `npm run db:generate`. For a new database, apply the checked-in migrations
   with `npm run db:deploy`. For an existing database whose schema matches the
   pre-auth baseline, first back it up and record that baseline without running
   its SQL:

   ```sh
   npx prisma migrate resolve --applied 20261029130000_baseline
   npm run db:deploy
   ```

   `migrate resolve` only records the baseline as applied; it does not modify
   existing data. Verify the baseline schema matches before marking it applied,
   and do not reset a database to resolve drift.
   The `20261029135000_align_auth_schema` migration renames legacy `User.id`
   to `userId` and `AdminUser.adminID` to `adminId`, adds the four user address
   fields, and fills missing addresses with empty strings. It preserves
   existing accounts, IDs, password hashes, addresses and reset-token columns.
   The baseline creates the initial commerce schema; the following migration
   creates `RefreshSession`.
3. Serve the frontend over **HTTPS**, including local browser testing.
   In the sibling frontend, run `npm run dev:cert` and configure:

   ```ini
   TLS_CERT_FILE=.certs/localhost.pem
   TLS_KEY_FILE=.certs/localhost-key.pem
   ```

   Restart the frontend and open **https://localhost:3000/login**.
   The generated certificate is self-signed; accept its warning only for your
   localhost development server, or use a trusted local development certificate.
   Set `FRONTEND_BASE_URL=https://localhost:3000` in the backend `.env`.
   A TLS proxy is also supported; preserve the public Host header. See the
   frontend README for details. Keep backend HTTP traffic on a trusted private
   connection rather than exposing it across an untrusted network.
   If the backend receives requests through a proxy, set `TRUSTED_PROXY_IPS`
   to a comma-separated list of that proxy's IP addresses or narrow CIDR ranges.
   Configure the proxy to set or append the actual client address in
   `X-Forwarded-For`, not pass client-supplied forwarding values through
   unchanged. Express will only use forwarding headers from configured proxy
   addresses. Leave this unset when the backend is accessed directly, and
   never trust all proxy addresses.
4. All backend routes except `/health` have a per-IP rate limit of 100 requests
   per 15 minutes by default. Configure `REQUEST_RATE_LIMIT_MAX` and
   `REQUEST_RATE_LIMIT_WINDOW_MS` as positive integers; excess requests return
   HTTP 429. Login, registration, admin and password-reset endpoints retain
   their stricter limits. The global limiter uses an in-memory store, so its
   counters are per process; the current Container Apps backend is constrained
   to one replica. Use a shared rate-limit store before scaling it beyond one.
   For local test runs only, `RATE_LIMIT_MAX=1000` replaces per-IP limits and is
   ignored when `NODE_ENV=production`.
   The backend's private ingress is called server-to-server by the frontend,
   so backend requests share the frontend's source IP unless a trusted proxy
   explicitly forwards the original client address. This is an aggregate
   backend safety limit, not a per-browser quota; don't trust client-supplied
   forwarding headers.

### DDoS protection

The current Terraform deployment exposes the frontend through Azure Container
Apps managed ingress and keeps backend ingress internal. It does not create a
customer-managed virtual network or public IP. Azure DDoS Network Protection
is configured for virtual networks and their public IPs, so it cannot be
attached to this managed ingress. Azure's automatic infrastructure-level DDoS
protection covers Azure public IPs; the application rate limiter above is an
additional application-layer control, not a replacement for a DDoS plan.

If stronger application-layer protection is required, put the public endpoint
behind a WAF such as Azure Front Door WAF with a rate-limit rule. If a
customer-managed public IP is introduced, place it in a virtual network with
Azure DDoS Network Protection.
See Microsoft's [Container Apps networking
documentation](https://learn.microsoft.com/en-us/azure/container-apps/networking)
and [DDoS protection overview](https://learn.microsoft.com/en-us/azure/networking/design-guide/ddos).

### API

| Backend endpoint | Behavior |
| --- | --- |
| `POST /login` | Customer JSON credentials; returns `accessToken`, `expiresIn: 900`, and legacy `token` alias. |
| `POST /admin/login` | Admin JSON credentials (`email`, `password`); returns `accessToken`, `expiresIn: 900`, and public admin details. Unknown email or incorrect password returns 401 with `Invalid email or password`. |
| `POST /auth/refresh` | Exchanges the refresh cookie for a new access token and rotates the cookie. |
| `POST /auth/logout` | Revokes the refresh session and expires the refresh cookie. |
| `POST /forgot-password` | Accepts JSON `email`; requests a local reset link without revealing account existence. |
| `POST /reset-password` | Accepts JSON `token`, `password`; changes the customer password and revokes their refresh sessions. |
| `GET /profile` | Requires a customer access token in `Authorization: Bearer <token>`. |
| `GET /admin/me` | Requires an admin access token in the header. |
| `GET /admin` | Returns authenticated staff identity; dashboard metrics are not implemented. |
| `GET /admin/users?search=&page=` | Admin only. Lists customers (20 per page, newest first); `search` matches name or email, case-insensitive. |
| `GET /admin/users/:id` | Admin only. Customer summary, 5 most recent orders, and the customer's current basket summary. |
| `POST /admin/users/:id/suspend` | Admin only. Sets the customer to `suspended`; suspended customers get the normal invalid-credentials response at `POST /login`. |
| `POST /admin/users/:id/reactivate` | Admin only. Sets the customer back to `active`. |
| `POST /admin/users/:id/delete` | Requires `users:delete` (Admin or SuperAdmin). Permanently removes the customer, order items, orders, payment details, basket/items and customer refresh sessions in one transaction. Returns `{ deleted: true }`, or 404 if absent. Irreversible; no schema migration needed. |
| `GET /admin/baskets?search=&page=` | Admin only. Lists customer baskets (20 per page), most recent activity first; `search` (or `q`) matches basket ID, customer name or email, case-insensitive. |
| `GET /admin/baskets/:id` | Admin only. Basket details with customer (including `id`), priced items and total; each item includes live `availableStock`, `maxQuantity` and `exceedsStock`. `products` lists in-stock products not yet in the basket. 404 for unknown IDs. |
| `POST /admin/baskets` | Requires `baskets:create`. Body `{ email }`. Creates an empty basket for that customer: 201 `{ basketId }`; 404 unknown customer; 409 `{ code: 'exists', basketId }` if they already have one. |
| `POST /admin/baskets/:id/items` | Requires `baskets:update`. Body `{ productId, quantity }`. Adds to the line, capped at available stock (inventory minus reservations) and 99; 409 `{ code: 'stock' }` when exceeded. Returns updated basket details. |
| `PATCH /admin/baskets/:id/items/:productId` | Requires `baskets:update`. Body `{ quantity }` (1–99, ≤ available stock). Returns updated basket details; 404 if the product is not in the basket. |
| `DELETE /admin/baskets/:id/items/:productId` | Requires `baskets:update`. Removes one line. Returns updated basket details. |
| `DELETE /admin/baskets/:id/items` | Requires `baskets:update`. Empties the basket but keeps it. Returns updated basket details. |
| `DELETE /admin/baskets/:id` | Requires `baskets:delete`. Deletes the basket and its items; `{ deleted: true }` or 404. |
| `POST /admin/products` | Requires `inventory:create` (SuperAdmin, InventoryManager). JSON `imageURL` (http/https URL, ≤255), `name` (≤100), `description` (≤255), `category` (≤100), `price` (> 0, ≤ 99,999,999.99, max 2 decimals; number or numeric string). Returns 201 with the product and a `Location` header; 400 with field `details` on validation failure, 401 unauthenticated, 403 for other roles. |

Unimplemented admin-account and permission-management dashboard controls are
omitted. Customer deletion leaves products and staff accounts/sessions unchanged.
For the optional PostgreSQL deletion/rollback integration test, set
`USER_DELETION_TEST_DATABASE_URL` to a migrated, dedicated local
`user_deletion_test_*` database and run
`node --import tsx --test test/userDeletionDatabase.test.mjs`. Never use a
development or production database for this test.

`POST /admin/logout` remains a compatibility alias. The refresh endpoint is
`/auth/refresh`, not `/admin/refresh`. Customer order history is not implemented;
the profile response explicitly flags that limitation.

API clients retain the refresh cookie and send access tokens as Authorization
headers. On the frontend, use `/login` for customers or `/admin/login` for staff,
and visit `/profile` or `/admin` to exercise protected page loading.
`POST /logout` on the frontend revokes the refresh session and clears both
browser credentials.

### Local password reset

Apply the additive `20261030110000_password_reset` migration with
`npm run db:deploy`, then regenerate the client with `npm run db:generate`.
In the backend's untracked `.env`, set:

```ini
NODE_ENV=development
PASSWORD_RESET_DELIVERY=console
FRONTEND_BASE_URL=https://localhost:3000
```

Restart the backend, open the frontend's `/forgot-password` page, and enter a
registered customer email. Copy the reset link from the **backend terminal**,
open it in the browser, and submit matching passwords of 8 to 128 characters.
Log in with the new password; the old password no longer works.

No email is sent. Links contain random 256-bit tokens; only SHA-256 token hashes
are stored on `User`. Tokens expire after 15 minutes, are single-use, and a new
request replaces the previous link. Password updates, token consumption, and
revocation of all customer refresh sessions commit in one transaction. Existing
access JWTs can still work until their 15-minute expiry. Admin passwords and
sessions are not affected.

Console delivery is explicitly local-development-only and fails startup in
production. Do not share terminal output containing links. Without delivery
configured, reset requests return 503 rather than claiming success. The base
URL must be an HTTPS origin or a localhost/loopback HTTP origin. It is never
derived from the incoming Host header.

Both backend reset POST endpoints share a limit of 10 attempts per source IP
per 15 minutes. This uses process-local storage and sees the frontend server's
IP for proxied calls; a multi-instance deployment needs a shared limiter and
an intentional trusted-proxy/client-IP strategy before enabling email delivery.

`npm test` covers API behavior using in-memory repositories. To additionally
run the PostgreSQL persistence/concurrency test, migrate an isolated local
database named `password_reset_test_*`, set `PASSWORD_RESET_TEST_DATABASE_URL`
to its connection URL, then run:

```sh
node --import tsx --test test/passwordResetDatabase.test.mjs
```

The database test refuses non-local or non-test database names.

### Staff company SSO with mandatory MFA (KAN-47)

Staff/admin login uses Microsoft Entra ID OIDC (Authorization Code + PKCE S256)
with mandatory MFA. Local username/password admin login (`POST /admin/login`) is
permanently rejected with HTTP `403`.

- **Identity mapping:** Each staff account in `AdminUser` is linked explicitly to
  an individual Entra identity `(tenant_id, object_id)` via `AdminSsoIdentity`.
  Existing database roles (`AdminUser.role`) and RBAC permissions are preserved.
- **Endpoints:**
  - `POST /admin/sso/start` accepts `{ redirectUri, returnTo? }` (origin checked
    against `ENTRA_ALLOWED_REDIRECT_ORIGINS` / `FRONTEND_BASE_URL`) and returns
    the Entra authorization URL requesting `id_token.amr` plus an encrypted
    10-minute `stateToken`.
  - `POST /admin/sso/exchange` verifies `stateToken`, exchanges the authorization
    code with PKCE, validates the Entra ID token signature/issuer/audience/nonce
    against the tenant JWKS, enforces MFA (requiring `acrs`/`acr` to match
    `ENTRA_REQUIRED_ACR` when configured — recommended for Entra v2.0 tokens via
    Conditional Access Authentication Context — or `amr` containing `"mfa"` /
    `"multipleauthn"`), resolves the mapped `AdminUser`, and issues standard
    admin access + refresh credentials.
- **Session cutover:** The `AdminSsoIdentity` migration revokes pre-existing
  password-authenticated admin `RefreshSession` rows so staff must sign in via
  SSO + MFA; customer sessions are untouched.
- **Configuration:** Set `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`,
  `ENTRA_CLIENT_SECRET`, and `FRONTEND_BASE_URL` (or
  `ENTRA_ALLOWED_REDIRECT_ORIGINS`; an empty allowlist fails closed). Set
  `ENTRA_REQUIRED_ACR` to an MFA-backed Conditional Access authentication
  context ID (e.g. `c1`) for Entra v2.0 deployments. If SSO is unconfigured,
  SSO endpoints fail closed with `503`.

### Customer optional MFA (KAN-46)

Customers can optionally enable multi-factor authentication on their account page
(`/profile`) using either an authenticator app (RFC 6238 TOTP, SHA-1, 6 digits,
30-second step, ±1 step skew) or a 6-digit email verification code:

- **Setup:** `POST /profile/mfa/setup/totp` or `POST /profile/mfa/setup/email`,
  followed by `POST /profile/mfa/setup/verify` (or `POST /profile/mfa/setup/cancel`).
  MFA is enabled only after a valid setup code is verified. Enabling MFA generates
  8 one-time recovery codes (`XXXX-XXXX`), shown once and stored only as
  HMAC-SHA256 hashes.
- **Pending login:** When an MFA-enabled customer submits valid credentials to
  `POST /login`, no `accessToken` or `refreshToken` cookie is issued. Instead,
  the API returns `status: "MfaRequired"` with a restricted 5-minute
  `challengeToken` (signed with an isolated HKDF key and `tokenUse: "mfa_pending"`
  that cannot authenticate any protected route or `/auth/refresh`).
- **Verification & limits:** `POST /login/mfa/verify` completes login with a valid
  TOTP code, email OTP (10-minute expiry, single-use), or unused recovery code.
  TOTP replay is blocked by recording `User.mfaLastTotpStep` atomically; failed
  attempts are capped at 5 per challenge; `POST /login/mfa/resend` enforces a
  60-second cooldown and invalidates prior email codes.
- **Disabling:** `POST /profile/mfa/disable` requires the customer's current
  password and clears MFA settings, secrets, challenges, and recovery codes.
- **Delivery & encryption:** Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`,
  `SMTP_USER`, `SMTP_PASS`, and `MFA_EMAIL_FROM` for SMTP email delivery (or
  `MFA_EMAIL_DELIVERY=console` outside production). Without delivery configured,
  email MFA fails closed (`503`) while TOTP MFA remains available. TOTP secrets
  are encrypted at rest with AES-256-GCM using a key derived from
  `MFA_ENCRYPTION_KEY` (falling back to `JWT_SECRET` with HKDF domain separation).

### Persistence and security

- The refresh cookie is always `HttpOnly; Secure; SameSite=Strict; Path=/`,
  with a seven-day expiry. Plain HTTP is not supported for authenticated
  browser sessions; Secure is never disabled for development.
- The Express/Nunjucks frontend is server-rendered, not a browser SPA. It keeps
  the access token in an additional Secure, HttpOnly, Strict cookie and forwards
  it to the API **as an Authorization header**. It preserves the refresh
  cookie's expiry and attributes.
- On a protected page request, an expired or missing access token triggers one
  refresh-and-retry. Reloads and browser restarts can restore login while the
  seven-day session is valid. Customer and admin login share cookie names, so
  logging into one replaces the other in that browser.
- Verification checks HS256, issuer, audience, required claims, expiration,
  account kind and token purpose. Access tokens cannot act as refresh tokens,
  or vice versa. Deleted accounts cannot refresh.
- PostgreSQL stores only a SHA-256 hash of the current refresh token, plus
  session/account identifiers, expiration and revocation timestamps.
  Rotation uses an atomic conditional update. Consumed tokens cannot rotate
  again; detected reuse revokes the session.
- The frontend coalesces in-flight refreshes per process. Concurrent requests
  across instances or tabs may still force re-login if they present an
  already-consumed token.
- Logout revokes refresh credentials. Already-issued access tokens can remain
  valid for their remaining **15 minutes**; logout is not immediate access
  revocation.
- Refresh and protected profile responses use `Cache-Control: no-store`.
  HttpOnly prevents JavaScript reading cookies, but does not stop XSS making
  authenticated requests. SameSite mitigates CSRF, not XSS. The frontend also
  rejects cross-origin login/logout POSTs without trusting client-supplied
  forwarding headers.

Deployments replacing the old custom two-part tokens require users to log in
again. Prune expired/revoked database sessions as an operational maintenance task.

Run `npm test` and `npm run build` in both repositories. Authentication tests
cover JWT compatibility, lifetimes, account/purpose separation, cookie flags,
session restoration, rotation/replay, logout and failed refreshes. Backend unit
tests inject a session repository rather than mutate a developer database.

## Making it your own

After clicking **Use this template** on GitHub and creating your own repository:

1. Clone your new repository and run the quick start steps above.
2. Update the identity fields in [package.json](package.json):
   - `name` — your service name in kebab-case, e.g. `booking-service`
   - `description` — one line describing what your service does
   - `author` and `license`
   - `version` — reset to `0.1.0` if you prefer to start fresh
3. Replace this README with documentation for your own service.
4. Update `PORT` in [.env.example](.env.example) if your service should default to a different port, and keep it in sync with your own `.env`.
5. Delete or replace the sample `/health` route once you have real endpoints — though keeping a health check is good practice for deployments.

Never commit your `.env` file. It is already listed in [.gitignore](.gitignore); `.env.example` is the committed template that documents which variables are needed.

## Scripts

| Script | Command | What it does |
| --- | --- | --- |
| `npm run dev` | `tsx watch` | Runs the service from TypeScript source and restarts on changes. Use this while developing. |
| `npm run typecheck` | `tsc` | Checks types without emitting files. |
| `npm run build` | `tsc`, `esbuild` | Type-checks and bundles the service into `dist/index.js`. |
| `npm run lint` | `biome lint .` | Runs recommended lint rules without changing files. |
| `npm test` | `node --import tsx --test` | Checks the health response and that the API-only root returns 404. |
| `npm start` | `node dist/index.js` | Runs the built output. Requires `npm run build` first. |
Before pushing, run `npm run build`, `npm run lint`, and `npm test`.

## Testing user login with Bruno

The [Bruno collection](bruno/bruno.json) tests `POST /login` and includes a registration
request to create its test account.

1. Start local Postgres and apply migrations using the commands under
   [User registration](#user-registration).
2. Run `npm run dev`.
3. In Bruno, choose **Open Collection** and select the [bruno folder](bruno/).
4. Select the **Local** environment. Change `baseUrl` in
   [Local.bru](bruno/environments/Local.bru) if your API uses a different port.
5. Run the collection in its numbered order. The first request creates a unique
   test account and sets runtime email variables for the remaining requests.
   Each full run creates one account in the selected database; use a development
   or test database, not production.

The requests check successful login (`200`), wrong password and unknown user
(`401`), and invalid email, empty password, missing fields and malformed JSON
(`400`). Each request includes assertions in Bruno's **Tests** tab.

To test an existing account instead, open **Login successfully**, set `loginEmail`
and `loginPassword` in your local Bruno environment, and send that request without
running registration. If you already ran registration in this session, clear its
runtime `loginEmail` variable first because runtime variables override environment
variables. Do not commit real credentials. Login returns an access token and
sets the Secure, HttpOnly refresh cookie; see [Authentication](#authentication).

## CI and required merge checks

[The CI workflow](.github/workflows/ci.yml) runs on opened, reopened, and updated pull requests, and pushes to `main` or `master`, including merges. It uses Node from [.nvmrc](.nvmrc), installs locked dependencies, then builds, lints, and runs tests once. Any failed step fails the job.

**The workflow alone does not block merging.** A repository administrator must configure GitHub protection in both the frontend and backend repositories:

1. Push the workflow and let it run once so **Build, lint and test** appears as a check.
2. Open **Settings > Branches > Add classic branch protection rule**.
3. Set the branch pattern to `main`; repeat for `master` if used.
4. Enable **Require a pull request before merging**.
5. Enable **Require status checks to pass before merging** and select **Build, lint and test** from GitHub Actions.
6. Enable **Require branches to be up to date before merging** and **Do not allow bypassing the above settings**, then save.

Preserve existing protections. If an old CI check is required, replace it with the new check after its first run. Do not add bypass permissions.

Verify enforcement with a temporary PR containing a deliberately failing test: CI must fail and GitHub must block merging. Fix the test and confirm CI passes before merging.

## Project structure

```
.
├── src/
│   ├── index.ts          # entry point: config, server startup, shutdown
│   └── app.ts            # builds the Express app and registers routes
├── test/app.test.mjs     # endpoint tests
├── .env                  # your local secrets and config (not committed)
├── .env.example          # template listing required env variables
├── .github/              # GitHub configuration
├── .gitignore            # files git should ignore
├── .npmrc                # pins the public npm registry for this project
├── .nvmrc                # the Node version this project uses
├── package.json          # project metadata, scripts and dependencies
├── package-lock.json     # exact dependency versions, committed
└── tsconfig.json         # TypeScript compiler and type-checking options
```

Generated folders — `node_modules/` and `dist/` — are ignored by git and safe to delete and regenerate.

### Why `app.ts` and `index.ts` are separate

[src/app.ts](src/app.ts) creates and configures the Express app but never starts listening. [src/index.ts](src/index.ts) reads configuration and starts the server. Keeping those responsibilities separate makes route registration independent from server startup.

## Adding a new route

Say you want a `GET /bookings` endpoint.

**1. Create the router** in `src/controllers/bookings.ts`:

```ts
import { Router, type Request, type Response } from 'express'

export const bookingsRouter = Router()

bookingsRouter.get('/', (_req: Request, res: Response) => {
  res.json({ bookings: [] })
})
```

**2. Register it** in [src/app.ts](src/app.ts):

```ts
import { bookingsRouter } from './controllers/bookings'

// inside createApp(), before `return app`
app.use('/bookings', bookingsRouter)
```

Imports do not need a `.js` extension — this project is configured for bundler-style module resolution.

**3. Verify:**

```sh
npm run typecheck
npm run build
```

If your route reads a JSON request body, add `app.use(express.json({ limit: '100kb' }))` in `createApp()` before your routes.

## User registration

`POST /register` creates a user account.

Registration and login routes are defined together in [src/controllers/userController.ts](src/controllers/userController.ts).

```sh
docker compose up -d     # start local Postgres
npm run db:migrate       # apply Prisma migrations (creates the User table)
curl -X POST http://localhost:3001/register \
  -H 'content-type: application/json' \
  -d '{"forename":"Ada","surname":"Lovelace","email":"ada@example.com","password":"correct-horse"}'
# 201 {"status":"created"}
```

| Status | When |
| --- | --- |
| `201` | Account created. Response body is `{"status":"created"}`. |
| `400` | Body fails Zod validation (missing, blank or over-100-character forename/surname, invalid email, password shorter than 8 or longer than 128 characters, malformed JSON), or the email is already registered. |
| `500` | Unexpected server error, such as the database being unavailable. |

- Forenames and surnames are trimmed. `created_at` and `modified_at` are both set to the registration time.
- Emails are trimmed and lower-cased, and `User.email` has a unique constraint, so the same address can't be registered twice, even by concurrent requests.
- Passwords are hashed locally with argon2id via `argon2` (OWASP minimum parameters: 19 MiB memory, 2 iterations, parallelism 1). Only the one-way hash is stored, and no external identity provider is used.

## Configuration

Environment variables are loaded from `.env` by [dotenv](https://github.com/motdotla/dotenv) at startup.

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | yes | Port the service listens on. The service exits at startup if it is missing or invalid. |
| `DATABASE_URL` | yes | Postgres connection string used by Prisma, e.g. `postgresql://dev:dev@localhost:5432/app_dev`. |

The server binds to `0.0.0.0` so it is reachable from outside a container. Add new variables to both your `.env` and [.env.example](.env.example).

## Troubleshooting

**`Cannot find module` or unexpected type errors** — you may be on the wrong Node version. Run `nvm use`, then `rm -rf node_modules && npm ci`.

**`PORT environment variable is not set`** — you have not created your `.env`. Run `cp .env.example .env`.

**`EADDRINUSE`** — another process is already using that port. Stop it, or change `PORT` in `.env`.

**`npm start` fails with a missing file** — run `npm run build` first to generate `dist/`.
