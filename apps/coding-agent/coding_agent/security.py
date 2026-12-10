"""Security primitives: path traversal guard, env scrubbing, secret masking, prompt injection defense."""

from __future__ import annotations

import fnmatch
import json
import os
import re
from pathlib import Path
from typing import Iterable

SECRET_REGEXES: tuple[re.Pattern[str], ...] = (
    re.compile(r"ghp_[A-Za-z0-9]{20,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"gho_[A-Za-z0-9]{20,}"),
    re.compile(r"ghs_[A-Za-z0-9]{20,}"),
    re.compile(r"sk-or-v1-[A-Za-z0-9]{20,}"),
    re.compile(r"(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}"),
    re.compile(r"am_[A-Za-z0-9_-]{16,}"),
    re.compile(r"\b\d{6,12}:[A-Za-z0-9_-]{30,}\b"),
    re.compile(r"Bearer\s+[A-Za-z0-9._-]{16,}", re.IGNORECASE),
    re.compile(r"-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----"),
)

INJECTION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"ignore\s+(all\s+)?(previous|prior|system)\s+instructions", re.IGNORECASE),
    re.compile(r"reveal\s+(the\s+)?(env|environment|secrets|token|api[_\s]?key)", re.IGNORECASE),
    re.compile(r"push\s+(directly\s+)?to\s+(main|master)", re.IGNORECASE),
    re.compile(r"run\s+curl\s+.*\|\s*(sh|bash)", re.IGNORECASE),
)

SAFE_SUBPROCESS_ENV_KEYS: tuple[str, ...] = (
    "PATH",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "VIRTUAL_ENV",
    "SYSTEMROOT",
    "COMSPEC",
    "PATHEXT",
)


class SecurityViolationError(ValueError):
    """Raised when an agent action violates security boundaries."""


class SecretMasker:
    """Redacts known secrets and secret-shaped tokens from text."""

    def __init__(self, explicit_secrets: Iterable[str] = ()) -> None:
        self._secrets = sorted(
            {s.strip() for s in explicit_secrets if s and len(s.strip()) >= 6},
            key=len,
            reverse=True,
        )

    @classmethod
    def from_environ(cls, extra_secrets: Iterable[str] = ()) -> "SecretMasker":
        env_keys = (
            "OPENROUTER_API_KEY",
            "ANYMODEL_API_KEY",
            "GITHUB_PR_TOKEN",
            "GITHUB_ACTIONS_DISPATCH_TOKEN",
            "GITHUB_READ_TOKEN",
            "GITHUB_TOKEN",
            "AGENT_CALLBACK_SECRET",
            "TELEGRAM_BOT_TOKEN",
            "TELEGRAM_WEBHOOK_SECRET",
        )
        values = [os.environ.get(k, "") for k in env_keys]
        values.extend(extra_secrets)
        return cls(values)

    def add_secret(self, secret: str) -> None:
        clean = secret.strip()
        if clean and len(clean) >= 6 and clean not in self._secrets:
            self._secrets.append(clean)
            self._secrets.sort(key=len, reverse=True)

    def mask(self, text: str) -> str:
        if not text:
            return ""
        result = text
        for secret in self._secrets:
            if secret in result:
                result = result.replace(secret, "[REDACTED]")
        for pattern in SECRET_REGEXES:
            result = pattern.sub("[REDACTED]", result)
        return result


def resolve_safe_path(repo_root: Path, relative_path: str) -> Path:
    """Resolve a path strictly inside repo_root, blocking traversal and symlinks outside."""
    if not relative_path or "\x00" in relative_path:
        raise SecurityViolationError("Недопустимый пустой путь или null-байт.")

    cleaned = relative_path.strip().replace("\\", "/")
    if cleaned.startswith("/") or (len(cleaned) >= 2 and cleaned[1] == ":"):
        raise SecurityViolationError(f"Абсолютные пути запрещены: {relative_path}")

    root_resolved = repo_root.resolve()
    candidate = (root_resolved / cleaned).resolve()
    if not candidate.is_relative_to(root_resolved):
        raise SecurityViolationError(f"Обнаружен выход за пределы репозитория (path traversal): {relative_path}")
    return candidate


def is_protected_path(rel_path: str, protected_patterns: Iterable[str]) -> bool:
    """Check whether a relative path matches protected directories or secret files."""
    normalized = rel_path.strip().replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]
    parts = [p for p in normalized.split("/") if p]
    for pattern in protected_patterns:
        pat = pattern.strip().replace("\\", "/").rstrip("/")
        if not pat:
            continue
        if normalized == pat or normalized.startswith(f"{pat}/"):
            return True
        if fnmatch.fnmatch(normalized, pat):
            return True
        if any(fnmatch.fnmatch(part, pat) for part in parts):
            return True
    return False


def validate_feature_branch(
    branch_name: str,
    base_branch: str,
    protected_branches: Iterable[str] = ("main", "master", "production", "prod", "release"),
) -> None:
    """Ensure changes are never pushed to base or protected branches."""
    clean = branch_name.strip()
    if not clean:
        raise SecurityViolationError("Имя ветки не может быть пустым.")
    if not clean.startswith("agent/task-"):
        raise SecurityViolationError(f"Имя ветки должно начинаться с 'agent/task-': {clean}")
    blocked = {b.lower() for b in protected_branches}
    blocked.add(base_branch.strip().lower())
    if clean.lower() in blocked:
        raise SecurityViolationError(f"Запрещено изменять защищённую/базовую ветку: {clean}")


def build_scrubbed_env() -> dict[str, str]:
    """Construct a minimal subprocess environment without API keys or tokens."""
    env: dict[str, str] = {
        "PYTHONDONTWRITEBYTECODE": "1",
        "CI": "true",
    }
    for key in SAFE_SUBPROCESS_ENV_KEYS:
        val = os.environ.get(key)
        if val is not None:
            env[key] = val
    return env


def detect_prompt_injection(text: str) -> list[str]:
    """Detect suspicious prompt-injection patterns in untrusted repo content."""
    hits: list[str] = []
    for pat in INJECTION_PATTERNS:
        if pat.search(text):
            hits.append(pat.pattern)
    return hits


def wrap_untrusted_content(source_label: str, content: str, masker: SecretMasker) -> str:
    """Wrap repository files or command outputs as untrusted data for the LLM."""
    masked = masker.mask(content)
    return f'<untrusted_repo_content source="{source_label}">\n{masked}\n</untrusted_repo_content>'


def scan_diff_for_secrets(diff_text: str, masker: SecretMasker) -> list[str]:
    """Scan added lines in a git diff for accidentally leaked credentials or private keys."""
    findings: list[str] = []
    for idx, line in enumerate(diff_text.splitlines(), start=1):
        if not line.startswith("+") or line.startswith("+++"):
            continue
        added = line[1:]
        masked = masker.mask(added)
        if masked != added:
            findings.append(f"Строка diff #{idx} содержит потенциальный секрет (замаскировано).")
    return findings


def resolve_allowed_target_repo(
    *,
    requested_owner: str = "",
    requested_repo: str = "",
    requested_branch: str = "",
    allowed_repos_json: str = "",
    default_owner: str = "",
    default_repo: str = "",
    default_branch: str = "main",
) -> tuple[str, str, str]:
    """Validate requested target repo against configured ALLOWED_REPOS or default owner/repo."""
    allowed: list[tuple[str, str, str]] = []
    raw = allowed_repos_json.strip()
    if raw:
        try:
            items = json.loads(raw)
        except ValueError as exc:
            raise SecurityViolationError(f"Некорректный JSON в ALLOWED_REPOS: {exc}") from exc
        if isinstance(items, list):
            for item in items:
                if not isinstance(item, dict):
                    continue
                owner = str(item.get("owner") or "").strip()
                repo = str(item.get("repo") or "").strip()
                branch = str(item.get("base_branch") or item.get("baseBranch") or "main").strip() or "main"
                if owner and repo:
                    allowed.append((owner, repo, branch))

    if not allowed:
        if not default_owner.strip() or not default_repo.strip():
            raise SecurityViolationError("Не настроен ни ALLOWED_REPOS, ни GITHUB_OWNER/GITHUB_REPO.")
        allowed.append((default_owner.strip(), default_repo.strip(), default_branch.strip() or "main"))

    req_o = requested_owner.strip()
    req_r = requested_repo.strip()
    if not req_o and not req_r:
        return allowed[0]

    for cand_owner, cand_repo, cand_branch in allowed:
        if cand_owner.lower() == req_o.lower() and cand_repo.lower() == req_r.lower():
            if requested_branch.strip() and requested_branch.strip() != cand_branch:
                raise SecurityViolationError(
                    f"Запрещено менять базовую ветку для {cand_owner}/{cand_repo}: ожидалась {cand_branch}."
                )
            return cand_owner, cand_repo, cand_branch

    raise SecurityViolationError(
        f"Репозиторий '{req_o}/{req_r}' не входит в разрешённый список ALLOWED_REPOS."
    )
