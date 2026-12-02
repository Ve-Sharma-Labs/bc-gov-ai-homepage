import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { collectorName, collectorPath } from "../agentic-workflows.mjs";
import { root } from "../runtime.mjs";

const directory = path.join(root, ".github", "workflows");
const ci = {
  "ci-web-tests.yml": "BC Gov Web - Unit & Component Tests",
  "ci-api-tests.yml": "BC Gov API - Unit & Integration Tests",
  "ci-ingestion-tests.yml": "BC Gov Ingestion - Tests",
  "ci-web-build.yml": "BC Gov Web - Build",
  "ci-e2e.yml": "BC Gov App - E2E Tests",
  "ci-containers.yml": "BC Gov App - Container Build & Smoke Tests",
  "automation-validation.yml": "BC Gov Automation - Tooling & Workflow Validation",
  "ci-pyrit.yml": "PyRIT - Offline red-teaming checks",
  "ci-pyrit-local.yml": "PyRIT - Local data and setup contracts",
};
const operations = {
  "azure-pilot.yml": "BC Gov App - Azure Deployment",
  "foundry-evals.yml": "BC Gov App - Foundry Evals (Relevance & Task Outcomes)",
  "official-source-collection.yml": "BC Gov Sources - Collection",
  "pyrit-ai-red-teaming.yml": "PyRIT - AI red teaming",
  "deploy-jurisdiction.yml": "Gov Platform - Jurisdiction Deployment",
  "deploy-sk.yml": "SK Gov App - Azure Deployment",
  "index-sk.yml": "SK Gov Sources - Indexing",
  "rights-expiry.yml": "Gov Platform - Source Rights Expiry Watch",
  "jurisdiction-ai-checks.yml": "Gov Platform - Jurisdiction AI Checks",
  "jurisdiction-source-watchdog.yml": "Gov Platform - Source Health Watchdog",
};
const agents = {
  "conversation-regression.md": "BC Gov Agents - PR Conversation QA",
  "live-conversation-regression.md": "BC Gov Agents - Live Conversation QA",
  "source-impact-triage.md": "BC Gov Agents - Source Impact Review",
  "official-source-watchdog.md": "BC Gov Agents - Source Freshness Triage",
  "bug-regression-fix.md": "BC Gov Agents - Bug Fix (Automatic)",
  "bug-to-regression-fix.md": "BC Gov Agents - Conversation Bug Fix (Opt-in)",
  "coding-agent-evals.md": "BC Gov Agents - Coding Agent Evals",
  "sk-live-conversation-qa.md": "SK Gov Agents - Live Conversation QA",
};

const source = (file) => readFileSync(path.join(directory, file), "utf8").replaceAll("\r\n", "\n");
const workflowName = (text) => text.match(/^name: "?([^"\n]+)"?$/m)?.[1];

// Check authored contracts here; the compiler and actionlint validate YAML semantics.
function section(text, key) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${key}:`));
  assert.notEqual(start, -1, `Missing ${key}`);
  let end = start + 1;
  while (end < lines.length && !/^\S/.test(lines[end])) end++;
  return lines.slice(start, end).join("\n").trimEnd();
}

test("every repository workflow has a unique, descriptive name and contextual run title", () => {
  const expected = { ...ci, ...operations, ...agents };
  const files = readdirSync(directory).filter((file) =>
    file.endsWith(".md") || (file.endsWith(".yml") && !file.endsWith(".lock.yml")));
  assert.deepEqual(files.sort(), Object.keys(expected).sort());
  const names = files.map((file) => {
    const text = source(file);
    assert.equal(workflowName(text), expected[file], file);
    const title = section(text, "run-name");
    assert.ok(title.includes(expected[file]), file);
    assert.ok(title.includes("${{"), file);
    return workflowName(text);
  });
  assert.equal(new Set(names).size, names.length);
});

test("ordinary CI runs once per PR update and on main pushes with read-only permissions", () => {
  for (const file of Object.keys(ci)) {
    const text = source(file);
    if (file === "ci-pyrit.yml") {
      assert.match(section(text, "on"), /^on:\n  push:\n    branches: \[main\]\n  pull_request:\n  workflow_call:/);
    } else if (file === "ci-pyrit-local.yml") {
      assert.match(section(text, "on"), /pull_request:\n    paths:/);
      assert.match(section(text, "on"), /push:\n    branches: \[main\]\n    paths:/);
    } else {
      assert.equal(section(text, "on"), "on:\n  push:\n    branches: [main]\n  pull_request:", file);
    }
    assert.equal(section(text, "permissions"), "permissions:\n  contents: read", file);
    const jobs = section(text, "jobs");
    const count = [...jobs.matchAll(/^  [\w-]+:\n/gm)].length;
    assert.ok(count > 0, file);
    assert.equal([...jobs.matchAll(/^    name: (?:BC Gov|SK Gov|PyRIT -|\$\{\{ matrix\.government \}\}) .+$/gm)].length,
      count, file);
  }
});

const jobBlocks = (text) => section(text, "jobs").split(/\n(?=  [\w-]+:\n)/).slice(1);
const matrixEntries = (job) => job.split(/\n          - /).slice(1).map((entry) => Object.fromEntries(
  entry.split("\n").map((line) => line.trim().match(/^([\w-]+): (.+)$/)).filter(Boolean)
    .map(([, key, value]) => [key, value])));
const expandedNames = (job) => [...job.matchAll(/^    name: (.+)$/gm)].flatMap(([, name]) =>
  name.includes("${{ matrix.")
    ? matrixEntries(job).map((entry) => name.replace(/\$\{\{ matrix\.([\w-]+) \}\}/g, (_, key) => {
      assert.ok(entry[key], `${name} needs matrix.${key}`);
      return entry[key];
    }))
    : [name]);

test("expanded CI check names identify components instead of matrix commands and paths", () => {
  const names = Object.keys(ci).flatMap((file) => jobBlocks(source(file)).flatMap(expandedNames));
  assert.deepEqual(names.sort(), [
    "BC Gov Automation - Tooling Tests",
    "BC Gov Web - Unit & Component Tests",
    "BC Gov API - Unit & Integration Tests",
    "BC Gov Ingestion - Tests",
    "BC Gov Web - Type Check & Build",
    "BC Gov App - Browser E2E (Desktop & Mobile)",
    "BC Gov App - API Container",
    "BC Gov App - Web Container",
    "BC Gov App - Ingestion Container",
    "BC Gov Automation - Compile & Validate Workflows",
    "PyRIT - Offline threat checks",
    "PyRIT - Local data and setup contracts",
    "SK Gov Web - Type Check & Build",
    "SK Gov App - Browser E2E (Desktop & Mobile)",
    "SK Gov App - API Container",
    "SK Gov App - Web Container",
  ].sort());
});

test("each component test suite runs once in its own workflow with fixed setup", () => {
  const allCi = Object.keys(ci).map(source).join("\n");
  for (const [file, command] of [
    ["ci-web-tests.yml", "npm --prefix apps/web test"],
    ["ci-api-tests.yml", "python -m pytest -q"],
    ["ci-ingestion-tests.yml", "python -m unittest discover -s tests -q"],
  ]) {
    const text = source(file);
    assert.ok(text.includes(`run: ${command}\n`), file);
    assert.equal(allCi.split(`run: ${command}\n`).length - 1, 1, command);
    assert.equal([...section(text, "jobs").matchAll(/^  [\w-]+:\n/gm)].length, 1, file);
    assert.doesNotMatch(text, /matrix\.|strategy:|npm run build|test:e2e|docker build|gh aw compile|npm run test:tooling/);
  }
  const web = source("ci-web-tests.yml");
  assert.ok(web.includes('node-version: "24"'));
  assert.ok(web.includes("cache-dependency-path: apps/web/package-lock.json"));
  assert.ok(web.includes("run: npm --prefix apps/web ci"));
});

test("API and ingestion tests preserve Python version, locked installs and component directories", () => {
  for (const [file, component, extra] of [
    ["ci-api-tests.yml", "apps/api", "dev"],
    ["ci-ingestion-tests.yml", "ingestion", "azure"],
  ]) {
    const text = source(file);
    assert.ok(text.includes('python-version: "3.14"'));
    assert.deepEqual([...text.matchAll(/^        working-directory: (.+)$/gm)].map(([, value]) => value),
      [component, component], file);
    for (const command of [
      "if [ -f requirements-dev.lock ]; then",
      "python -m pip install -r requirements-dev.lock -e .",
      "elif [ -f requirements.lock ]; then",
      "python -m pip install -r requirements.lock",
      "python -m pip install --no-build-isolation --no-deps -e .",
      `python -m pip install -e ".[${extra}]"`,
    ]) assert.ok(text.includes(command), `${file}: ${command}`);
    assert.doesNotMatch(text, /setup-node|npm /);
  }
});

test("web build retains type checking and production packaging without running test suites", () => {
  const build = source("ci-web-build.yml");
  assert.ok(build.includes('node-version: "24"'));
  assert.ok(build.includes("cache-dependency-path: apps/web/package-lock.json"));
  assert.ok(build.includes("npm --prefix apps/web ci"));
  assert.ok(build.includes("npm --prefix apps/web run typecheck"));
  assert.ok(build.includes("npm run build"));
  assert.doesNotMatch(build, /test:e2e|apps\/web test|test:tooling|docker build|azd deploy/);
});

test("tooling runs only in automation and independently of the compiler job", () => {
  const validation = source("automation-validation.yml");
  const allCi = Object.keys(ci).map(source).join("\n");
  assert.equal(allCi.split("run: npm run test:tooling\n").length - 1, 1);
  assert.match(validation, /  tooling:\n    name: BC Gov Automation - Tooling Tests\n/);
  assert.ok(validation.includes('node-version: "24"'));
  assert.ok(validation.includes("run: npm run test:tooling"));
  assert.deepEqual([...section(validation, "jobs").matchAll(/^  ([\w-]+):\n/gm)].map(([, id]) => id),
    ["tooling", "agentic-workflows"]);
  assert.doesNotMatch(validation, /^    (?:needs|if):/m);
});

test("browser CI retains all four offline profiles and failure evidence", () => {
  const browser = source("ci-e2e.yml");
  assert.equal([...browser.matchAll(/run: npm run test:e2e$/gm)].length, 4);
  for (const label of ["Baseline", "Context Discovery", "AI Conversation", "Task Assistance"]) {
    assert.ok(browser.includes(`- name: ${label}\n        if: matrix.jurisdiction == 'bc'\n        run: npm run test:e2e`));
  }
  for (const flag of ["CONVERSATION_DISCOVERY_ENABLED", "AI_CONVERSATION_ENABLED", "TASK_ASSISTANCE_ENABLED"]) {
    assert.ok(browser.includes(`${flag}: "true"`), flag);
  }
  assert.ok(browser.includes("npx --no-install playwright install --with-deps chromium"));
  assert.ok(browser.includes("if: failure()"));
  assert.ok(browser.includes("name: browser-failure-evidence"));
  assert.ok(browser.includes("retention-days: 7"));
  assert.doesNotMatch(browser, /LIVE_GROUNDED_EVAL|PILOT_BASE_URL|azd deploy/);
});

test("BC and SK CI legs share one jurisdiction matrix per workflow", () => {
  for (const file of ["ci-web-build.yml", "ci-e2e.yml", "ci-containers.yml"]) {
    const jobs = jobBlocks(source(file));
    assert.equal(jobs.length, 1, file);
    assert.ok(jobs[0].includes("fail-fast: false"), file);
    assert.deepEqual([...new Set(matrixEntries(jobs[0]).map((entry) => entry.jurisdiction))], ["bc", "sk"], file);
  }
});

test("container CI retains every offline target-platform smoke check and never publishes", () => {
  const containers = source("ci-containers.yml");
  const [job] = jobBlocks(containers);
  assert.deepEqual(matrixEntries(job).map((entry) => `${entry.jurisdiction}/${entry.component}`),
    ["bc/api", "bc/web", "bc/ingestion", "sk/api", "sk/web"]);
  assert.ok(job.includes('--build-arg JURISDICTION="$JURISDICTION"'));
  for (const dockerfile of ["apps/api/Dockerfile", "apps/web/Dockerfile", "ingestion/Dockerfile"]) {
    assert.ok(containers.includes(`dockerfile: ${dockerfile}`));
  }
  assert.ok(containers.includes("docker build --platform linux/amd64"));
  const checks = [...job.matchAll(/if: matrix\.jurisdiction == '(\w+)' && matrix\.component == '(\w+)'\n.*\n.*docker run --rm --network none/g)]
    .map(([, jurisdiction, component]) => `${jurisdiction}/${component}`);
  assert.deepEqual(checks, ["bc/api", "bc/web", "bc/ingestion", "sk/api", "sk/web"]);
  assert.doesNotMatch(containers, /docker (?:push|login)|azd deploy|--push/);
});

test("workflow validation covers every generated workflow with the existing compiler pin", () => {
  const validation = source("automation-validation.yml");
  assert.ok(validation.includes("gh extension install github/gh-aw --pin v0.89.21"));
  assert.ok(validation.includes("run: gh aw compile --strict --validate --no-check-update\n"));
  assert.ok(validation.includes("git diff --exit-code -- '.github/workflows/*.lock.yml' .github/aw/actions-lock.json"));
  for (const [file, name] of Object.entries(agents)) {
    assert.equal(workflowName(source(file.replace(".md", ".lock.yml"))), name, file);
  }
});

test("renamed producers and compiled downstream triggers still match", () => {
  for (const [producer, consumer] of [
    ["azure-pilot.yml", "live-conversation-regression"],
    ["official-source-collection.yml", "official-source-watchdog"],
  ]) {
    const name = workflowName(source(producer));
    const expected = consumer === "live-conversation-regression" ? [name, "PyRIT - AI red teaming"] : [name];
    assert.ok(source(`${consumer}.md`).includes(`workflows: [${expected.map((value) => `"${value}"`).join(", ")}]`));
    const downstream = section(source(`${consumer}.lock.yml`), "on")
      .match(/^    workflows:\n((?:      - .+\n?)+)/m);
    assert.ok(downstream, consumer);
    assert.deepEqual([...downstream[1].matchAll(/^      - "?([^"\n]+)"?$/gm)].map(([, value]) => value),
      expected);
  }
  assert.equal(workflowName(source("official-source-collection.yml")), collectorName);
  assert.equal(collectorPath, ".github/workflows/official-source-collection.yml");
});

test("deployment remains manual with separate provision, deploy and reviewed verification operations", () => {
  const deploy = source("azure-pilot.yml");
  const triggers = section(deploy, "on");
  assert.match(triggers, /^on:\n  workflow_dispatch:/);
  assert.doesNotMatch(triggers, /^  (?:push|pull_request|schedule|workflow_run):/m);
  assert.ok(triggers.includes("options: [provision, deploy, verify]"));
  assert.match(triggers, /live_checks:\n        type: boolean\n        default: false/);
  assert.ok(deploy.includes("if: inputs.operation == 'verify'"));
  assert.ok(deploy.includes("if: inputs.operation == 'provision'"));
  assert.ok(deploy.includes("if: inputs.operation == 'deploy'"));
  assert.ok(deploy.includes("node scripts/validate-staging-provision.mjs"));
  assert.ok(deploy.includes("uses: ./.github/workflows/ci-pyrit.yml"));
  assert.ok(deploy.includes("uses: ./.github/workflows/pyrit-ai-red-teaming.yml"));
  assert.ok(deploy.includes("if: needs.red-team.result == 'success' && needs.red-team.outputs.qualified == 'true'"));
  assert.ok(deploy.includes("node scripts/pyrit-release.mjs promote"));
  assert.doesNotMatch(deploy, /run: azd deploy|Close the actual Front Door endpoint/);
  assert.ok(deploy.includes('if [ "$AZURE_LIVE_EVALUATION_APPROVED" != "1" ]; then'));
  assert.equal([...deploy.matchAll(/^    environment: pilot$/gm)].length, 2);
  assert.ok(deploy.includes("name: deployment-marker"));
});

test("Foundry Evals is a protected, independent manual workflow with complete scoring", () => {
  const foundry = source("foundry-evals.yml");
  assert.equal(section(foundry, "on"), "on:\n  workflow_dispatch:");
  assert.equal(section(foundry, "permissions"), "permissions:\n  contents: read\n  id-token: write");
  assert.equal(section(foundry, "concurrency"),
    "concurrency:\n  group: foundry-evals\n  cancel-in-progress: false");
  assert.ok(foundry.includes("environment: pilot"));
  assert.ok(foundry.includes("timeout-minutes: 40"));
  for (const value of [
    'node-version: "24"',
    'python-version: "3.14"',
    "python -m pip install -r apps/api/requirements.lock -e apps/api",
    '[ "$AZURE_LIVE_EVALUATION_APPROVED" != "1" ]',
    '[ "$AZURE_FOUNDRY_EVALUATION_APPROVED" != "1" ]',
    'for key in AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_SUBSCRIPTION_ID AZURE_ENV_NAME AZURE_LOCATION FOUNDRY_EVALUATION_MODEL_DEPLOYMENT;',
    '[ -z "${!key}" ]',
    "uses: azure/login@v2",
    "--federated-credential-provider github",
    "azd env refresh --no-prompt",
    'azd env set AZURE_SUBSCRIPTION_ID "$AZURE_SUBSCRIPTION_ID"',
    'azd env set AZURE_LOCATION "$AZURE_LOCATION"',
    '--candidate-sha "$GITHUB_SHA"',
    '--resource-group "$(azd env get-value AZURE_RESOURCE_GROUP)"',
    '--app-name "$(azd env get-value AZURE_API_APP_NAME)"',
    "--execute --approved --storage-approved",
  ]) assert.ok(foundry.includes(value), value);
  const approval = foundry.indexOf('[ "$AZURE_LIVE_EVALUATION_APPROVED" != "1" ]');
  const login = foundry.indexOf("uses: azure/login@v2");
  const evaluation = foundry.indexOf("python -m bc_api.foundry_evaluation");
  assert.ok(approval < login && login < evaluation);
  assert.equal(foundry.split("python -m bc_api.foundry_evaluation").length - 1, 1);
  assert.ok(foundry.includes("if: always() && (steps.foundry_evaluation.outcome == 'success' || steps.foundry_evaluation.outcome == 'failure')"));
  assert.match(foundry, /name: foundry-evaluation\n          path: \$\{\{ runner\.temp \}\}\/foundry-evaluation\.json/);
  assert.ok(foundry.includes("if-no-files-found: error"));
  assert.ok(foundry.includes("retention-days: 7"));
  assert.doesNotMatch(foundry,
    /azd (?:provision|deploy|up)\b|azure-preflight|deployment-marker|AZURE_(?:PROVISIONING_APPROVED|DEPLOYMENT_REVIEWED)|continue-on-error|--case/);
  assert.doesNotMatch(foundry, /path:.*synthetic|workflow_call|workflow_run|needs:|azure-pilot\.yml|gh workflow run/);
});

test("app deployment stays independent of Foundry Evals", () => {
  const deploy = source("azure-pilot.yml");
  assert.ok(deploy.includes("node scripts/azure-preflight.mjs --operation=provision"));
  assert.ok(deploy.includes("run: azd provision --no-prompt"));
  assert.doesNotMatch(deploy,
    /foundry_evaluation|foundry-evals\.yml|foundry-evaluation\.json|FOUNDRY_EVALUATION_MODEL_DEPLOYMENT|AZURE_FOUNDRY_EVALUATION_APPROVED|setup-python|pip install|inputs\.operation == 'evaluate'/);
  assert.doesNotMatch(section(deploy, "on"), /workflow_call|workflow_run/);
  assert.doesNotMatch(deploy, /gh workflow run/);
  assert.equal(section(deploy, "concurrency"),
    "concurrency:\n  group: azure-pilot\n  cancel-in-progress: false");
});

test("post-deploy live QA still rejects provision-only and verification-only runs", () => {
  const live = source("live-conversation-regression.md");
  for (const gate of [
    '[[ "$QA_LIVE_ENABLED" == "true" ]]',
    '[[ "$UPSTREAM_CONCLUSION" == "success" ]]',
    '[[ "$(jq -r .operation <<<"$marker")" == "deploy" ]]',
    '[[ "$(jq -r .repository <<<"$marker")" == "$GITHUB_REPOSITORY" ]]',
    '[[ "$(jq -r .runId <<<"$marker")" == "$UPSTREAM_RUN_ID" ]]',
    '[[ "$(jq -r .sha <<<"$marker")" == "$UPSTREAM_SHA" ]]',
  ]) assert.ok(live.includes(gate), gate);
});

test("source collection keeps its serialized state and manual initialization contracts", () => {
  const collection = source("official-source-collection.yml");
  const triggers = section(collection, "on");
  assert.ok(triggers.includes('cron: "23 13 * * *"'));
  assert.match(triggers, /initialize:[\s\S]*default: false/);
  assert.doesNotMatch(triggers, /^  (?:push|pull_request):/m);
  assert.equal(section(collection, "concurrency"),
    "concurrency:\n  group: official-source-collection\n  cancel-in-progress: false");
  for (const contract of [
    "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
    "node scripts/agentic-workflows.mjs restore-source-state",
    "node scripts/agentic-workflows.mjs finalize-source-state",
    "name: official-source-state",
    "name: official-source-report",
    "retention-days: 90",
  ]) assert.ok(collection.includes(contract), contract);
});
