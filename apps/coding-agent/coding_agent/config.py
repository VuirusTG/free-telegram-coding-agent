"""Configuration and policy loading for the coding agent."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


def load_policy(policy_path: Path | None = None) -> dict[str, Any]:
    """Load shared agent policy defaults from config/agent-policy.json."""
    if policy_path is None:
        candidate = Path(__file__).resolve().parents[3] / "config" / "agent-policy.json"
        policy_path = candidate
    if policy_path.exists():
        return json.loads(policy_path.read_text(encoding="utf-8"))
    return {
        "limits": {
            "max_fix_iterations": 3,
            "max_llm_calls_per_task": 20,
            "max_task_duration_sec": 1500,
            "max_context_chars": 32000,
            "max_tool_output_chars": 8000,
            "command_timeout_sec": 120,
        },
        "protected_paths": [".git", ".github/workflows", ".env", ".env.*", "*.pem", "*.key"],
        "protected_branches": ["main", "master", "production", "prod", "release"],
        "allowlisted_commands": [
            "pytest",
            "python -m pytest",
            "python -m unittest",
            "ruff check",
            "npm test",
            "npm run lint",
            "npm run build",
            "npx tsc --noEmit",
        ],
        "forbidden_command_tokens": [
            "curl",
            "wget",
            "ssh",
            "rm -rf",
            "git push",
            "env",
            "printenv",
        ],
    }


@dataclass(frozen=True)
class AgentConfig:
    """Validated runtime configuration for a single task execution."""

    task_id: str
    prompt: str
    github_owner: str
    github_repo: str
    github_base_branch: str
    repo_dir: Path
    output_dir: Path
    model_id: str = "openrouter/free"
    openrouter_api_key: str = ""
    openrouter_base_url: str = "https://openrouter.ai/api/v1"
    worker_base_url: str = ""
    agent_callback_secret: str = ""
    max_fix_iterations: int = 3
    max_llm_calls_per_task: int = 20
    max_task_duration_sec: int = 1500
    openrouter_timeout_sec: int = 60
    command_timeout_sec: int = 120
    max_context_chars: int = 32000
    max_tool_output_chars: int = 8000
    policy: dict[str, Any] = field(default_factory=load_policy)

    @classmethod
    def from_env(
        cls,
        *,
        task_id: str,
        prompt: str,
        repo_dir: Path,
        output_dir: Path,
    ) -> "AgentConfig":
        policy = load_policy()
        limits = policy.get("limits", {})
        owner = os.environ.get("GITHUB_OWNER", "").strip()
        repo = os.environ.get("GITHUB_REPO", "").strip()
        base_branch = os.environ.get("GITHUB_BASE_BRANCH", "main").strip() or "main"
        if not owner or not repo:
            raise ValueError("GITHUB_OWNER и GITHUB_REPO должны быть заданы в конфигурации.")

        return cls(
            task_id=task_id.strip(),
            prompt=prompt.strip(),
            github_owner=owner,
            github_repo=repo,
            github_base_branch=base_branch,
            repo_dir=repo_dir.resolve(),
            output_dir=output_dir.resolve(),
            model_id=os.environ.get("MODEL_ID", "openrouter/free").strip() or "openrouter/free",
            openrouter_api_key=os.environ.get("OPENROUTER_API_KEY", "").strip(),
            openrouter_base_url=os.environ.get(
                "OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"
            ).strip(),
            worker_base_url=os.environ.get("WORKER_BASE_URL", "").strip().rstrip("/"),
            agent_callback_secret=os.environ.get("AGENT_CALLBACK_SECRET", "").strip(),
            max_fix_iterations=min(
                int(os.environ.get("MAX_FIX_ITERATIONS", limits.get("max_fix_iterations", 3))),
                3,
            ),
            max_llm_calls_per_task=int(
                os.environ.get("MAX_LLM_CALLS_PER_TASK", limits.get("max_llm_calls_per_task", 20))
            ),
            max_task_duration_sec=int(
                os.environ.get("MAX_TASK_DURATION_SEC", limits.get("max_task_duration_sec", 1500))
            ),
            openrouter_timeout_sec=int(os.environ.get("OPENROUTER_REQUEST_TIMEOUT_SEC", "60")),
            command_timeout_sec=int(limits.get("command_timeout_sec", 120)),
            max_context_chars=int(limits.get("max_context_chars", 32000)),
            max_tool_output_chars=int(limits.get("max_tool_output_chars", 8000)),
            policy=policy,
        )
