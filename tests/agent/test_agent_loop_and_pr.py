"""Integration tests for CodingAgentRunner state machine, max 3 fix iterations, cancel, quota stop, and PR publisher."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import httpx
import pytest

from coding_agent.agent_loop import CodingAgentRunner
from coding_agent.callback_client import CallbackClient
from coding_agent.config import AgentConfig, load_project_doc
from coding_agent.github_publisher import GitHubPRPublisher, PublishError
from coding_agent.openrouter_client import OpenRouterClient
from coding_agent.security import SecretMasker


def _init_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "target-repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Tester"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "tester@example.com"], cwd=repo, check=True)
    (repo / "README.md").write_text("# Target Repo\n", encoding="utf-8")
    (repo / "calc.py").write_text("def mul(a, b):\n    return a + b\n", encoding="utf-8")
    (repo / "test_calc.py").write_text(
        "from calc import mul\n\ndef test_mul():\n    assert mul(3, 4) == 12\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "initial"], cwd=repo, check=True, capture_output=True)
    return repo


class RecordingCallbackServer:
    def __init__(self, *, cancel_on_check: int | None = None) -> None:
        self.events: list[tuple[str, dict[str, Any]]] = []
        self.status_checks = 0
        self.cancel_on_check = cancel_on_check

    def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        self.events.append((request.url.path, body))
        if request.url.path.endswith("/task-status"):
            self.status_checks += 1
            if self.cancel_on_check is not None and self.status_checks >= self.cancel_on_check:
                return httpx.Response(200, json={"ok": True, "status": "CANCELLED"})
            return httpx.Response(200, json={"ok": True, "status": "ANALYZING"})
        return httpx.Response(200, json={"ok": True})


def _make_runner(
    tmp_path: Path,
    llm_responses: list[httpx.Response],
    cb_server: RecordingCallbackServer,
    *,
    max_fix_iterations: int = 3,
) -> CodingAgentRunner:
    repo = _init_repo(tmp_path)
    out = tmp_path / "agent-output"
    cfg = AgentConfig(
        task_id="tsk-e2e-1",
        prompt="Исправь функцию mul в calc.py",
        github_owner="org",
        github_repo="target-repo",
        github_base_branch="main",
        repo_dir=repo,
        output_dir=out,
        openrouter_api_key="sk-or-v1-testkey12345678901234567890",
        worker_base_url="https://worker.example",
        agent_callback_secret="hmac-secret-1234567890",
        max_fix_iterations=max_fix_iterations,
        max_llm_calls_per_task=20,
    )
    masker = SecretMasker([cfg.openrouter_api_key, cfg.agent_callback_secret])

    idx = {"i": 0}

    def llm_handler(_req: httpx.Request) -> httpx.Response:
        r = llm_responses[min(idx["i"], len(llm_responses) - 1)]
        idx["i"] += 1
        return r

    llm = OpenRouterClient(
        api_key=cfg.openrouter_api_key,
        model_id=cfg.model_id,
        max_calls_per_task=cfg.max_llm_calls_per_task,
        masker=masker,
        http_client=httpx.Client(transport=httpx.MockTransport(llm_handler)),
        sleep_fn=lambda _s: None,
    )
    cb = CallbackClient(
        worker_base_url=cfg.worker_base_url,
        callback_secret=cfg.agent_callback_secret,
        masker=masker,
        http_client=httpx.Client(transport=httpx.MockTransport(cb_server.handler)),
    )
    return CodingAgentRunner(config=cfg, llm=llm, callback=cb, masker=masker)


def test_full_agent_cycle_with_one_fix_iteration_and_pr_publication(tmp_path: Path) -> None:
    cb_server = RecordingCallbackServer()
    llm_responses = [
        # PLANNING
        httpx.Response(200, json={"choices": [{"message": {"role": "assistant", "content": "План: исправить calc.py"}}]}),
        # IMPLEMENTING: wrong fix first (returns a - b)
        httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "tool_calls": [
                                {
                                    "id": "call_1",
                                    "function": {
                                        "name": "apply_patch",
                                        "arguments": json.dumps(
                                            {
                                                "path": "calc.py",
                                                "search_block": "return a + b",
                                                "replace_block": "return a - b",
                                            }
                                        ),
                                    },
                                }
                            ],
                        }
                    }
                ]
            },
        ),
        httpx.Response(200, json={"choices": [{"message": {"role": "assistant", "content": "Изменение внесено"}}]}),
        # FIXING iteration 1: correct fix (returns a * b)
        httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "tool_calls": [
                                {
                                    "id": "call_2",
                                    "function": {
                                        "name": "apply_patch",
                                        "arguments": json.dumps(
                                            {
                                                "path": "calc.py",
                                                "search_block": "return a - b",
                                                "replace_block": "return a * b",
                                            }
                                        ),
                                    },
                                }
                            ],
                        }
                    }
                ]
            },
        ),
        httpx.Response(200, json={"choices": [{"message": {"role": "assistant", "content": "Исправлено"}}]}),
    ]

    runner = _make_runner(tmp_path, llm_responses, cb_server)
    result = runner.run()

    assert result.ready_for_pr is True
    assert result.final_state == "REVIEWING"
    assert result.fix_iterations == 1
    assert (runner.config.output_dir / "patch.diff").exists()

    states = [body["state"] for path, body in cb_server.events if path.endswith("/progress")]
    assert states == ["ANALYZING", "PLANNING", "IMPLEMENTING", "TESTING", "FIXING", "TESTING", "REVIEWING"]

    # Now test isolated Job 2 GitHubPRPublisher with mocked git push + GitHub PR API
    git_calls: list[list[str]] = []

    def mock_git(repo_dir: Path, args: list[str], _env: dict[str, str] | None) -> str:
        git_calls.append(args)
        return "ok"

    def mock_gh(request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content.decode("utf-8"))
        assert payload["base"] == "main"
        assert payload["head"] == "agent/task-tsk-e2e-1"
        return httpx.Response(201, json={"html_url": "https://github.com/org/target-repo/pull/42", "number": 42})

    publisher = GitHubPRPublisher(
        owner="org",
        repo="target-repo",
        base_branch="main",
        pr_token="github_pat_fake_pr_token_1234567890",
        masker=SecretMasker(),
        http_client=httpx.Client(transport=httpx.MockTransport(mock_gh)),
        git_runner=mock_git,
    )
    pr_res = publisher.publish_bundle(
        repo_dir=runner.config.repo_dir,
        output_dir=runner.config.output_dir,
        protected_paths=runner.config.policy["protected_paths"],
        protected_branches=runner.config.policy["protected_branches"],
    )
    assert pr_res["pr_url"] == "https://github.com/org/target-repo/pull/42"
    assert pr_res["pr_number"] == 42
    assert any("HEAD:refs/heads/agent/task-tsk-e2e-1" in args for args in git_calls)


def test_max_3_fix_iterations_enforced_and_no_pr_created(tmp_path: Path) -> None:
    cb_server = RecordingCallbackServer()
    # Model never fixes mul(), keeps applying broken code
    bad_patch = httpx.Response(
        200,
        json={
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "tool_calls": [
                            {
                                "id": "c1",
                                "function": {
                                    "name": "apply_patch",
                                    "arguments": json.dumps(
                                        {
                                            "path": "calc.py",
                                            "search_block": "def mul(a, b):",
                                            "replace_block": "def mul(a, b): # attempt",
                                        }
                                    ),
                                },
                            }
                        ],
                    }
                }
            ]
        },
    )
    done_text = httpx.Response(200, json={"choices": [{"message": {"role": "assistant", "content": "Готово"}}]})
    responses = [
        done_text,  # PLANNING
        bad_patch,
        done_text,  # IMPLEMENTING
        done_text,  # FIX 1
        done_text,  # FIX 2
        done_text,  # FIX 3
    ]

    runner = _make_runner(tmp_path, responses, cb_server, max_fix_iterations=3)
    result = runner.run()

    assert result.ready_for_pr is False
    assert result.final_state == "FAILED"
    assert result.fix_iterations == 3
    assert not (runner.config.output_dir / "patch.diff").exists()

    complete_events = [b for p, b in cb_server.events if p.endswith("/complete")]
    assert len(complete_events) == 1
    assert complete_events[0]["status"] == "FAILED"


def test_quota_exhaustion_moves_task_to_waiting_for_quota(tmp_path: Path) -> None:
    cb_server = RecordingCallbackServer()
    quota_resp = httpx.Response(
        429,
        headers={"X-RateLimit-Remaining": "0"},
        text="free-models-per-day exceeded",
    )
    runner = _make_runner(tmp_path, [quota_resp], cb_server)
    result = runner.run()

    assert result.final_state == "WAITING_FOR_QUOTA"
    assert result.ready_for_pr is False
    complete_events = [b for p, b in cb_server.events if p.endswith("/complete")]
    assert complete_events[0]["status"] == "WAITING_FOR_QUOTA"


def test_mid_run_cancellation_stops_cleanly(tmp_path: Path) -> None:
    cb_server = RecordingCallbackServer(cancel_on_check=2)
    done_text = httpx.Response(200, json={"choices": [{"message": {"role": "assistant", "content": "План"}}]})
    runner = _make_runner(tmp_path, [done_text, done_text], cb_server)
    result = runner.run()

    assert result.final_state == "CANCELLED"
    assert result.ready_for_pr is False


def test_malformed_response_triggers_format_recovery(tmp_path: Path) -> None:
    cb_server = RecordingCallbackServer()
    malformed = httpx.Response(200, json={"choices": [{"message": {"role": "assistant", "content": ""}}]})
    valid_plan = httpx.Response(200, json={"choices": [{"message": {"role": "assistant", "content": "План"}}]})
    valid_impl = httpx.Response(
        200,
        json={
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "tool_calls": [
                            {
                                "id": "ok1",
                                "function": {
                                    "name": "apply_patch",
                                    "arguments": json.dumps(
                                        {
                                            "path": "calc.py",
                                            "search_block": "return a + b",
                                            "replace_block": "return a * b",
                                        }
                                    ),
                                },
                            }
                        ],
                    }
                }
            ]
        },
    )
    done_text = httpx.Response(200, json={"choices": [{"message": {"role": "assistant", "content": "ОК"}}]})
    runner = _make_runner(tmp_path, [malformed, valid_plan, valid_impl, done_text], cb_server)
    result = runner.run()

    assert result.ready_for_pr is True
    assert result.fix_iterations == 0


def test_publisher_refuses_untested_bundle(tmp_path: Path) -> None:
    out = tmp_path / "out"
    out.mkdir()
    (out / "patch.diff").write_text("diff --git a/a.py b/a.py\n+x = 1\n", encoding="utf-8")
    (out / "pr_metadata.json").write_text(
        json.dumps(
            {
                "task_id": "t1",
                "branch_name": "agent/task-t1",
                "base_branch": "main",
                "commit_message": "msg",
                "pr_title": "title",
                "pr_body": "body",
                "changed_files": ["a.py"],
                "tests_passed": False,
                "summary": "s",
            }
        ),
        encoding="utf-8",
    )
    pub = GitHubPRPublisher(
        owner="org",
        repo="repo",
        base_branch="main",
        pr_token="github_pat_fake_1234567890",
        masker=SecretMasker(),
    )
    with pytest.raises(PublishError, match="обязательные проверки"):
        pub.publish_bundle(
            repo_dir=tmp_path,
            output_dir=out,
            protected_paths=[".github/workflows"],
            protected_branches=["main"],
        )


def test_callback_fetch_runtime_config_and_dynamic_secret_masking() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/internal/agent/runtime-config"
        return httpx.Response(
            200,
            json={
                "ok": True,
                "coding_model_id": "qwen/qwen3-coder:free",
                "openrouter_api_key": "sk-or-v1-dynamicsecret1234567890",
            },
        )

    masker = SecretMasker()
    cb = CallbackClient(
        worker_base_url="https://worker.example",
        callback_secret="hmac-secret-1234567890",
        masker=masker,
        http_client=httpx.Client(transport=httpx.MockTransport(handler)),
    )
    cfg = cb.fetch_runtime_config("tsk-dyn-1")
    assert cfg["coding_model_id"] == "qwen/qwen3-coder:free"
    masker.add_secret(cfg["openrouter_api_key"])
    assert "sk-or-v1-dynamicsecret1234567890" not in masker.mask(
        f"key={cfg['openrouter_api_key']}"
    )


def test_load_project_docs_and_initial_context_memory(tmp_path: Path) -> None:
    rc_doc = load_project_doc(repo_alias="rc", repo_name="club_romance_bot")
    airdrop_doc = load_project_doc(repo_alias="airdrop", repo_name="airdrop-bot")
    assert "club_romance_bot" in rc_doc
    assert "airdrop-bot" in airdrop_doc

    repo = _init_repo(tmp_path)
    cfg = AgentConfig(
        task_id="tsk-mem-1",
        prompt="Добавь проверку новостей",
        github_owner="VuirusTG",
        github_repo="club_romance_bot",
        github_base_branch="main",
        repo_dir=repo,
        output_dir=tmp_path / "out",
        repo_alias="rc",
        project_doc_text=rc_doc,
        recent_chat_history=[{"role": "user", "content": "Надо парсить новости с GamesIsArt"}],
        recent_tasks_history=[
            {"task_id": "tsk-prev", "status": "PR_CREATED", "prompt": "Обновитель гайдов", "summary": "Готово"}
        ],
    )
    masker = SecretMasker()
    runner = CodingAgentRunner(
        config=cfg,
        llm=OpenRouterClient(api_key="sk-or-v1-test1234567890123456", model_id="openrouter/free"),
        callback=CallbackClient("", "", masker),
        masker=masker,
    )
    ctx = runner._collect_initial_context()
    assert "Паспорт проекта" in ctx
    assert "tsk-prev" in ctx
    assert "GamesIsArt" in ctx
