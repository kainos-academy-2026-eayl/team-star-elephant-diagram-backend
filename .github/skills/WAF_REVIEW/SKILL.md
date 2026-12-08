---
name: WAF_REVIEW
description: Perform an evidence-based Azure Well-Architected Framework (WAF) review against live Azure resources and Azure Advisor metrics, interactively customize the visual design with the user step-by-step, and render a verified high-DPI performance graph PNG.
argument-hint: Optional resource group prefix or scope (e.g. sed, rg-myapp-prod)
---

# Azure Well-Architected Framework Review (`WAF_REVIEW`)

Conduct a grounded, live-data Azure Well-Architected Framework (WAF) assessment across all five pillars (**Reliability**, **Security**, **Cost Optimization**, **Operational Excellence**, and **Performance Efficiency**) and generate a customized, high-resolution performance graph PNG.

---

## Core Grounding Rules (Strict — No Fabrication)

1. **Live Azure Data Only**: Every subscription name, resource group, resource name, SKU, region, replica count, probe configuration, network access setting, RBAC assignment, lock count, diagnostic setting count, and Azure Advisor recommendation MUST come directly from `az` CLI output executed during this session.
2. **Never Invent Metrics or Names**: Do not fabricate resource names, placeholder scores, estimated costs, or fake Advisor counts.
3. **Explicitly Report Gaps/Permissions**: If an `az` command fails due to missing RBAC permissions, unregistered providers, or missing extensions, record the control as `"Unavailable (CLI error / no permission)"` rather than guessing.
4. **No AI Image Generators for Data Graphs**: Do not use generative image models to draw charts or dashboards (they distort numbers and misspell resource names). Render deterministic, pixel-exact HTML + inline SVG to PNG via headless Chrome/Chromium (or `matplotlib` if Chrome is unavailable).
5. **JMESPath Caveat**: `az --query` JMESPath does not support `to_lower()`. Fetch JSON (`-o json`) and filter case-insensitively in `python3` or `jq`.

---

## Step-by-Step Execution Workflow

Follow these steps in order. Use the `ask_user` tool (never plain-text questions) for every user decision, keeping each prompt focused and providing sensible defaults.

### Step 1: Verify Azure CLI Auth & Confirm Scope

1. Run `az account show -o json` and list available resource groups (`az group list -o json`).
   - If the user is not logged in, stop and instruct them to run `az login` first.
2. If the user already specified a scope/prefix (e.g. `sed` or specific resource groups), preview the matching resource groups and resource count.
3. Ask the user (Step 1 `ask_user`) to confirm or refine:
   - **Target scope**: specific resource group(s), naming prefix filter, or entire active subscription.
   - **IaC cross-check**: whether to also compare live resources against local Terraform/Bicep/CI files in the workspace to surface dev/prod or IaC drift (default: `true` if IaC files exist in the workspace).

---

### Step 2: Collect Live Azure Telemetry & Advisor Data

Run targeted `az` CLI inspections scoped strictly to the confirmed resource groups/resources. Collect real facts for every resource type present:

1. **Inventory & Tagging**:
   - `az group list -o json` and `az resource list -o json` filtered to scope (exact `name`, `type`, `resourceGroup`, `location`, `sku`, `kind`, `tags`).
2. **Azure Advisor Recommendations**:
   - `az advisor recommendation list -o json` filtered to in-scope resource groups and resource names.
   - Record exact recommendation counts grouped by `category` (`HighAvailability`, `Security`, `Cost`, `OperationalExcellence`, `Performance`) and `impact` (`High`, `Medium`, `Low`), plus the exact `impactedValue` and `shortDescription.problem`.
3. **Compute & Runtime** (adapt to actual resource types found, e.g., Container Apps, App Service, AKS, Functions, VMs):
   - For Container Apps & Environments: `az containerapp env show` (`zoneRedundant`, `vnetConfiguration`, `publicNetworkAccess`, `workloadProfiles`, `appLogsConfiguration`) and `az containerapp show` (`runningStatus`, `activeRevisionsMode`, `ingress`, `scale.minReplicas`, `scale.maxReplicas`, `scale.rules`, `volumes`, container `resources`, `probes`, sidecars).
   - For App Service / AKS / VMs: inspect SKU/tier, zone redundancy, autoscale rules, health probes, HTTPS-only, managed identities.
4. **Storage & Databases**:
   - `az storage account show` (`sku.name`, `minimumTlsVersion`, `enableHttpsTrafficOnly`, `allowBlobPublicAccess`, `allowSharedKeyAccess`, `publicNetworkAccess`, `networkRuleSet.defaultAction`).
   - `az storage account blob-service-properties show` (`isVersioningEnabled`, `deleteRetentionPolicy`, `containerDeleteRetentionPolicy`).
   - Inspect any managed databases (PostgreSQL/SQL/Cosmos) for HA, backup retention, and public access — or flag ephemeral/sidecar databases if present.
5. **Security, Identity & Auditing**:
   - Key Vaults: `az keyvault show` (`enableRbacAuthorization`, `enableSoftDelete`, `softDeleteRetentionInDays`, `enablePurgeProtection`, `publicNetworkAccess`, `networkAcls`).
   - Container Registries: `az acr show` (`sku.name`, `adminUserEnabled`, `anonymousPullEnabled`, `publicNetworkAccess`, `zoneRedundancy`).
   - Managed Identities: `az identity show` + `az role assignment list --assignee <principalId> --all` to verify least-privilege RBAC.
   - Diagnostic Settings: `az monitor diagnostic-settings list --resource <resourceId>` on Key Vaults, ACRs, Storage, and critical services.
6. **Observability & Governance**:
   - `az monitor metrics alert list -g <rg>` per resource group (compare dev vs prod parity!).
   - Check presence of Application Insights, Log Analytics workspaces, Action Groups, Availability Web Tests, and Workbooks.
   - `az lock list -g <rg>` for resource locks on every in-scope resource group.
7. **Optional IaC Cross-Check** (if enabled in Step 1):
   - Inspect Terraform/Bicep/GitHub Actions workflows in the workspace to detect drift (e.g., alerts or hardening defined in code but not applied to prod, OIDC vs static credentials, replica caps in `.tfvars`).

---

### Step 3: Score the 5 WAF Pillars (0–100)

Calculate an evidence-backed score (`0–100`) for each pillar and an unweighted overall average. Every deduction and credit must tie directly to a verified finding from Step 2:

- **Reliability**: Database durability/backups, zone/geo redundancy, multi-replica readiness, health probes, resource locks, soft-delete/versioning, Advisor HA alerts.
- **Security**: Managed Identities & least-privilege RBAC, Key Vault RBAC/purge protection, TLS/HTTPS enforcement, VNet/Private Endpoints vs public exposure, storage public/shared-key hardening, WAF/DDoS, diagnostic/audit logs, Advisor Security alerts.
- **Cost Optimization**: Right-sized/serverless SKUs, non-prod scale-to-zero, unused/duplicate resources, retention settings, cost tagging, Advisor Cost alerts.
- **Operational Excellence**: IaC coverage & CI/CD automation, environment parity (dev vs prod observability/alerts), deployment safety (canary/blue-green vs single revision), diagnostic logging, deprecated API warnings, Advisor OperationalExcellence alerts.
- **Performance Efficiency**: Horizontal scaling headroom (`maxReplicas`), KEDA/autoscale rules, compute/memory sizing, health probes, caching/CDN, database isolation, Advisor Performance alerts.

---

### Step 4: Step-by-Step Output Image Customization

Before rendering the graph, walk the user through customizing the output image **step-by-step** using `ask_user` (one focused form per step, never cramming unrelated questions together):

#### Customization Step 4A — Visual Style & Theme
Ask the user to choose:
- **Theme**:
  - `Dark Executive` (default — dark slate `#0b1120` canvas, high-contrast cards, cyan/green/amber/red accents)
  - `Light Print-Friendly` (clean white/light-gray background for slide decks, PDFs, or printing)
  - `Azure Brand` (Microsoft Azure blue `#0078D4` palette on light or dark surface)
- **Target Benchmark Line**: numeric target score (default: `80`)

#### Customization Step 4B — Chart Types & Panel Inclusions
Ask the user (multi-select) which visualizations and data panels to include in the output image:
- **5-Pillar Radar (Spider) Chart** with target polygon overlay *(recommended, default on)*
- **Pillar Horizontal Bar Breakdown** with target line and 1-line evidence notes *(recommended, default on)*
- **Live Environment Controls Matrix** comparing actual resource groups side-by-side *(default on when >1 RG)*
- **Azure Advisor Recommendations Breakdown** showing exact live counts by category, impact, and impacted resources *(default on when Advisor returns items)*
- **Top Priority Remediations (P0/P1)** grounded in the specific resource names found *(default on)*
- **Resource & SKU Inventory Table** listing exact live resource names and SKUs *(optional)*

#### Customization Step 4C — Output Destination
Ask the user to confirm:
- **Output file path** (default: `<workspace>/<scope>-waf-performance.png`, e.g., `sed-waf-performance.png`)
- **Include concise Markdown summary in chat** alongside the image (default: `true`)

---

### Step 5: Render High-DPI PNG & Visually Verify

1. **Build the Dashboard**:
   - Generate a self-contained HTML + inline SVG file in `/tmp/waf-review-chart.html` reflecting the user's chosen theme, target line, and selected panels.
   - Cite **exact** subscription name, resource group names, live resource count, region(s), real Advisor alert counts, and real resource names (e.g., `rg-sed-prod`, `sed-backend-prod-1451`, `kv-sed-prod-1451`).
   - Size the canvas height dynamically based on the selected panels so there is generous breathing room and no text truncation.
2. **Render to PNG**:
   - Preferred (macOS/Linux with Chrome/Chromium):
     ```bash
     "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
       --headless=new --disable-gpu --hide-scrollbars \
       --force-device-scale-factor=2 \
       --window-size=1440,<HEIGHT> \
       --screenshot="<OUTPUT_PATH>" \
       "file:///tmp/waf-review-chart.html"
     ```
     (On Linux, check `google-chrome` or `chromium`.)
   - Fallback (if no Chrome/Chromium is available): use Python `matplotlib` if already installed in the environment, or render SVG via `rsvg-convert` / `qlmanage`.
3. **Mandatory Visual Verification**:
   - Call `view` on `<OUTPUT_PATH>` to inspect the rendered PNG.
   - Verify: zero bottom/right clipping, no overlapping radar labels, crisp legible text, accurate numbers matching Step 3, and exact live resource names.
   - If any clipping or overlap appears, adjust dimensions/spacing, re-render, and re-verify with `view`.
4. **Cleanup & Artifact Registration**:
   - Delete `/tmp/waf-review-chart.html`.
   - Register `<OUTPUT_PATH>` via `add_artifact_or_reference` (`isArtifact: true`, `type: "file"`) if the tool is available.

---

### Step 6: Deliver the Review Summary

Present a concise, structured summary in chat (if requested in Step 4C):
- Link to the generated PNG file.
- Pillar score table (`0–100`) with status and primary driver.
- Key findings per pillar referencing **exact Azure resource names** and **exact Azure Advisor counts/recommendations**.
- Prioritized P0/P1/P2 remediation steps tied to specific resources and IaC files (if cross-checked).
