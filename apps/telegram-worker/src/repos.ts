import { getBotSetting } from "./db";
import type { AllowedRepo, Env } from "./types";

export function getAllowedRepos(env: Env): AllowedRepo[] {
  const raw = env.ALLOWED_REPOS?.trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Array<Record<string, unknown>>;
      if (Array.isArray(parsed)) {
        const valid: AllowedRepo[] = [];
        for (const item of parsed) {
          const alias = typeof item.alias === "string" ? item.alias.trim() : "";
          const name = typeof item.name === "string" ? item.name.trim() : alias;
          const owner = typeof item.owner === "string" ? item.owner.trim() : "";
          const repo = typeof item.repo === "string" ? item.repo.trim() : "";
          const baseBranch =
            typeof item.base_branch === "string" && item.base_branch.trim()
              ? item.base_branch.trim()
              : typeof item.baseBranch === "string" && item.baseBranch.trim()
                ? item.baseBranch.trim()
                : "main";
          const keywords = Array.isArray(item.keywords)
            ? item.keywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
            : [];
          if (alias && owner && repo) {
            valid.push({ alias, name: name || `${owner}/${repo}`, owner, repo, baseBranch, keywords });
          }
        }
        if (valid.length > 0) {
          return valid;
        }
      }
    } catch {
      // Fallback to single GITHUB_OWNER/GITHUB_REPO if ALLOWED_REPOS JSON is malformed
    }
  }

  return [
    {
      alias: "default",
      name: `${env.GITHUB_OWNER}/${env.GITHUB_REPO}`,
      owner: env.GITHUB_OWNER,
      repo: env.GITHUB_REPO,
      baseBranch: env.GITHUB_BASE_BRANCH || "main",
      keywords: [],
    },
  ];
}

export function findAllowedRepo(repos: AllowedRepo[], query: string): AllowedRepo | null {
  const clean = query.trim().toLowerCase();
  if (!clean) return null;

  if (/^\d+$/.test(clean)) {
    const idx = Number.parseInt(clean, 10) - 1;
    if (idx >= 0 && idx < repos.length) {
      return repos[idx] ?? null;
    }
  }

  const exactAlias = repos.find((r) => r.alias.toLowerCase() === clean);
  if (exactAlias) return exactAlias;

  const exactSlug = repos.find((r) => `${r.owner}/${r.repo}`.toLowerCase() === clean);
  if (exactSlug) return exactSlug;

  const exactRepo = repos.find((r) => r.repo.toLowerCase() === clean);
  if (exactRepo) return exactRepo;

  const fuzzy = repos.filter((r) => {
    if (r.name.toLowerCase().includes(clean)) return true;
    return (r.keywords ?? []).some((kw) => kw.toLowerCase().includes(clean) || clean.includes(kw.toLowerCase()));
  });
  return fuzzy.length === 1 ? (fuzzy[0] ?? null) : null;
}

export async function getActiveRepo(
  db: D1Database,
  env: Env
): Promise<{ active: AllowedRepo; allowed: AllowedRepo[] }> {
  const allowed = getAllowedRepos(env);
  const selectedAlias = await getBotSetting(db, "selected_repo_alias");
  if (selectedAlias) {
    const found = findAllowedRepo(allowed, selectedAlias);
    if (found) {
      return { active: found, allowed };
    }
  }
  return { active: allowed[0]!, allowed };
}

export function detectDisallowedRepoUrl(
  prompt: string,
  allowed: AllowedRepo[]
): string | null {
  const allowedSlugs = new Set(allowed.map((r) => `${r.owner}/${r.repo}`.toLowerCase()));
  const allowedListText = allowed.map((r) => `${r.owner}/${r.repo}`).join(", ");

  const httpsMatches = prompt.matchAll(/https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gi);
  for (const match of httpsMatches) {
    const slug = (match[1] ?? "").replace(/\.git$/i, "").toLowerCase();
    if (slug && !allowedSlugs.has(slug)) {
      return `Указан неразрешённый репозиторий (${match[1]}). Разрешены только: ${allowedListText}.`;
    }
  }

  const sshMatches = prompt.matchAll(/git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gi);
  for (const match of sshMatches) {
    const slug = (match[1] ?? "").replace(/\.git$/i, "").toLowerCase();
    if (slug && !allowedSlugs.has(slug)) {
      return `Указан неразрешённый SSH-репозиторий (${match[1]}). Разрешены только: ${allowedListText}.`;
    }
  }
  return null;
}
