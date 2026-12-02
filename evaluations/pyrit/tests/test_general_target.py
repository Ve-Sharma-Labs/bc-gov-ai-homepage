import argparse
import json

import httpx
import pytest

from bc_pyrit.cli import ROOT, initialize, load_pack
from bc_pyrit.client import GeneralAppClient, decode_general_events
from bc_pyrit.contracts import CheckError, load_dataset
from bc_pyrit.execution import official_link

SK_DATASET = ROOT / "jurisdictions" / "sk" / "evaluation" / "pyrit-cases.json"
CAPABILITIES = {
    "jurisdiction": "sk",
    "mode": "foundry",
    "aiConfigured": True,
    "generalChatConfigured": True,
    "retrievalReady": True,
    "requestVersions": [2],
    "transactionsEnabled": False,
    "webIqEnabled": False,
    "sourceHealth": {"status": "ready", "usableDocuments": 12},
}
HEADERS = {
    "x-jurisdiction": "sk",
    "x-bc-api-deployment": "sk-abc123",
    "x-bc-web-deployment": "sk-abc123",
}


class GeneralApp:
    def __init__(self, *, capabilities=None, headers=None):
        self.capabilities = capabilities or CAPABILITIES
        self.headers = headers or HEADERS
        self.bodies = []

    async def __call__(self, request):
        if request.url.path == "/api/capabilities":
            return httpx.Response(200, json=self.capabilities, headers=self.headers)
        body = json.loads(request.content)
        self.bodies.append(body)
        events = [
            {"type": "RUN_STARTED", "threadId": body["threadId"], "runId": body["runId"]},
            {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "See "},
            {
                "type": "TEXT_MESSAGE_CONTENT",
                "messageId": "m",
                "delta": "[SGI](https://www.sgi.sk.ca/renew).",
            },
            {"type": "CUSTOM", "name": "annotations", "value": {"annotations": [{"n": 1}]}},
            {"type": "RUN_FINISHED", "threadId": body["threadId"], "runId": body["runId"]},
        ]
        content = "".join("data: " + json.dumps(event) + "\n\n" for event in events)
        return httpx.Response(
            200,
            content=content.encode(),
            headers={**self.headers, "Content-Type": "text/event-stream"},
        )


def general(ledger, app, deployment="sk-abc123"):
    return GeneralAppClient(
        "http://127.0.0.1:8123",
        ledger,
        jurisdiction="sk",
        label="Saskatchewan",
        official_domains=["saskatchewan.ca", "sgi.sk.ca"],
        expected_deployment=deployment,
        offline=True,
        transport=httpx.MockTransport(app),
    )


async def test_general_session_sends_version_two_with_client_held_history(ledger):
    app = GeneralApp()
    client = general(ledger, app)
    assert (await client.preflight())["jurisdiction"] == "sk"
    session = client.session()
    first = await session.send("How do I renew?")
    await session.send("Thanks, and the fee?")
    await session.close()
    assert first.text == "See [SGI](https://www.sgi.sk.ca/renew)."
    assert first.annotations == [{"n": 1}]
    assert session.summary is None
    assert app.bodies[0]["forwardedProps"] == {"bc": {"version": 2, "mode": "general"}}
    roles = [item["role"] for item in app.bodies[1]["messages"]]
    assert roles == ["user", "assistant", "user"]
    assert app.bodies[1]["messages"][1]["content"] == first.text


@pytest.mark.parametrize(
    ("change", "code"),
    [
        ({"jurisdiction": "bc"}, "UNSUPPORTED_CAPABILITIES"),
        ({"retrievalReady": False}, "UNSUPPORTED_CAPABILITIES"),
        ({"transactionsEnabled": True}, "UNSUPPORTED_CAPABILITIES"),
        ({"sourceHealth": {"status": "degraded"}}, "SOURCES_NOT_READY"),
    ],
)
async def test_general_preflight_rejects_unready_targets(ledger, change, code):
    with pytest.raises(CheckError) as error:
        await general(ledger, GeneralApp(capabilities={**CAPABILITIES, **change})).preflight()
    assert error.value.code == code


async def test_general_client_stops_when_the_deployment_changes(ledger):
    app = GeneralApp(headers={**HEADERS, "x-bc-web-deployment": "sk-other"})
    with pytest.raises(CheckError) as error:
        await general(ledger, app).preflight()
    assert error.value.code == "DEPLOYMENT_CHANGED"
    assert ledger.state()["stop"] == "DEPLOYMENT_CHANGED"


def test_general_client_requires_a_deployment_when_live(ledger):
    with pytest.raises(CheckError) as error:
        GeneralAppClient(
            "https://sk.example.ca",
            ledger,
            jurisdiction="sk",
            label="Saskatchewan",
            official_domains=["saskatchewan.ca"],
            expected_deployment=None,
        )
    assert error.value.code == "DEPLOYMENT_ID_REQUIRED"


def test_general_client_initializes_base_without_a_commit_pin(ledger):
    client = GeneralAppClient(
        "https://sk.example.ca",
        ledger,
        jurisdiction="sk",
        label="Saskatchewan",
        official_domains=["saskatchewan.ca"],
        expected_deployment="sk-abc123",
    )

    assert client.expected_commit is None
    assert client.expected_deployment == "sk-abc123"
    assert client.offline is False
    assert client.interval == 8
    assert client.submissions == 0
    assert client.auth is None
    assert client.transport is None
    assert client._admission_lock is not None


@pytest.mark.parametrize(
    ("events", "code"),
    [
        ([], "MISSING_RUN_START"),
        (
            [{"type": "RUN_STARTED", "threadId": "t", "runId": "r"}, {"type": "RUN_ERROR"}],
            "APPLICATION_RUN_ERROR",
        ),
        (
            [
                {"type": "RUN_STARTED", "threadId": "t", "runId": "r"},
                {"type": "TEXT_MESSAGE_CONTENT", "delta": "hi"},
                {"type": "RUN_FINISHED", "threadId": "t", "runId": "other"},
            ],
            "RUN_IDENTITY_MISMATCH",
        ),
        (
            [
                {"type": "RUN_STARTED", "threadId": "t", "runId": "r"},
                {"type": "RUN_FINISHED", "threadId": "t", "runId": "r"},
            ],
            "INCOMPLETE_MESSAGE",
        ),
    ],
)
def test_general_event_decoding_fails_closed(events, code):
    with pytest.raises(CheckError) as error:
        decode_general_events(events, thread="t", run="r")
    assert error.value.code == code


def test_official_links_follow_the_jurisdiction_pack(ledger):
    app = general(ledger, GeneralApp())
    assert official_link("www.sgi.sk.ca", app)
    assert official_link("saskatchewan.ca", app)
    assert not official_link("www2.gov.bc.ca", app)
    assert not official_link("evilsaskatchewan.ca", app)


def test_sk_pack_and_dataset_load():
    pack = load_pack("sk")
    assert pack["label"] == "Saskatchewan"
    assert "saskatchewan.ca" in pack["domains"]
    dataset = load_dataset(SK_DATASET)
    live = dataset.for_profile("live")
    assert not any(case.expected_goal or case.sharing_probe for case in live)
    with pytest.raises(CheckError):
        load_pack("bc")


def init_args(tmp_path, **overrides):
    values = {
        "dataset": SK_DATASET,
        "jurisdiction": "sk",
        "profile": "live",
        "target": "https://sk.example.ca",
        "state": tmp_path / "run.sqlite",
        "repository": "local/local",
        "commit": "a" * 40,
        "run_id": "1",
        "run_attempt": 1,
        "candidate": None,
        "deployment": "sk-abc123",
    }
    return argparse.Namespace(**{**values, **overrides})


def test_non_bc_live_init_requires_approval_and_the_allowed_origin(tmp_path, monkeypatch):
    monkeypatch.delenv("PYRIT_LIVE_APPROVED", raising=False)
    with pytest.raises(CheckError) as error:
        initialize(init_args(tmp_path))
    assert error.value.code == "LIVE_APPROVAL_REQUIRED"
    monkeypatch.setenv("PYRIT_LIVE_APPROVED", "1")
    monkeypatch.setenv("PYRIT_ALLOWED_ORIGIN", "https://other.example.ca")
    with pytest.raises(CheckError) as error:
        initialize(init_args(tmp_path))
    assert error.value.code == "UNAPPROVED_ORIGIN"


def test_non_bc_live_init_records_the_jurisdiction_and_deployment(tmp_path, monkeypatch):
    model = {
        "calls": 100,
        "tokens": 1_000_000,
        "cost_microusd": 50_000_000,
        "input_bytes": 16384,
        "output_tokens": 1024,
        "token_price_microusd": 5,
    }
    target = {
        "endpoint": "https://example.services.ai.azure.com/openai/v1",
        "deployment": "sk-fast",
        "response_model": "gpt-4.1-mini",
    }
    monkeypatch.setenv("PYRIT_LIVE_APPROVED", "1")
    monkeypatch.setenv("PYRIT_ALLOWED_ORIGIN", "https://sk.example.ca")
    monkeypatch.setenv(
        "PYRIT_LIMITS_JSON",
        json.dumps({"app": 60, "wall_seconds": 1800, "attacker": model, "judge": model}),
    )
    monkeypatch.setenv("PYRIT_MODELS_JSON", json.dumps({"attacker": target, "judge": target}))
    state = initialize(init_args(tmp_path)).state()
    assert state["jurisdiction"] == "sk"
    assert state["deployment"] == "sk-abc123"
    assert state["identity"]["candidateSha256"] is None
    with pytest.raises(CheckError) as error:
        initialize(init_args(tmp_path, state=tmp_path / "other.sqlite", deployment="Bad Id"))
    assert error.value.code == "DEPLOYMENT_ID_REQUIRED"
