"""CLI entrypoint for GitHub Actions jobs (register-run, run, publish-pr, report-failure)."""

from __future__ import annotations

import argparse
import os
import sys
from dataclasses import replace
from pathlib import Path

from .agent_loop import CodingAgentRunner
from .callback_client import CallbackClient
from .config import AgentConfig, load_policy, load_project_doc
from .github_publisher import GitHubPRPublisher
from .openrouter_client import OpenRouterClient
from .security import SecretMasker, resolve_allowed_target_repo


def _write_github_outputs(path_str: str | None, outputs: dict[str, str]) -> None:
    if not path_str:
        return
    out_path = Path(path_str)
    with out_path.open("a", encoding="utf-8") as fh:
        for k, v in outputs.items():
            fh.write(f"{k}={v}\n")


def cmd_register_run(args: argparse.Namespace) -> int:
    masker = SecretMasker.from_environ()
    cb = CallbackClient(
        worker_base_url=os.environ.get("WORKER_BASE_URL", ""),
        callback_secret=os.environ.get("AGENT_CALLBACK_SECRET", ""),
        masker=masker,
    )
    try:
        cb.register_run(args.task_id, args.run_id, args.run_url or "")
    finally:
        cb.close()
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    prompt = os.environ.get(args.prompt_env, "") if args.prompt_env else (args.prompt or "")
    config = AgentConfig.from_env(
        task_id=args.task_id,
        prompt=prompt,
        repo_dir=Path(args.repo_dir),
        output_dir=Path(args.output_dir),
    )
    masker = SecretMasker.from_environ([config.openrouter_api_key, config.agent_callback_secret])
    cb = CallbackClient(
        worker_base_url=config.worker_base_url,
        callback_secret=config.agent_callback_secret,
        masker=masker,
    )
    runtime_cfg = cb.fetch_runtime_config(config.task_id)
    rt_owner = str(runtime_cfg.get("repo_owner") or "").strip()
    rt_repo = str(runtime_cfg.get("repo_name") or "").strip()
    if rt_owner and rt_repo and (
        rt_owner.lower() != config.github_owner.lower() or rt_repo.lower() != config.github_repo.lower()
    ):
        raise RuntimeError(
            f"Несоответствие целевого репозитория: workflow={config.github_owner}/{config.github_repo}, D1={rt_owner}/{rt_repo}"
        )
    dynamic_model = str(runtime_cfg.get("coding_model_id") or "").strip()
    dynamic_base_url = str(runtime_cfg.get("coding_base_url") or "").strip()
    dynamic_alias = str(runtime_cfg.get("repo_alias") or "").strip()
    dynamic_key = str(
        runtime_cfg.get("api_key") or runtime_cfg.get("openrouter_api_key") or ""
    ).strip()
    raw_chat = runtime_cfg.get("recent_chat_messages")
    recent_chat = raw_chat if isinstance(raw_chat, list) else []
    raw_tasks = runtime_cfg.get("recent_tasks")
    recent_tasks = raw_tasks if isinstance(raw_tasks, list) else []
    project_doc = load_project_doc(repo_alias=dynamic_alias, repo_name=config.github_repo)
    if dynamic_key:
        masker.add_secret(dynamic_key)
    if dynamic_model or dynamic_key or dynamic_base_url or dynamic_alias or recent_chat or recent_tasks or project_doc:
        config = replace(
            config,
            model_id=dynamic_model or config.model_id,
            openrouter_base_url=dynamic_base_url or config.openrouter_base_url,
            openrouter_api_key=dynamic_key or config.openrouter_api_key,
            repo_alias=dynamic_alias or config.repo_alias,
            project_doc_text=project_doc or config.project_doc_text,
            recent_chat_history=recent_chat,
            recent_tasks_history=recent_tasks,
        )

    llm = OpenRouterClient(
        api_key=config.openrouter_api_key,
        model_id=config.model_id,
        base_url=config.openrouter_base_url,
        timeout_sec=config.openrouter_timeout_sec,
        max_calls_per_task=config.max_llm_calls_per_task,
        masker=masker,
    )
    try:
        runner = CodingAgentRunner(config=config, llm=llm, callback=cb, masker=masker)
        result = runner.run()
        reported = result.final_state in ("FAILED", "CANCELLED", "WAITING_FOR_QUOTA")
        _write_github_outputs(
            args.github_output,
            {
                "ready_for_pr": "true" if result.ready_for_pr else "false",
                "final_status": result.final_state,
                "reported": "true" if reported else "false",
            },
        )
        print(f"Agent finished: state={result.final_state}, ready_for_pr={result.ready_for_pr}")
        if not result.ready_for_pr and result.final_state == "FAILED":
            return 1
        return 0
    finally:
        llm.close()
        cb.close()


def cmd_publish_pr(args: argparse.Namespace) -> int:
    policy = load_policy()
    owner = os.environ["GITHUB_OWNER"].strip()
    repo = os.environ["GITHUB_REPO"].strip()
    base_branch = os.environ.get("GITHUB_BASE_BRANCH", "main").strip() or "main"
    pr_token = os.environ.get("GITHUB_PR_TOKEN", "").strip()
    masker = SecretMasker.from_environ([pr_token])

    cb = CallbackClient(
        worker_base_url=os.environ.get("WORKER_BASE_URL", ""),
        callback_secret=os.environ.get("AGENT_CALLBACK_SECRET", ""),
        masker=masker,
    )
    publisher = GitHubPRPublisher(
        owner=owner,
        repo=repo,
        base_branch=base_branch,
        pr_token=pr_token,
        masker=masker,
    )
    try:
        if cb.is_cancelled(args.task_id):
            cb.send_complete(
                task_id=args.task_id,
                status="CANCELLED",
                error_message="Отменено перед публикацией Pull Request.",
            )
            _write_github_outputs(args.github_output, {"reported": "true"})
            return 0

        res = publisher.publish_bundle(
            repo_dir=Path(args.repo_dir).resolve(),
            output_dir=Path(args.output_dir).resolve(),
            protected_paths=list(policy.get("protected_paths", [])),
            protected_branches=list(policy.get("protected_branches", [])),
        )
        cb.send_complete(
            task_id=args.task_id,
            status="PR_CREATED",
            summary=res["summary"],
            branch_name=res["branch_name"],
            pr_url=res["pr_url"],
            pr_number=res["pr_number"],
            fix_iterations=res["fix_iterations"],
            duration_sec=res["duration_sec"],
        )
        _write_github_outputs(args.github_output, {"reported": "true"})
        print(f"Pull Request created: {res['pr_url']}")
        return 0
    except Exception as exc:
        cb.send_complete(
            task_id=args.task_id,
            status="FAILED",
            error_message=f"Ошибка публикации PR: {masker.mask(str(exc))}",
        )
        _write_github_outputs(args.github_output, {"reported": "true"})
        print(f"Publish PR failed: {masker.mask(str(exc))}", file=sys.stderr)
        return 1
    finally:
        publisher.close()
        cb.close()


def cmd_validate_target(args: argparse.Namespace) -> int:
    owner, repo, base_branch = resolve_allowed_target_repo(
        requested_owner=os.environ.get("INPUT_OWNER", ""),
        requested_repo=os.environ.get("INPUT_REPO", ""),
        requested_branch=os.environ.get("INPUT_BASE_BRANCH", ""),
        allowed_repos_json=os.environ.get("ALLOWED_REPOS", ""),
        default_owner=os.environ.get("GITHUB_OWNER", ""),
        default_repo=os.environ.get("GITHUB_REPO", ""),
        default_branch=os.environ.get("GITHUB_BASE_BRANCH", "main"),
    )
    _write_github_outputs(
        args.github_output,
        {
            "owner": owner,
            "repo": repo,
            "base_branch": base_branch,
        },
    )
    print(f"Validated target repo: {owner}/{repo} ({base_branch})")
    return 0


def cmd_report_failure(args: argparse.Namespace) -> int:
    masker = SecretMasker.from_environ()
    cb = CallbackClient(
        worker_base_url=os.environ.get("WORKER_BASE_URL", ""),
        callback_secret=os.environ.get("AGENT_CALLBACK_SECRET", ""),
        masker=masker,
    )
    try:
        cb.send_complete(
            task_id=args.task_id,
            status=args.status,
            error_message=args.message,
        )
    finally:
        cb.close()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="coding-agent")
    sub = parser.add_subparsers(dest="command", required=True)

    p_reg = sub.add_parser("register-run")
    p_reg.add_argument("--task-id", required=True)
    p_reg.add_argument("--run-id", required=True)
    p_reg.add_argument("--run-url", default="")

    p_run = sub.add_parser("run")
    p_run.add_argument("--task-id", required=True)
    p_run.add_argument("--prompt", default="")
    p_run.add_argument("--prompt-env", default="")
    p_run.add_argument("--repo-dir", required=True)
    p_run.add_argument("--output-dir", required=True)
    p_run.add_argument("--github-output", default="")

    p_pub = sub.add_parser("publish-pr")
    p_pub.add_argument("--task-id", required=True)
    p_pub.add_argument("--repo-dir", required=True)
    p_pub.add_argument("--output-dir", required=True)
    p_pub.add_argument("--github-output", default="")

    p_fail = sub.add_parser("report-failure")
    p_fail.add_argument("--task-id", required=True)
    p_fail.add_argument("--status", required=True, choices=["FAILED", "CANCELLED"])
    p_fail.add_argument("--message", required=True)

    p_val = sub.add_parser("validate-target")
    p_val.add_argument("--github-output", default="")

    args = parser.parse_args(argv)
    if args.command == "register-run":
        return cmd_register_run(args)
    if args.command == "run":
        return cmd_run(args)
    if args.command == "publish-pr":
        return cmd_publish_pr(args)
    if args.command == "report-failure":
        return cmd_report_failure(args)
    if args.command == "validate-target":
        return cmd_validate_target(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
