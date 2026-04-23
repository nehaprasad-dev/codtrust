import { Octokit } from "@octokit/rest";
import type { Decision } from "@/lib/analysis/types";

const CHECK_NAME = "AI Code Trust";

/**
 * Optional GitHub Check Run (Jacquez-style) so the verdict appears in the
 * Checks tab. Requires `GITHUB_TOKEN` with permission to create check runs
 * on the repo. Enable with `GITHUB_POST_CHECK_RUN=true`.
 */
export async function createAnalysisCheckRun(args: {
  token: string;
  owner: string;
  repo: string;
  headSha: string;
  detailsUrl?: string;
}): Promise<number | null> {
  const octokit = new Octokit({ auth: args.token });
  try {
    const { data } = await octokit.rest.checks.create({
      owner: args.owner,
      repo: args.repo,
      name: CHECK_NAME,
      head_sha: args.headSha,
      status: "in_progress",
      details_url:
        args.detailsUrl ??
        `https://github.com/${args.owner}/${args.repo}/commit/${args.headSha}`,
      output: {
        title: "Ship readiness analysis",
        summary: "Running deterministic checks and optional AI review…",
      },
    });
    return typeof data.id === "number" ? data.id : null;
  } catch (e) {
    console.warn(
      "[check-run] create failed:",
      e instanceof Error ? e.message : e,
    );
    return null;
  }
}

function conclusionForDecision(d: Decision): "success" | "failure" | "neutral" {
  if (d === "BLOCK") return "failure";
  if (d === "RISKY" || d === "INCONCLUSIVE") return "neutral";
  return "success";
}

export async function completeAnalysisCheckRun(args: {
  token: string;
  owner: string;
  repo: string;
  checkRunId: number;
  decision: Decision;
  score: number;
  summary: string;
  issueCount: number;
}): Promise<void> {
  const octokit = new Octokit({ auth: args.token });
  const conclusion = conclusionForDecision(args.decision);
  const title =
    conclusion === "failure"
      ? `Verdict: ${args.decision} (score ${args.score})`
      : `Verdict: ${args.decision} · score ${args.score}`;

  try {
    await octokit.rest.checks.update({
      owner: args.owner,
      repo: args.repo,
      check_run_id: args.checkRunId,
      status: "completed",
      conclusion,
      output: {
        title,
        summary: args.summary.slice(0, 65000),
        text:
          args.issueCount > 0
            ? `${args.issueCount} finding(s) in the full report. See the PR comment for details.`
            : "No findings reported in the automated pass.",
      },
    });
  } catch (e) {
    console.warn(
      "[check-run] update failed:",
      e instanceof Error ? e.message : e,
    );
  }
}
