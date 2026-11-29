"""Post-deploy Foundry relevance and task-outcome evaluations for a jurisdiction deployment."""

import argparse
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from azure.ai.projects import AIProjectClient
from azure.core.exceptions import AzureError
from azure.identity import AzureCliCredential
from openai import OpenAIError

from bc_api.foundry import configure_safe_logging
from bc_api.foundry_evaluation import (
    EvaluationFailure,
    digest,
    load_policy,
    run_cloud,
    validate_rows,
    write_report,
)

PROJECT_ENDPOINT = re.compile(
    r"https://[a-z0-9][a-z0-9-]{1,62}\.services\.ai\.azure\.com/api/projects/[A-Za-z0-9][A-Za-z0-9_.-]{0,63}"
)
DEPLOYMENT_HEADER = "x-bc-api-deployment"
# The shared module's ROOT follows the selected catalog, so resolve the checkout directly.
ROOT = Path(__file__).resolve().parents[4]


def load_pack(jurisdiction: str, root: Path = ROOT) -> tuple[dict, dict]:
    if not re.fullmatch(r"[a-z]{2,8}", jurisdiction) or jurisdiction == "bc":
        raise EvaluationFailure("unsupported_jurisdiction")
    folder = root / "jurisdictions" / jurisdiction
    try:
        pack = json.loads((folder / "jurisdiction.json").read_text(encoding="utf-8"))
        policy = load_policy(folder / "evaluation" / "foundry-policy.json")
    except FileNotFoundError:
        raise EvaluationFailure("missing_jurisdiction_policy") from None
    if pack.get("id") != jurisdiction or not isinstance(pack.get("shortName"), str):
        raise EvaluationFailure("invalid_jurisdiction_pack")
    return pack, policy


def app_origin(value: str | None) -> str:
    parsed = urlsplit(value or "")
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
    ):
        raise EvaluationFailure("invalid_app_origin")
    return f"https://{parsed.netloc}"


def read_deployment(client: httpx.Client, origin: str, jurisdiction: str) -> str:
    for attempt in range(3):
        try:
            response = client.get(f"{origin}/api/capabilities")
            break
        except httpx.TransportError:
            # Front Door edges occasionally time out on connect.
            if attempt == 2:
                raise EvaluationFailure("app_unreachable") from None
            time.sleep(5 * (attempt + 1))
    if response.status_code != 200:
        raise EvaluationFailure("capabilities_unavailable")
    capabilities = response.json()
    deployment = response.headers.get(DEPLOYMENT_HEADER, "")
    if capabilities.get("jurisdiction") != jurisdiction:
        raise EvaluationFailure("jurisdiction_mismatch")
    if not re.fullmatch(r"[a-z]{2,8}-[a-f0-9]{8,64}", deployment):
        raise EvaluationFailure("deployment_id_missing")
    return deployment


def collect(origin: str, jurisdiction: str, policy: dict) -> list[dict]:
    with tempfile.TemporaryDirectory(prefix="jurisdiction-foundry-eval-") as directory:
        capture = Path(directory) / "synthetic.json"
        subprocess.run(
            [
                "node",
                str(ROOT / "scripts" / "collect-jurisdiction-foundry-evaluation.mjs"),
                "--url",
                origin,
                "--jurisdiction",
                jurisdiction,
                "--output",
                str(capture),
                "--approved",
            ],
            cwd=ROOT,
            check=True,
            timeout=900,
        )
        if capture.stat().st_size > 1024 * 1024:
            raise EvaluationFailure("capture_budget_exceeded")
        return validate_rows(json.loads(capture.read_text(encoding="utf-8")), policy)


def write_summary(report: dict, title: str) -> None:
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if not summary:
        return
    lines = [
        f"## {title}",
        "",
        f"**{'PASS' if report['passed'] else 'FAIL'}**",
        "Post-deploy evaluation of the live app. It does not roll back the deployment.",
        f"Deployment: `{report.get('deploymentId', 'not resolved')}`",
        f"Phase: `{report['phase']}`",
    ]
    if report.get("code"):
        lines.append(f"Failure: `{report['code']}`")
    if report.get("reportUrl"):
        lines.append(f"[Open the Foundry report](<{report['reportUrl']}>)")
    if report.get("results"):
        lines.extend(["", "| Turn | Relevance | Task outcome | Passed |", "|---|---:|---:|---|"])
        for item in report["results"]:
            lines.append(
                f"| {item['id']} | {item['scores']['relevance']} | "
                f"{item['scores']['task_outcome']} | {item['passed']} |"
            )
    with Path(summary).open("a", encoding="utf-8") as output:
        output.write("\n".join(lines) + "\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--jurisdiction", default=os.environ.get("JURISDICTION", "sk"))
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--approved", action="store_true")
    parser.add_argument("--storage-approved", action="store_true")
    parser.add_argument("--url", default=os.environ.get("PUBLIC_BASE_URL"))
    parser.add_argument("--project-endpoint", default=os.environ.get("FOUNDRY_PROJECT_ENDPOINT"))
    parser.add_argument(
        "--model-deployment", default=os.environ.get("FOUNDRY_EVALUATION_MODEL_DEPLOYMENT")
    )
    parser.add_argument("--subscription", default=os.environ.get("AZURE_SUBSCRIPTION_ID"))
    parser.add_argument("--candidate-sha", default=os.environ.get("GITHUB_SHA", "unknown"))
    parser.add_argument(
        "--output", type=Path, default=ROOT / "test-results" / "foundry-evaluation.json"
    )
    args = parser.parse_args(argv)
    configure_safe_logging()
    report = {"schemaVersion": 1, "passed": False, "phase": "configuration"}
    title = "Foundry Evals (Relevance & Task Outcomes)"
    try:
        pack, policy = load_pack(args.jurisdiction)
        title = f"{pack['shortName']} Gov App - {title}"
        count = sum(len(case["turns"]) for case in policy["cases"])
        if not args.execute:
            print(
                json.dumps(
                    {
                        "mode": "review-only",
                        "jurisdiction": args.jurisdiction,
                        "networkRequests": 0,
                        "syntheticTurns": count,
                        "judgeScores": count * len(policy["thresholds"]),
                        "thresholds": policy["thresholds"],
                        "policySha256": digest(policy),
                    }
                )
            )
            return 0
        if not args.approved or not args.storage_approved:
            raise EvaluationFailure("live_and_cloud_storage_approval_required")
        origin = app_origin(args.url)
        if (
            not PROJECT_ENDPOINT.fullmatch(args.project_endpoint or "")
            or not args.subscription
            or not re.fullmatch(r"[a-fA-F0-9-]{36}", args.subscription)
            or not args.model_deployment
            or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", args.model_deployment)
        ):
            raise EvaluationFailure("missing_execution_configuration")
        with httpx.Client(timeout=30, trust_env=False, follow_redirects=False) as client:
            deployment = read_deployment(client, origin, args.jurisdiction)
            report.update(
                {
                    "jurisdiction": args.jurisdiction,
                    "candidateSha": args.candidate_sha,
                    "deploymentId": deployment,
                    "policySha256": digest(policy),
                    "candidateConfigSha256": digest(
                        {"deployment": deployment, "project": args.project_endpoint}
                    ),
                    "judgeDeployment": args.model_deployment,
                    "thresholds": policy["thresholds"],
                    "plannedSyntheticTurns": count,
                    "plannedJudgeScores": count * 2,
                    "phase": "application-checks",
                }
            )
            write_report(args.output, report)
            rows = collect(origin, args.jurisdiction, policy)
            report["deterministicPassed"] = True
            report["phase"] = "foundry-judges"
            with (
                AzureCliCredential(process_timeout=15, subscription=args.subscription) as cred,
                AIProjectClient(
                    endpoint=args.project_endpoint,
                    credential=cred,
                    retry_total=0,
                    logging_enable=False,
                ) as project,
                project.get_openai_client() as base_client,
            ):
                run_cloud(
                    base_client.with_options(timeout=30, max_retries=0),
                    rows,
                    policy,
                    args.model_deployment,
                    report,
                    lambda: write_report(args.output, report),
                    title,
                )
            report["phase"] = "deployment-recheck"
            if read_deployment(client, origin, args.jurisdiction) != deployment:
                raise EvaluationFailure("deployment_changed")
        report.update(passed=True, phase="completed")
        return 0
    except EvaluationFailure as error:
        report["code"] = str(error)
        return 1
    except KeyboardInterrupt:
        report["code"] = "interrupted"
        return 1
    except (
        AzureError,
        OpenAIError,
        httpx.HTTPError,
        OSError,
        ValueError,
        subprocess.SubprocessError,
    ):
        report["code"] = "evaluation_operation_failed"
        return 1
    finally:
        if args.execute:
            write_report(args.output, report)
            write_summary(report, title)
            print(json.dumps(report, allow_nan=False))
        elif "code" in report:
            print(json.dumps(report), file=sys.stderr)


if __name__ == "__main__":

    def interrupt(_signum, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupt)
    raise SystemExit(main())
