"""Isolated PR publication module (Job 2: runs without target-repo code execution)."""

from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import httpx

from .security import (
    SecretMasker,
    SecurityViolationError,
    is_protected_path,
    scan_diff_for_secrets,
    validate_feature_branch,
)


class PublishError(RuntimeError):
    """Raised when PR publication fails safely."""


@dataclass(frozen=True)
class PRMetadata:
    task_id: str
    branch_name: str
    base_branch: str
    commit_message: str
    pr_title: str
    pr_body: str
    changed_files: list[str]
    tests_passed: bool
    summary: str
    fix_iterations: int = 0
    duration_sec: int = 0


def parse_diff_paths(diff_text: str) -> list[str]:
    """Extract modified/created/deleted file paths from unified git diff headers."""
    paths: list[str] = []
    for line in diff_text.splitlines():
        if line.startswith("+++ b/") or line.startswith("--- a/"):
            p = line[6:].strip()
            if p and p != "/dev/null" and p not in paths:
                paths.append(p)
        elif line.startswith("diff --git "):
            parts = line.split()
            if len(parts) >= 4:
                b_path = parts[3].removeprefix("b/")
                if b_path not in paths:
                    paths.append(b_path)
    return paths


def validate_patch_bundle(
    *,
    patch_text: str,
    metadata: PRMetadata,
    protected_paths: list[str],
    protected_branches: list[str],
    masker: SecretMasker,
) -> None:
    """Re-verify safety invariants before touching remote git branches or creating a PR."""
    if not metadata.tests_passed:
        raise PublishError("Нельзя публиковать PR: обязательные проверки не были успешно пройдены.")
    if not patch_text.strip():
        raise PublishError("Патч пустой — нечего публиковать в Pull Request.")

    validate_feature_branch(metadata.branch_name, metadata.base_branch, protected_branches)

    diff_paths = parse_diff_paths(patch_text)
    if not diff_paths:
        raise PublishError("Не удалось определить изменённые файлы в patch.diff.")

    for rel_path in diff_paths:
        if is_protected_path(rel_path, protected_paths):
            raise SecurityViolationError(f"Патч затрагивает защищённый путь: {rel_path}")

    secret_hits = scan_diff_for_secrets(patch_text, masker)
    if secret_hits:
        raise SecurityViolationError("В патче обнаружены потенциальные секреты: " + "; ".join(secret_hits))


def _default_git_runner(repo_dir: Path, args: list[str], extra_env: dict[str, str] | None = None) -> str:
    import os

    env = os.environ.copy()
    if extra_env:
        env.update(extra_env)
    cmd = ["git", "-c", "core.hooksPath=/dev/null", *args]
    proc = subprocess.run(
        cmd,
        cwd=str(repo_dir),
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=60,
    )
    if proc.returncode != 0:
        raise PublishError(f"Git команда завершилась ошибкой ({proc.returncode}): {proc.stderr.strip()}")
    return proc.stdout.strip()


class GitHubPRPublisher:
    """Applies a verified patch artifact on a feature branch, pushes it, and opens a PR."""

    def __init__(
        self,
        *,
        owner: str,
        repo: str,
        base_branch: str,
        pr_token: str,
        masker: SecretMasker,
        http_client: httpx.Client | None = None,
        git_runner: Callable[[Path, list[str], dict[str, str] | None], str] | None = None,
    ) -> None:
        self.owner = owner
        self.repo = repo
        self.base_branch = base_branch
        self.pr_token = pr_token.strip()
        self.masker = masker
        self._client = http_client or httpx.Client(timeout=20.0)
        self._owns_client = http_client is None
        self._git = git_runner or _default_git_runner

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def create_pull_request(self, metadata: PRMetadata) -> dict[str, Any]:
        if not self.pr_token:
            raise PublishError("Не настроен GITHUB_PR_TOKEN для создания Pull Request.")

        validate_feature_branch(metadata.branch_name, self.base_branch)
        url = f"https://api.github.com/repos/{self.owner}/{self.repo}/pulls"
        payload = {
            "title": self.masker.mask(metadata.pr_title)[:240],
            "head": metadata.branch_name,
            "base": self.base_branch,
            "body": self.masker.mask(metadata.pr_body)[:60000],
            "maintainer_can_modify": True,
            "draft": False,
        }
        headers = {
            "Authorization": f"Bearer {self.pr_token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "free-telegram-coding-agent-publisher",
        }
        resp = self._client.post(url, json=payload, headers=headers)
        if resp.status_code not in (200, 201):
            body = self.masker.mask(resp.text)[:500]
            raise PublishError(f"GitHub PR API ошибка (HTTP {resp.status_code}): {body}")
        data = resp.json()
        return {
            "pr_url": data["html_url"],
            "pr_number": data["number"],
        }

    def publish_bundle(
        self,
        *,
        repo_dir: Path,
        output_dir: Path,
        protected_paths: list[str],
        protected_branches: list[str],
    ) -> dict[str, Any]:
        patch_path = output_dir / "patch.diff"
        meta_path = output_dir / "pr_metadata.json"
        if not patch_path.exists() or not meta_path.exists():
            raise PublishError("Отсутствуют артефакты patch.diff или pr_metadata.json.")

        patch_text = patch_path.read_text(encoding="utf-8")
        raw_meta = json.loads(meta_path.read_text(encoding="utf-8"))
        metadata = PRMetadata(**raw_meta)

        validate_patch_bundle(
            patch_text=patch_text,
            metadata=metadata,
            protected_paths=protected_paths,
            protected_branches=protected_branches,
            masker=self.masker,
        )

        # Ensure clean base checkout and create unique feature branch
        self._git(repo_dir, ["checkout", "-B", metadata.branch_name], None)
        self._git(repo_dir, ["apply", "--check", str(patch_path)], None)
        self._git(repo_dir, ["apply", str(patch_path)], None)
        self._git(repo_dir, ["add", "-A"], None)
        self._git(
            repo_dir,
            [
                "-c",
                "user.name=Free Telegram Coding Agent",
                "-c",
                "user.email=agent@users.noreply.github.com",
                "commit",
                "--no-verify",
                "-m",
                self.masker.mask(metadata.commit_message)[:200],
            ],
            None,
        )

        # Push ONLY the explicit feature branch using an ephemeral auth header (never persisted to .git/config)
        import base64

        basic_auth = base64.b64encode(f"x-access-token:{self.pr_token}".encode("utf-8")).decode("ascii")
        self._git(
            repo_dir,
            [
                "-c",
                f"http.https://github.com/.extraheader=AUTHORIZATION: basic {basic_auth}",
                "push",
                "origin",
                f"HEAD:refs/heads/{metadata.branch_name}",
            ],
            {"GIT_TERMINAL_PROMPT": "0"},
        )

        pr_info = self.create_pull_request(metadata)
        return {
            "branch_name": metadata.branch_name,
            "pr_url": pr_info["pr_url"],
            "pr_number": pr_info["pr_number"],
            "summary": metadata.summary,
            "fix_iterations": metadata.fix_iterations,
            "duration_sec": metadata.duration_sec,
        }
