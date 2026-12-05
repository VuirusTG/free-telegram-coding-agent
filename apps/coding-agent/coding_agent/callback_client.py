"""HMAC-signed callback client for reporting task state to Cloudflare Worker."""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from typing import Any

import httpx

from .security import SecretMasker


class CallbackClient:
    """Sends authenticated status updates from GitHub Actions to Cloudflare Worker."""

    def __init__(
        self,
        worker_base_url: str,
        callback_secret: str,
        masker: SecretMasker,
        http_client: httpx.Client | None = None,
    ) -> None:
        self.worker_base_url = worker_base_url.strip().rstrip("/")
        self.callback_secret = callback_secret.strip()
        self.masker = masker
        self._client = http_client or httpx.Client(timeout=15.0)
        self._owns_client = http_client is None

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    @property
    def enabled(self) -> bool:
        return bool(self.worker_base_url and self.callback_secret)

    def sign(self, timestamp: str, raw_body: str) -> str:
        msg = f"{timestamp}.{raw_body}".encode("utf-8")
        return hmac.new(self.callback_secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()

    def _post(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        if not self.enabled:
            return {"ok": True, "skipped": True}

        raw_body = json.dumps(payload, ensure_ascii=False)
        url = f"{self.worker_base_url}{path}"

        for attempt in range(3):
            ts = str(int(time.time()))
            sig = self.sign(ts, raw_body)
            try:
                resp = self._client.post(
                    url,
                    content=raw_body.encode("utf-8"),
                    headers={
                        "Content-Type": "application/json",
                        "X-Agent-Timestamp": ts,
                        "X-Agent-Signature": sig,
                    },
                )
                if resp.status_code < 300:
                    return resp.json()
                if resp.status_code >= 500 and attempt < 2:
                    time.sleep(0.5 * (attempt + 1))
                    continue
                return {"ok": False, "status_code": resp.status_code, "body": self.masker.mask(resp.text)}
            except httpx.HTTPError as exc:
                if attempt < 2:
                    time.sleep(0.5 * (attempt + 1))
                    continue
                return {"ok": False, "error": self.masker.mask(str(exc))}
        return {"ok": False, "error": "Callback exhausted retries"}

    def register_run(self, task_id: str, github_run_id: str, github_run_url: str = "") -> dict[str, Any]:
        return self._post(
            "/internal/agent/register-run",
            {
                "task_id": task_id,
                "github_run_id": github_run_id,
                "github_run_url": github_run_url,
            },
        )

    def is_cancelled(self, task_id: str) -> bool:
        res = self._post("/internal/agent/task-status", {"task_id": task_id})
        return res.get("status") == "CANCELLED"

    def fetch_runtime_config(self, task_id: str) -> dict[str, Any]:
        if not self.enabled:
            return {}
        res = self._post("/internal/agent/runtime-config", {"task_id": task_id})
        return res if res.get("ok") else {}

    def send_progress(
        self,
        *,
        task_id: str,
        state: str,
        message: str,
        event_type: str = "STATE_CHANGE",
        branch_name: str | None = None,
        fix_iterations: int | None = None,
        llm_requests_delta: int = 0,
        notify_user: bool = False,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "task_id": task_id,
            "state": state,
            "message": self.masker.mask(message),
            "event_type": event_type,
            "llm_requests_delta": llm_requests_delta,
            "notify_user": notify_user,
        }
        if branch_name:
            payload["branch_name"] = branch_name
        if fix_iterations is not None:
            payload["fix_iterations"] = fix_iterations
        return self._post("/internal/agent/progress", payload)

    def send_complete(
        self,
        *,
        task_id: str,
        status: str,
        summary: str = "",
        error_message: str = "",
        branch_name: str | None = None,
        pr_url: str | None = None,
        pr_number: int | None = None,
        fix_iterations: int = 0,
        llm_requests_delta: int = 0,
        duration_sec: int = 0,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "task_id": task_id,
            "status": status,
            "summary": self.masker.mask(summary),
            "error_message": self.masker.mask(error_message),
            "fix_iterations": fix_iterations,
            "llm_requests_delta": llm_requests_delta,
            "duration_sec": duration_sec,
        }
        if branch_name:
            payload["branch_name"] = branch_name
        if pr_url:
            payload["pr_url"] = pr_url
        if pr_number is not None:
            payload["pr_number"] = pr_number
        return self._post("/internal/agent/complete", payload)
