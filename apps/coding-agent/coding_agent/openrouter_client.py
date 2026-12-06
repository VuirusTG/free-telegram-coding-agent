"""OpenRouter OpenAI-compatible API client with strict free-tier resilience."""

from __future__ import annotations

import json
import random
import time
from dataclasses import dataclass
from typing import Any, Callable

import httpx

from .security import SecretMasker


class QuotaExhaustedError(RuntimeError):
    """Raised when free-tier daily quota or local LLM request budget is exhausted."""


class ModelUnavailableError(RuntimeError):
    """Raised when the configured free model is unavailable (no paid fallback)."""


class ModelTransientError(RuntimeError):
    """Raised when transient 5xx/timeout/429 errors persist after bounded retries."""


class MalformedModelResponseError(RuntimeError):
    """Raised when the model returns empty or unparseable tool/JSON output."""


@dataclass(frozen=True)
class ToolCall:
    id: str
    name: str
    arguments: dict[str, Any]


@dataclass(frozen=True)
class ModelTurnResult:
    content: str
    tool_calls: list[ToolCall]
    raw_message: dict[str, Any]


class OpenRouterClient:
    """Resilient client for OpenRouter free models with bounded exponential backoff."""

    def __init__(
        self,
        *,
        api_key: str,
        model_id: str,
        base_url: str = "https://openrouter.ai/api/v1",
        timeout_sec: int = 60,
        max_calls_per_task: int = 20,
        max_http_retries: int = 3,
        masker: SecretMasker | None = None,
        http_client: httpx.Client | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self.api_key = api_key.strip()
        self.model_id = model_id.strip() or "openrouter/free"
        self.base_url = base_url.strip().rstrip("/")
        self.timeout_sec = timeout_sec
        self.max_calls_per_task = max_calls_per_task
        self.max_http_retries = max_http_retries
        self.masker = masker or SecretMasker()
        self._client = http_client or httpx.Client(timeout=float(timeout_sec))
        self._owns_client = http_client is None
        self._sleep = sleep_fn
        self.requests_made = 0

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def _is_daily_quota_429(self, resp: httpx.Response) -> bool:
        remaining = resp.headers.get("X-RateLimit-Remaining", "").strip()
        body_lower = resp.text.lower()
        if remaining == "0" and ("day" in body_lower or "daily" in body_lower or "free-models-per-day" in body_lower):
            return True
        quota_markers = (
            "free-models-per-day",
            "daily limit",
            "per-day limit",
            "insufficient credits",
            "negative balance",
            "credits exhausted",
        )
        return any(m in body_lower for m in quota_markers)

    def chat_completion(
        self,
        *,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        temperature: float = 0.2,
    ) -> ModelTurnResult:
        if not self.api_key:
            raise ModelUnavailableError("Не настроен OPENROUTER_API_KEY.")
        if self.requests_made >= self.max_calls_per_task:
            raise QuotaExhaustedError(
                f"Достигнут лимит запросов к модели на одну задачу ({self.requests_made}/{self.max_calls_per_task})."
            )

        url = f"{self.base_url}/chat/completions"
        payload: dict[str, Any] = {
            "model": self.model_id,
            "messages": messages,
            "temperature": temperature,
        }
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"

        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        if "openrouter.ai" in self.base_url:
            headers["HTTP-Referer"] = "https://github.com/free-telegram-coding-agent"
            headers["X-Title"] = "Free Telegram Coding Agent"

        last_err = ""
        for attempt in range(self.max_http_retries + 1):
            try:
                self.requests_made += 1
                resp = self._client.post(url, json=payload, headers=headers)
            except httpx.TimeoutException as exc:
                last_err = f"Тайм-аут запроса к OpenRouter: {exc}"
                if attempt < self.max_http_retries:
                    self._sleep(min(2.0 ** attempt + random.uniform(0.1, 0.5), 10.0))
                    continue
                raise ModelTransientError(last_err) from exc
            except httpx.HTTPError as exc:
                last_err = f"Сетевая ошибка OpenRouter: {self.masker.mask(str(exc))}"
                if attempt < self.max_http_retries:
                    self._sleep(min(2.0 ** attempt + random.uniform(0.1, 0.5), 10.0))
                    continue
                raise ModelTransientError(last_err) from exc

            if resp.status_code == 200:
                return self._parse_response(resp)

            body_safe = self.masker.mask(resp.text)[:500]
            if resp.status_code == 429:
                if self._is_daily_quota_429(resp):
                    raise QuotaExhaustedError(f"Исчерпана бесплатная суточная квота OpenRouter: {body_safe}")
                if attempt < self.max_http_retries:
                    retry_after = resp.headers.get("Retry-After", "").strip()
                    wait = float(retry_after) if retry_after.isdigit() else (2.0 ** attempt + random.uniform(0.2, 0.8))
                    self._sleep(min(wait, 12.0))
                    continue
                raise QuotaExhaustedError(f"Превышен лимит запросов OpenRouter (HTTP 429): {body_safe}")

            if resp.status_code in (402, 403):
                raise QuotaExhaustedError(f"Ограничение доступа или квоты OpenRouter (HTTP {resp.status_code}): {body_safe}")

            if resp.status_code == 404:
                raise ModelUnavailableError(f"Модель {self.model_id} недоступна (HTTP 404): {body_safe}")

            if resp.status_code >= 500:
                last_err = f"Ошибка провайдера OpenRouter (HTTP {resp.status_code}): {body_safe}"
                if attempt < self.max_http_retries:
                    self._sleep(min(2.0 ** attempt + random.uniform(0.1, 0.6), 12.0))
                    continue
                if resp.status_code == 503:
                    raise ModelUnavailableError(last_err)
                raise ModelTransientError(last_err)

            raise ModelTransientError(f"Неожиданный ответ OpenRouter (HTTP {resp.status_code}): {body_safe}")

        raise ModelTransientError(last_err or "Не удалось получить ответ от OpenRouter.")

    def _parse_response(self, resp: httpx.Response) -> ModelTurnResult:
        try:
            data = resp.json()
        except ValueError as exc:
            raise MalformedModelResponseError("OpenRouter вернул некорректный JSON.") from exc

        if isinstance(data, dict) and "error" in data and data["error"]:
            err = data["error"]
            msg = self.masker.mask(str(err))
            if "not found" in msg.lower() or "unavailable" in msg.lower():
                raise ModelUnavailableError(f"Модель недоступна: {msg}")
            raise ModelTransientError(f"Ошибка API OpenRouter: {msg}")

        choices = data.get("choices") if isinstance(data, dict) else None
        if not choices or not isinstance(choices, list):
            raise MalformedModelResponseError("Модель вернула пустой список choices.")

        message = choices[0].get("message") if isinstance(choices[0], dict) else None
        if not isinstance(message, dict):
            raise MalformedModelResponseError("В ответе модели отсутствует объект message.")

        content = message.get("content") or ""
        if not isinstance(content, str):
            content = str(content)

        raw_tool_calls = message.get("tool_calls") or []
        parsed_calls: list[ToolCall] = []
        if isinstance(raw_tool_calls, list):
            for idx, tc in enumerate(raw_tool_calls):
                if not isinstance(tc, dict):
                    raise MalformedModelResponseError("Некорректная структура tool_call.")
                fn = tc.get("function") or {}
                name = fn.get("name")
                raw_args = fn.get("arguments", "{}")
                if not isinstance(name, str) or not name.strip():
                    raise MalformedModelResponseError("Отсутствует имя инструмента в tool_call.")
                if isinstance(raw_args, dict):
                    args = raw_args
                elif isinstance(raw_args, str):
                    try:
                        args = json.loads(raw_args) if raw_args.strip() else {}
                    except ValueError as exc:
                        raise MalformedModelResponseError(
                            f"Некорректный JSON в аргументах инструмента {name}: {raw_args[:200]}"
                        ) from exc
                else:
                    raise MalformedModelResponseError(f"Некорректный тип аргументов инструмента {name}.")

                if not isinstance(args, dict):
                    raise MalformedModelResponseError(f"Аргументы инструмента {name} должны быть JSON-объектом.")
                parsed_calls.append(
                    ToolCall(
                        id=str(tc.get("id") or f"call_{idx}"),
                        name=name.strip(),
                        arguments=args,
                    )
                )

        if not content.strip() and not parsed_calls:
            raise MalformedModelResponseError("Модель вернула полностью пустой ответ.")

        return ModelTurnResult(content=content, tool_calls=parsed_calls, raw_message=message)
