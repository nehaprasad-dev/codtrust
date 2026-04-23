import type { Decision } from "@/lib/analysis/types";

/**
 * When mode is `risky_block`, we do not post summary or inline comments for
 * SAFE / INCONCLUSIVE — only RISKY and BLOCK. Verdict still in dashboard and
 * optional GitHub Check Run.
 *
 * Default `all` (comment every run). Set `GITHUB_PR_COMMENT_POLICY=risky_block`
 * on Vercel for less PR-thread noise.
 */
export function prCommentPolicyMode(): "all" | "risky_block" {
  const raw = process.env.GITHUB_PR_COMMENT_POLICY?.trim().toLowerCase();
  if (raw === "risky_block" || raw === "risky-and-block" || raw === "3") {
    return "risky_block";
  }
  return "all";
}

/**
 * @param hasExistingBotComment — when true (e.g. dashboard rerun with stored
 * `prCommentId`), we still post so `createOrUpdatePrComment` can refresh the
 * thread (SAFE after a prior BLOCK must not leave a stale comment).
 */
export function shouldPostPrThreadComments(
  decision: Decision,
  hasExistingBotComment = false,
): boolean {
  if (prCommentPolicyMode() !== "risky_block") return true;
  if (decision === "RISKY" || decision === "BLOCK") return true;
  return hasExistingBotComment;
}
