"""Workflow security & structural tests for .github/workflows/coding-agent.yml."""

from __future__ import annotations

from pathlib import Path


def test_coding_agent_workflow_security_invariants() -> None:
    wf_path = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "coding-agent.yml"
    content = wf_path.read_text(encoding="utf-8")

    # Separate jobs for agent execution vs PR publishing
    assert "run_agent:" in content
    assert "publish_pr:" in content
    assert "report_failure:" in content
    assert "needs: run_agent" in content

    # PR token must NOT appear in Job 1 (run_agent)
    job1_section = content.split("publish_pr:")[0]
    assert "GITHUB_PR_TOKEN" not in job1_section
    assert "secrets.GITHUB_PR_TOKEN" not in job1_section

    # PR token MUST appear in Job 2 (publish_pr)
    job2_section = content.split("publish_pr:")[1].split("report_failure:")[0]
    assert "secrets.GITHUB_PR_TOKEN" in job2_section

    # Prevent shell injection of untrusted prompt input in run: blocks
    assert "--prompt-env TASK_PROMPT" in job1_section
    assert 'run: |\n          python -m coding_agent.cli run \\\n            --task-id "${{ inputs.task_id }}' not in content

    # Free-tier safety controls
    assert "timeout-minutes: 25" in content
    assert "retention-days: 1" in content
    assert "concurrency:" in content
    assert "persist-credentials: false" in content

    # Both Job 1 and Job 2 must validate target repo against ALLOWED_REPOS before checkout
    assert "validate-target" in job1_section
    assert "validate-target" in job2_section

    # report_failure env must not use cancelled() (invalid inside GitHub Actions env:)
    report_section = content.split("report_failure:")[1]
    assert "RUN_STATUS: ${{ cancelled()" not in report_section
    assert "needs.run_agent.result == 'cancelled'" in report_section


def test_ci_workflow_runs_worker_and_agent_tests() -> None:
    ci_path = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "ci.yml"
    content = ci_path.read_text(encoding="utf-8")
    assert "npm run typecheck" in content
    assert "npm test" in content
    assert "pytest tests/agent tests/workflow" in content
