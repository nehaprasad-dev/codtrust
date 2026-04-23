import type { AnalysisIssue } from "./types";

export type PrHygieneMeta = {
  title: string;
  body: string;
  /** GitHub `user.type`; when `"Bot"`, hygiene + PR-meta LLM context are skipped. */
  authorType?: string;
};

const GENERIC_TITLE = /^(wip|fix|update|updates?|changes?|patch|test|tests?|pr|misc|stuff)\s*$/i;

/**
 * Deterministic PR hygiene signals inspired by Jacquez / maintainer bots:
 * thin titles, empty descriptions, generic one-word titles.
 * These issues have no filePath so they survive diff-scoping as project-level.
 */
export function runDeterministicPrHygiene(meta: PrHygieneMeta): AnalysisIssue[] {
  const issues: AnalysisIssue[] = [];
  const title = meta.title.trim();
  const body = meta.body.trim();

  if (!title) {
    issues.push({
      category: "maintainability",
      severity: "high",
      message: "PR title is empty — add a descriptive title so reviewers and changelog readers know what shipped.",
    });
    return issues;
  }

  if (title.length < 8) {
    issues.push({
      category: "maintainability",
      severity: "medium",
      message:
        "PR title is very short — use a clear imperative summary (e.g. 'Add rate limit to login endpoint').",
    });
  } else if (GENERIC_TITLE.test(title)) {
    issues.push({
      category: "maintainability",
      severity: "medium",
      message:
        "PR title is generic — replace placeholder words like 'fix' or 'update' with what actually changed.",
    });
  }

  if (!body) {
    issues.push({
      category: "maintainability",
      severity: "low",
      message:
        "PR description is empty — add what changed, why, and how to verify (screenshots or test steps if UI).",
    });
  } else if (body.length < 40) {
    issues.push({
      category: "maintainability",
      severity: "low",
      message:
        "PR description is very thin — expand with motivation, scope, and test plan so reviewers can trust the change.",
    });
  }

  return issues;
}
