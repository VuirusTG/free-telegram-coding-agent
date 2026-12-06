"""Tests for OpenRouterClient: 429, 5xx, timeouts, malformed JSON, model unavailable, quota stop."""

from __future__ import annotations

import json

import httpx
import pytest

from coding_agent.openrouter_client import (
    MalformedModelResponseError,
    ModelTransientError,
    ModelUnavailableError,
    OpenRouterClient,
    QuotaExhaustedError,
)
from coding_agent.security import SecretMasker


def _make_client(handler, *, max_calls: int = 10, max_retries: int = 2) -> OpenRouterClient:
    transport = httpx.MockTransport(handler)
    http_client = httpx.Client(transport=transport)
    return OpenRouterClient(
        api_key="sk-or-v1-testkey12345678901234567890",
        model_id="openrouter/free",
        max_calls_per_task=max_calls,
        max_http_retries=max_retries,
        masker=SecretMasker(["sk-or-v1-testkey12345678901234567890"]),
        http_client=http_client,
        sleep_fn=lambda _s: None,
    )


def test_transient_5xx_retries_and_succeeds() -> None:
    attempts = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        attempts["n"] += 1
        if attempts["n"] < 3:
            return httpx.Response(502, text="Upstream bad gateway")
        return httpx.Response(
            200,
            json={"choices": [{"message": {"role": "assistant", "content": "План готов"}}]},
        )

    client = _make_client(handler, max_retries=3)
    res = client.chat_completion(messages=[{"role": "user", "content": "hi"}])
    assert res.content == "План готов"
    assert attempts["n"] == 3


def test_daily_quota_429_stops_immediately_without_exhausting_retries() -> None:
    attempts = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        attempts["n"] += 1
        return httpx.Response(
            429,
            headers={"X-RateLimit-Remaining": "0"},
            text="Rate limit exceeded: free-models-per-day limit reached",
        )

    client = _make_client(handler, max_retries=3)
    with pytest.raises(QuotaExhaustedError):
        client.chat_completion(messages=[{"role": "user", "content": "hi"}])
    assert attempts["n"] == 1


def test_rpm_429_retries_bounded_then_raises_quota() -> None:
    attempts = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        attempts["n"] += 1
        return httpx.Response(429, headers={"Retry-After": "1"}, text="Temporary upstream RPM limit")

    client = _make_client(handler, max_retries=2)
    with pytest.raises(QuotaExhaustedError):
        client.chat_completion(messages=[{"role": "user", "content": "hi"}])
    assert attempts["n"] == 3


def test_model_404_raises_unavailable_without_paid_fallback() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(404, text="Model not found")

    client = _make_client(handler)
    with pytest.raises(ModelUnavailableError):
        client.chat_completion(messages=[{"role": "user", "content": "hi"}])


def test_timeout_retries_and_raises_transient_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out")

    client = _make_client(handler, max_retries=1)
    with pytest.raises(ModelTransientError):
        client.chat_completion(messages=[{"role": "user", "content": "hi"}])


def test_empty_and_malformed_tool_json_responses() -> None:
    responses = [
        httpx.Response(200, text="not-json"),
        httpx.Response(200, json={"choices": []}),
        httpx.Response(200, json={"choices": [{"message": {"role": "assistant", "content": ""}}]}),
        httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "tool_calls": [
                                {"id": "1", "function": {"name": "read_file", "arguments": "{broken"}}
                            ],
                        }
                    }
                ]
            },
        ),
    ]
    idx = {"i": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        r = responses[idx["i"]]
        idx["i"] += 1
        return r

    client = _make_client(handler)
    for _ in range(4):
        with pytest.raises(MalformedModelResponseError):
            client.chat_completion(messages=[{"role": "user", "content": "hi"}])


def test_local_task_call_budget_enforced() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"choices": [{"message": {"role": "assistant", "content": json.dumps({"ok": True})}}]},
        )

    client = _make_client(handler, max_calls=2)
    client.chat_completion(messages=[{"role": "user", "content": "1"}])
    client.chat_completion(messages=[{"role": "user", "content": "2"}])
    with pytest.raises(QuotaExhaustedError):
        client.chat_completion(messages=[{"role": "user", "content": "3"}])


def test_custom_provider_base_url_anymodel() -> None:
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["has_referer"] = "http-referer" in {k.lower() for k in request.headers.keys()}
        return httpx.Response(
            200,
            json={"choices": [{"message": {"role": "assistant", "content": "OK from AnyModel"}}]},
        )

    client = OpenRouterClient(
        api_key="am_test_key_1234567890",
        model_id="anthropic/claude-sonnet-4",
        base_url="https://anymodel.org/v1",
        masker=SecretMasker(["am_test_key_1234567890"]),
        http_client=httpx.Client(transport=httpx.MockTransport(handler)),
    )
    res = client.chat_completion(messages=[{"role": "user", "content": "hi"}])
    assert res.content == "OK from AnyModel"
    assert seen["url"] == "https://anymodel.org/v1/chat/completions"
    assert seen["has_referer"] is False
