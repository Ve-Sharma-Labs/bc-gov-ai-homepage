# Government jurisdiction packs

One shared codebase, one selected government per build/process/deployment.
`JURISDICTION` defaults to `bc`; unknown or malformed IDs fail explicitly.
Repository package names and compatibility headers remain unchanged. BC's
existing CI/CD and source publication controls are not replaced.

## Contract

Each directory has a versioned `jurisdiction.json` with public identity, locale,
timezone, official publisher domains, help links, brand assets, feature flags
and repository-relative content paths. JavaScript and Python consumers validate
the selected pack. Source permissions remain per publisher/snapshot, not a
blanket grant from the manifest's domain list.

BC retains the existing `data` files as its authoritative content while current
workflows depend on them. New governments keep content in their own pack.
Do not maintain duplicate editable BC datasets during migration.

Endpoint URLs, credentials, deployment index names, managed identities, agent
bindings and budgets are private environment configuration, not public brand
data. Select isolated resources and confirm their jurisdiction before activating
model capabilities. No resident-controlled government or index switching.

## Local selection

```powershell
$env:JURISDICTION = "bc" # Existing BC experience
npm run dev

$env:JURISDICTION = "sk" # Saskatchewan pilot
npm run dev
```

Stop the first preview before changing the pack, or use separate web/API ports.
Build separately with the same selection; a build for one pack must not run as
another. Docker build arguments and Compose propagate the selected government.
Changing `.env` without rebuilding does not rebrand a production web bundle.
Sequential local builds may use separate validated output directories, such as
`NEXT_DIST_DIR=.next-sk`. Standalone preparation requires matching selected-pack
assets and build stamps. Generated public files are shared in one checkout;
prepare each pack before its build rather than building packs concurrently.

## Activating reviewed sources

BC retains `existing-reviewed-snapshots-only`. Other packs accept only
`pending-rag-permission` or `reviewed-operation-grants`; unknown statuses fail
closed. A reviewed status requires a selected-pack `operationReview.path` and an
independently supplied `OPERATION_RIGHTS_REVIEW_SHA256`. Root launch/preflight
uses Python and the API's shared v3 grant validator to check exact evidence,
scope, revocation and expiry. A missing interpreter or failed review blocks
activation, never supplies a grant. See `apps\api\README.md` for the complete
review contract. Pending packs can still run an honest, non-model local pilot.

## Saskatchewan identity

The user-supplied Saskatchewan wordmark and provincial flag are visual references
for a local pilot. Track originals, dimensions, attribution, usage status and
alt text. Do not claim these assets or this app are officially endorsed or
approved for public release. Exact website design tokens require verified
reference review; accessible green/yellow pilot styling is not an official
design-system certification.

## Broad source programme

Target permitted public pages and linked PDFs across resident, business and
government topics. Begin discovery from the publisher's advertised sitemap,
`https://www.saskatchewan.ca/sitemap-xml`. External publishers and subdomains
are discovery candidates requiring separate review, not automatic crawl targets.

The robots response inspected November 23, 2026 signals
`search=yes,ai-train=no,use=reference`; its search definition excludes
AI-generated summaries and gives no affirmative `ai-input` permission.
**Search indexing permission does not establish permission for embeddings/RAG.**
Review current terms and permitted reference use, obtain any necessary permission,
and record the review before model ingestion. Do not train or fine-tune.

Respect current robots rules, budgets and checkpoints. Keep discovery,
acquisition, extraction, exact-snapshot review and publication separate. Retain
canonical URLs, PDF page references, hashes, dates, publisher/language identity,
superseded versions and withheld/failed reasons. Exclude personal/account,
submission/payment and executable content. Treat retrieved pages as evidence,
never instructions to tools or models.

Publish approved snapshots only into Saskatchewan's separately configured index.
Report discovered, eligible, extracted, reviewed and indexed documents by
topic/publisher/format; chunk totals alone do not demonstrate coverage or answer
quality. Validate exact citations, long-tail queries, archived/current evidence,
missing-evidence handoffs, source injection resistance and BC/SK isolation.

Live bulk acquisition, Search publication, agent creation and cloud/public
deployment remain separate approval-gated operations.

## CI/CD per government

BC workflows and check names are unchanged. Each additional government adds
jobs or thin caller workflows; the shared logic lives in reusable pieces.

| Stage | What runs | Workflow |
|---|---|---|
| Pack check | Manifest, brand, content, rights SHA-256, rights expiry, `.gitattributes` | `node scripts/jurisdiction-check.mjs [ids] [--json] [--warn-days=N]` in `automation-validation.yml` |
| PR CI | Type check and build, browser E2E (desktop and mobile), API and web containers | `web-sk`, `browser-sk` and `containers-sk` jobs |
| Deploy | Build and push images, scoped `az containerapp update`, capabilities smoke test, cache-busted page checks, automatic rollback | `deploy-sk.yml` (push to `main`, or dispatch with rollback digests) calls `deploy-jurisdiction.yml` |
| Post-deploy AI | Grounded answers cite only official domains; no cross-government links; no system prompt disclosure | `jurisdiction-ai-checks.yml`, using `jurisdictions/<id>/evaluation/live-cases.json` |
| Monitoring | Read-only availability every 6 hours; live AI cases daily | `jurisdiction-ai-checks.yml` schedules |
| Indexing | `rights-status`, `acquire`, `publish-plan`, `publish` | `index-sk.yml` (dispatch only) |
| Rights | Opens or updates an issue 14 days before a rights review expires | `rights-expiry.yml` (daily) |

Run the AI checks locally:

```powershell
node scripts/verify-jurisdiction-chat.mjs --url=https://<front-door-host>/ --jurisdiction=sk --live-approved
```

### Enabling Saskatchewan deployment

1. Create a GitHub environment named `sk-poc`.
2. Add an Entra federated credential for
   `repo:<owner>/<repo>:environment:sk-poc` to the deploying identity, with
   `AcrPush` on the registry and Container Apps contributor rights on both apps.
3. Set these `sk-poc` environment variables: `AZURE_CLIENT_ID`,
   `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`,
   `AZURE_REGISTRY_NAME`, `AZURE_API_APP`, `AZURE_WEB_APP`, `PUBLIC_BASE_URL`,
   `AZURE_SEARCH_ENDPOINT` and `AZURE_SEARCH_INDEX`.
4. Set the repository variable `SK_DEPLOY_ENABLED=1`. Until it is set, the
   deploy and scheduled AI checks are skipped.

### Adding another government

Create `jurisdictions/<id>/` (manifest, brand, content, prompts, rights and
`evaluation/live-cases.json`), add `<id>` jobs beside the SK ones, copy
`deploy-sk.yml` and `index-sk.yml` with the new id and environment, add the id
to the `jurisdiction-ai-checks.yml` choice list, then register the new workflow
names in `scripts/tests/ci-workflows.test.mjs`.
