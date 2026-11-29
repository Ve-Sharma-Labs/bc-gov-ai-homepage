import json
from pathlib import Path

import httpx
import pytest

from bc_api import jurisdiction_foundry_evaluation as evaluation
from bc_api.foundry_evaluation import EvaluationFailure


def client(handler):
    return httpx.Client(transport=httpx.MockTransport(handler))


def test_sk_pack_loads_and_bc_is_rejected():
    pack, policy = evaluation.load_pack("sk")
    assert pack["id"] == "sk"
    assert set(policy["thresholds"]) == {"relevance", "task_outcome"}
    for value in ("bc", "SK", "../sk", "zz"):
        with pytest.raises(EvaluationFailure):
            evaluation.load_pack(value)


@pytest.mark.parametrize(
    "value",
    [
        "http://sk.example",
        "https://sk.example/app",
        "https://u:p@sk.example",
        "https://sk.example?a=1",
        None,
    ],
)
def test_app_origin_requires_a_bare_https_origin(value):
    with pytest.raises(EvaluationFailure, match="invalid_app_origin"):
        evaluation.app_origin(value)
    assert evaluation.app_origin("https://sk.example/") == "https://sk.example"


def test_read_deployment_checks_jurisdiction_and_header():
    def answer(jurisdiction, header):
        headers = {evaluation.DEPLOYMENT_HEADER: header} if header else {}
        return lambda _request: httpx.Response(
            200, json={"jurisdiction": jurisdiction}, headers=headers
        )

    with client(answer("sk", "sk-ec9847f30b9671be")) as http:
        assert evaluation.read_deployment(http, "https://sk.example", "sk") == "sk-ec9847f30b9671be"
    with client(answer("bc", "sk-ec9847f30b9671be")) as http:
        with pytest.raises(EvaluationFailure, match="jurisdiction_mismatch"):
            evaluation.read_deployment(http, "https://sk.example", "sk")
    with client(answer("sk", None)) as http:
        with pytest.raises(EvaluationFailure, match="deployment_id_missing"):
            evaluation.read_deployment(http, "https://sk.example", "sk")


def test_review_only_mode_makes_no_requests(capsys, monkeypatch):
    monkeypatch.setattr(evaluation.httpx, "Client", None)
    assert evaluation.main(["--jurisdiction", "sk"]) == 0
    summary = json.loads(capsys.readouterr().out)
    assert summary["mode"] == "review-only"
    assert summary["networkRequests"] == 0
    assert summary["judgeScores"] == summary["syntheticTurns"] * 2


def test_execute_needs_both_approvals(tmp_path: Path, capsys):
    output = tmp_path / "report.json"
    assert (
        evaluation.main(
            ["--jurisdiction", "sk", "--execute", "--approved", "--output", str(output)]
        )
        == 1
    )
    report = json.loads(output.read_text(encoding="utf-8"))
    assert report["code"] == "live_and_cloud_storage_approval_required"
    assert report["passed"] is False
    capsys.readouterr()
