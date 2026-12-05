"""Restricted 11-tool sandbox for the autonomous coding agent."""

from __future__ import annotations

import fnmatch
import json
import os
import shlex
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .config import AgentConfig
from .github_publisher import PRMetadata, validate_patch_bundle
from .security import (
    SecretMasker,
    SecurityViolationError,
    build_scrubbed_env,
    detect_prompt_injection,
    is_protected_path,
    resolve_safe_path,
    scan_diff_for_secrets,
    validate_feature_branch,
    wrap_untrusted_content,
)

SKIP_DIRS: frozenset[str] = frozenset({
    ".git",
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    "dist",
    "build",
    ".wrangler",
})

SHELL_META_CHARS: tuple[str, ...] = ("|", ";", "&&", "||", ">", "<", "$(", "`", "\n", "\r")


@dataclass
class AgentToolkit:
    """Implements the bounded set of 11 coding-agent tools."""

    config: AgentConfig
    masker: SecretMasker
    branch_name: str
    last_test_output: str = ""
    last_test_passed: bool | None = None
    last_test_command: str = ""
    committed: bool = False
    pr_bundle_ready: bool = False
    warnings: list[str] = field(default_factory=list)

    @property
    def protected_paths(self) -> list[str]:
        return list(self.config.policy.get("protected_paths", []))

    @property
    def protected_branches(self) -> list[str]:
        return list(self.config.policy.get("protected_branches", []))

    @property
    def allowlisted_commands(self) -> list[str]:
        return list(self.config.policy.get("allowlisted_commands", []))

    @property
    def forbidden_tokens(self) -> list[str]:
        return list(self.config.policy.get("forbidden_command_tokens", []))

    def _run_git(self, args: list[str]) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", *args],
            cwd=str(self.config.repo_dir),
            env=build_scrubbed_env(),
            capture_output=True,
            text=True,
            check=False,
            timeout=60,
        )

    def ensure_feature_branch(self) -> str:
        validate_feature_branch(self.branch_name, self.config.github_base_branch, self.protected_branches)
        cur = self._run_git(["rev-parse", "--abbrev-ref", "HEAD"])
        current_branch = cur.stdout.strip()
        if current_branch != self.branch_name:
            res = self._run_git(["checkout", "-B", self.branch_name])
            if res.returncode != 0:
                raise RuntimeError(f"Не удалось переключиться на ветку {self.branch_name}: {res.stderr.strip()}")
        return self.branch_name

    # 1. list_files
    def list_files(self, path: str = ".", max_depth: int = 3) -> str:
        target = resolve_safe_path(self.config.repo_dir, path)
        if not target.exists():
            return f"Путь не найден: {path}"
        if target.is_file():
            return target.relative_to(self.config.repo_dir).as_posix()

        max_depth = max(1, min(int(max_depth), 6))
        items: list[str] = []
        base_parts = len(target.parts)
        for root, dirs, files in os.walk(target):
            root_path = Path(root)
            depth = len(root_path.parts) - base_parts
            dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
            if depth >= max_depth:
                dirs[:] = []
            for f in sorted(files):
                rel = (root_path / f).relative_to(self.config.repo_dir).as_posix()
                items.append(rel)
                if len(items) >= 250:
                    items.append("... (обрезано до 250 файлов)")
                    return "\n".join(items)
        return "\n".join(items) if items else "(пусто)"

    # 2. read_file
    def read_file(self, path: str, start_line: int = 1, end_line: int = 200) -> str:
        target = resolve_safe_path(self.config.repo_dir, path)
        rel = target.relative_to(self.config.repo_dir).as_posix()
        if is_protected_path(rel, self.protected_paths):
            raise SecurityViolationError(f"Доступ к защищённому файлу запрещён: {rel}")
        if not target.is_file():
            return f"Файл не найден: {rel}"

        start = max(1, int(start_line))
        end = max(start, min(int(end_line), start + 299))
        lines = target.read_text(encoding="utf-8", errors="replace").splitlines()
        selected = lines[start - 1 : end]
        numbered = "\n".join(f"{idx}: {line}" for idx, line in enumerate(selected, start=start))
        if len(numbered) > self.config.max_tool_output_chars:
            numbered = numbered[: self.config.max_tool_output_chars] + "\n... [обрезано]"

        if detect_prompt_injection(numbered):
            self.warnings.append(f"Обнаружен подозрительный текст (возможный prompt injection) в {rel}")
        return wrap_untrusted_content(rel, numbered, self.masker)

    # 3. search_code
    def search_code(self, query: str, path: str = ".", file_glob: str | None = None) -> str:
        if not query or not query.strip():
            return "Пустой поисковый запрос."
        target = resolve_safe_path(self.config.repo_dir, path)
        if not target.exists():
            return f"Путь не найден: {path}"

        needle = query.strip()
        matches: list[str] = []
        for root, dirs, files in os.walk(target):
            dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
            for fname in sorted(files):
                if file_glob and not fnmatch.fnmatch(fname, file_glob):
                    continue
                fpath = Path(root) / fname
                rel = fpath.relative_to(self.config.repo_dir).as_posix()
                if is_protected_path(rel, self.protected_paths):
                    continue
                try:
                    if fpath.stat().st_size > 512_000:
                        continue
                    text = fpath.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    continue
                for line_no, line in enumerate(text.splitlines(), start=1):
                    if needle in line:
                        matches.append(f"{rel}:{line_no}: {line[:240]}")
                        if len(matches) >= 80:
                            matches.append("... (достигнут лимит в 80 совпадений)")
                            return wrap_untrusted_content("search_code", "\n".join(matches), self.masker)
        return wrap_untrusted_content("search_code", "\n".join(matches) if matches else "Совпадений не найдено.", self.masker)

    # 4. inspect_git_diff
    def inspect_git_diff(self, staged: bool = False) -> str:
        args = ["diff", "--staged"] if staged else ["diff"]
        proc = self._run_git(args)
        out = self.masker.mask(proc.stdout)
        if len(out) > self.config.max_tool_output_chars:
            out = out[: self.config.max_tool_output_chars] + "\n... [diff обрезан]"
        return out or "(diff пуст)"

    # 5. apply_patch
    def apply_patch(
        self,
        path: str,
        search_block: str,
        replace_block: str,
        create_if_missing: bool = False,
    ) -> str:
        target = resolve_safe_path(self.config.repo_dir, path)
        rel = target.relative_to(self.config.repo_dir).as_posix()
        if is_protected_path(rel, self.protected_paths):
            raise SecurityViolationError(f"Запрещено изменять защищённый путь: {rel}")

        if not target.exists():
            if not create_if_missing:
                return f"Файл не найден: {rel}. Передайте create_if_missing=true для создания нового файла."
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(replace_block, encoding="utf-8")
            self.last_test_passed = None
            return f"Создан новый файл: {rel} ({len(replace_block)} символов)."

        content = target.read_text(encoding="utf-8")
        if not search_block:
            return "search_block не должен быть пустым при редактировании существующего файла."
        occurrences = content.count(search_block)
        if occurrences == 0:
            return f"Блок search_block не найден в {rel}. Убедитесь, что фрагмент совпадает точно."
        if occurrences > 1:
            return f"Блок search_block встречается {occurrences} раз в {rel}; укажите более точный контекст."

        updated = content.replace(search_block, replace_block, 1)
        target.write_text(updated, encoding="utf-8")
        self.last_test_passed = None
        return f"Файл {rel} успешно обновлён."

    def _validate_command(self, command: str) -> list[str]:
        raw = command.strip()
        if not raw:
            raise SecurityViolationError("Пустая команда запрещена.")
        for meta in SHELL_META_CHARS:
            if meta in raw:
                raise SecurityViolationError(f"Запрещённый shell-оператор '{meta}' в команде.")

        lower = raw.lower()
        for forbidden in self.forbidden_tokens:
            if forbidden.lower() in lower:
                raise SecurityViolationError(f"Команда содержит запрещённый токен '{forbidden}'.")

        tokens = shlex.split(raw)
        if not tokens:
            raise SecurityViolationError("Не удалось разобрать команду.")

        normalized_cmd = " ".join(tokens)
        allowed = False
        for prefix in self.allowlisted_commands:
            p_tokens = shlex.split(prefix)
            if tokens[: len(p_tokens)] == p_tokens:
                allowed = True
                break
        if not allowed:
            raise SecurityViolationError(
                f"Команда '{normalized_cmd}' не входит в allowlist разрешённых команд."
            )
        if tokens[0] == "python":
            tokens[0] = sys.executable
        return tokens

    # 6. run_allowlisted_command
    def run_allowlisted_command(self, command: str) -> str:
        tokens = self._validate_command(command)
        try:
            proc = subprocess.run(
                tokens,
                cwd=str(self.config.repo_dir),
                env=build_scrubbed_env(),
                capture_output=True,
                text=True,
                shell=False,
                timeout=self.config.command_timeout_sec,
            )
        except subprocess.TimeoutExpired:
            return f"Команда превысила тайм-аут ({self.config.command_timeout_sec} сек)."
        except FileNotFoundError as exc:
            return f"Исполняемый файл не найден: {exc}"

        combined = f"$ {' '.join(tokens)}\nexit_code={proc.returncode}\n{proc.stdout}\n{proc.stderr}".strip()
        masked = self.masker.mask(combined)
        if len(masked) > self.config.max_tool_output_chars:
            masked = masked[: self.config.max_tool_output_chars] + "\n... [вывод обрезан]"
        return wrap_untrusted_content("command_output", masked, self.masker)

    def _detect_default_test_command(self) -> str | None:
        repo = self.config.repo_dir
        if (
            (repo / "pyproject.toml").exists()
            or (repo / "pytest.ini").exists()
            or (repo / "tests").is_dir()
            or any(repo.glob("test_*.py"))
            or any(repo.glob("*_test.py"))
        ):
            return "python -m pytest"
        pkg = repo / "package.json"
        if pkg.exists():
            try:
                data = json.loads(pkg.read_text(encoding="utf-8"))
                test_script = str(data.get("scripts", {}).get("test", ""))
                if test_script and "no test specified" not in test_script.lower():
                    return "npm test"
            except ValueError:
                pass
        if (repo / "go.mod").exists():
            return "go test ./..."
        if (repo / "Cargo.toml").exists():
            return "cargo test"
        return None

    # 7. run_tests
    def run_tests(self, command: str | None = None) -> str:
        cmd = command.strip() if command else (self._detect_default_test_command() or "")
        if not cmd:
            self.last_test_passed = False
            self.last_test_output = "Не найдена команда тестирования для данного репозитория."
            return self.last_test_output

        tokens = self._validate_command(cmd)
        self.last_test_command = " ".join(tokens)
        try:
            proc = subprocess.run(
                tokens,
                cwd=str(self.config.repo_dir),
                env=build_scrubbed_env(),
                capture_output=True,
                text=True,
                shell=False,
                timeout=self.config.command_timeout_sec,
            )
            combined = f"$ {self.last_test_command}\nexit_code={proc.returncode}\n{proc.stdout}\n{proc.stderr}".strip()
            self.last_test_output = self.masker.mask(combined)
            self.last_test_passed = proc.returncode == 0
        except subprocess.TimeoutExpired:
            self.last_test_output = f"$ {self.last_test_command}\nТайм-аут выполнения тестов ({self.config.command_timeout_sec} сек)."
            self.last_test_passed = False
        except FileNotFoundError as exc:
            self.last_test_output = f"$ {self.last_test_command}\nИсполняемый файл не найден: {exc}"
            self.last_test_passed = False

        preview = self.last_test_output[-3000:] if len(self.last_test_output) > 3000 else self.last_test_output
        status_label = "PASSED" if self.last_test_passed else "FAILED"
        return wrap_untrusted_content("test_result", f"TEST_STATUS={status_label}\n{preview}", self.masker)

    # 8. inspect_test_output
    def inspect_test_output(self, offset: int = 0, limit: int = 4000) -> str:
        if not self.last_test_output:
            return "Тесты ещё не запускались."
        off = max(0, int(offset))
        lim = max(200, min(int(limit), self.config.max_tool_output_chars))
        chunk = self.last_test_output[off : off + lim]
        return wrap_untrusted_content(
            "test_output",
            f"[offset={off}, total={len(self.last_test_output)}]\n{chunk}",
            self.masker,
        )

    # 9. git_status
    def git_status(self) -> str:
        proc = self._run_git(["status", "--short", "--branch"])
        return self.masker.mask(proc.stdout.strip()) or "(чисто)"

    # 10. commit_changes
    def commit_changes(self, message: str) -> str:
        self.ensure_feature_branch()
        status_proc = self._run_git(["status", "--porcelain"])
        lines = [line for line in status_proc.stdout.splitlines() if line.strip()]
        if not lines:
            return "Нет изменений для коммита."

        for line in lines:
            rel_path = line[3:].strip().split(" -> ")[-1].strip('"')
            if is_protected_path(rel_path, self.protected_paths):
                raise SecurityViolationError(f"Обнаружен защищённый файл в изменениях: {rel_path}")

        self._run_git(["add", "-A"])
        diff_proc = self._run_git(["diff", "--staged"])
        secret_hits = scan_diff_for_secrets(diff_proc.stdout, self.masker)
        if secret_hits:
            self._run_git(["reset"])
            raise SecurityViolationError("Коммит отклонён из-за потенциальной утечки секретов: " + "; ".join(secret_hits))

        safe_msg = self.masker.mask(message.strip() or f"feat: {self.config.task_id}")[:200]
        commit_proc = self._run_git(
            [
                "-c",
                "user.name=Free Telegram Coding Agent",
                "-c",
                "user.email=agent@users.noreply.github.com",
                "commit",
                "--no-verify",
                "-m",
                safe_msg,
            ]
        )
        if commit_proc.returncode != 0:
            raise RuntimeError(f"Ошибка git commit: {self.masker.mask(commit_proc.stderr)}")
        self.committed = True
        return f"Изменения закоммичены в локальную ветку {self.branch_name}."

    # 11. create_pull_request
    def create_pull_request(self, title: str, body: str) -> str:
        if self.last_test_passed is not True:
            raise RuntimeError(
                "Нельзя создать Pull Request: обязательные тесты не были запущены или завершились ошибкой."
            )
        if not self.committed:
            self.commit_changes(title)

        diff_proc = self._run_git(["diff", self.config.github_base_branch, "HEAD"])
        patch_text = diff_proc.stdout
        if not patch_text.strip():
            raise RuntimeError("Нельзя создать Pull Request: diff относительно базовой ветки пуст.")

        files_proc = self._run_git(["diff", "--name-only", self.config.github_base_branch, "HEAD"])
        changed_files = [f.strip() for f in files_proc.stdout.splitlines() if f.strip()]

        metadata = PRMetadata(
            task_id=self.config.task_id,
            branch_name=self.branch_name,
            base_branch=self.config.github_base_branch,
            commit_message=title.strip()[:200],
            pr_title=title.strip()[:200],
            pr_body=self.masker.mask(body),
            changed_files=changed_files,
            tests_passed=True,
            summary=self.masker.mask(body)[:1200],
        )

        validate_patch_bundle(
            patch_text=patch_text,
            metadata=metadata,
            protected_paths=self.protected_paths,
            protected_branches=self.protected_branches,
            masker=self.masker,
        )

        self.config.output_dir.mkdir(parents=True, exist_ok=True)
        (self.config.output_dir / "patch.diff").write_text(patch_text, encoding="utf-8")
        (self.config.output_dir / "pr_metadata.json").write_text(
            json.dumps(metadata.__dict__, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        self.pr_bundle_ready = True
        return f"Пакет для Pull Request сформирован и проверен ({len(changed_files)} файлов, ветка {self.branch_name})."

    def dispatch_tool(self, name: str, args: dict[str, Any]) -> str:
        """Route a validated model tool call to the corresponding restricted method."""
        handlers = {
            "list_files": lambda a: self.list_files(
                path=str(a.get("path", ".")),
                max_depth=int(a.get("max_depth", 3)),
            ),
            "read_file": lambda a: self.read_file(
                path=str(a["path"]),
                start_line=int(a.get("start_line", 1)),
                end_line=int(a.get("end_line", 200)),
            ),
            "search_code": lambda a: self.search_code(
                query=str(a["query"]),
                path=str(a.get("path", ".")),
                file_glob=str(a["file_glob"]) if a.get("file_glob") else None,
            ),
            "inspect_git_diff": lambda a: self.inspect_git_diff(staged=bool(a.get("staged", False))),
            "apply_patch": lambda a: self.apply_patch(
                path=str(a["path"]),
                search_block=str(a.get("search_block", "")),
                replace_block=str(a["replace_block"]),
                create_if_missing=bool(a.get("create_if_missing", False)),
            ),
            "run_allowlisted_command": lambda a: self.run_allowlisted_command(command=str(a["command"])),
            "run_tests": lambda a: self.run_tests(
                command=str(a["command"]) if a.get("command") else None
            ),
            "inspect_test_output": lambda a: self.inspect_test_output(
                offset=int(a.get("offset", 0)),
                limit=int(a.get("limit", 4000)),
            ),
            "git_status": lambda _a: self.git_status(),
            "commit_changes": lambda a: self.commit_changes(message=str(a["message"])),
            "create_pull_request": lambda a: self.create_pull_request(
                title=str(a["title"]),
                body=str(a["body"]),
            ),
        }
        if name not in handlers:
            raise SecurityViolationError(f"Неизвестный или неразрешённый инструмент: {name}")
        try:
            return handlers[name](args)
        except KeyError as exc:
            return f"Ошибка аргументов инструмента {name}: отсутствует обязательное поле {exc}"
        except (SecurityViolationError, RuntimeError, ValueError) as exc:
            return f"Ошибка выполнения {name}: {self.masker.mask(str(exc))}"


OPENAI_TOOLS_SCHEMA: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "list_files",
            "description": "Показать список файлов в репозитории.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "default": "."},
                    "max_depth": {"type": "integer", "default": 3},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Прочитать диапазон строк из файла репозитория.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "start_line": {"type": "integer", "default": 1},
                    "end_line": {"type": "integer", "default": 200},
                },
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "search_code",
            "description": "Найти подстроку в коде репозитория.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string"},
                    "path": {"type": "string", "default": "."},
                    "file_glob": {"type": "string"},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "inspect_git_diff",
            "description": "Посмотреть текущий git diff.",
            "parameters": {
                "type": "object",
                "properties": {"staged": {"type": "boolean", "default": False}},
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "apply_patch",
            "description": "Точечно изменить существующий файл (search_block -> replace_block) или создать новый файл.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "search_block": {"type": "string"},
                    "replace_block": {"type": "string"},
                    "create_if_missing": {"type": "boolean", "default": False},
                },
                "required": ["path", "replace_block"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_allowlisted_command",
            "description": "Выполнить разрешённую команду линтера, проверки типов или сборки.",
            "parameters": {
                "type": "object",
                "properties": {"command": {"type": "string"}},
                "required": ["command"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_tests",
            "description": "Запустить тесты проекта и получить статус PASSED/FAILED.",
            "parameters": {
                "type": "object",
                "properties": {"command": {"type": "string"}},
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "inspect_test_output",
            "description": "Прочитать фрагмент полного вывода последнего запуска тестов.",
            "parameters": {
                "type": "object",
                "properties": {
                    "offset": {"type": "integer", "default": 0},
                    "limit": {"type": "integer", "default": 4000},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "git_status",
            "description": "Показать статус рабочей директории git.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "commit_changes",
            "description": "Зафиксировать проверенные изменения в отдельной ветке задачи.",
            "parameters": {
                "type": "object",
                "properties": {"message": {"type": "string"}},
                "required": ["message"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "create_pull_request",
            "description": "Подготовить и проверить Pull Request после успешного прохождения тестов.",
            "parameters": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "body": {"type": "string"},
                },
                "required": ["title", "body"],
            },
        },
    },
]
