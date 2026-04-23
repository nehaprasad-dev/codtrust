import { analyzeFiles, type AnalysisResult } from "@/lib/analysis/run";
import {
  buildPrCommentBody,
  createOrUpdatePrComment,
} from "@/lib/github/postPrComment";
import { postInlineReviewComments } from "@/lib/github/postInlineReview";
import {
  completeAnalysisCheckRun,
  createAnalysisCheckRun,
} from "@/lib/github/checkRuns";
import { extractChangedLines } from "@/lib/analysis/diff-parser";
import { isDatabaseConfigured } from "@/lib/db";
import { canonicalRepoUrl } from "@/lib/github/repoUrl";
import { repoUrlFromParsed } from "@/lib/github/parsePrUrl";
import { logAudit } from "@/lib/auditLog";
import { saveAnalysis } from "@/lib/persistAnalysis";
import type { ProgressJob } from "@/lib/queue/jobProgressApi";
import { deliverAnalysisWebhooks } from "@/lib/webhooks/deliverAnalysis";
import { shouldPostPrThreadComments } from "@/lib/github/prCommentPolicy";
import type { PreparedAnalyzeInput } from "./resolveAnalyzeInput";

export type AnalyzePipelineJson = {
  id: string | null;
  prCommentUrl: string | null;
  prCommentId: string | null;
  modelVersion: string;
  score: number;
  decision: string;
  summary: string;
  issues: Array<{
    category: string;
    severity: string;
    message: string;
    filePath?: string;
    lineNumber?: number | null;
  }>;
  sources: Array<{
    url?: string | null;
    title?: string | null;
    excerpt?: string | null;
    trustLevel?: string | null;
  }>;
  dimensionScores: Record<string, number>;
  prFeedback?: {
    decision: string;
    score: number;
    summary: string;
    issues: Array<{
      filePath: string;
      lineNumber: number | null;
      severity: string;
      message: string;
      whyItMatters: string;
      category: string;
    }>;
    isPrSpecific: boolean;
  };
};

export async function runPreparedAnalyze(
  input: PreparedAnalyzeInput,
  job?: ProgressJob,
  persistContext?: { userId?: string | null; apiKeyId?: string | null; projectId?: string },
): Promise<AnalyzePipelineJson> {
  const {
    files,
    stored,
    projectId,
    parsedPr,
    workspaceId,
    prDiff,
    prHeadSha,
    prTitle,
    prBody,
    prAuthorType,
    contributingGuidelines,
  } = input;

  const ghToken = process.env.GITHUB_TOKEN?.trim();
  const wantCheckRun =
    process.env.GITHUB_POST_CHECK_RUN === "true" &&
    Boolean(parsedPr && ghToken && prHeadSha?.trim());

  let checkRunId: number | null = null;
  if (wantCheckRun && parsedPr && ghToken && prHeadSha) {
    checkRunId = await createAnalysisCheckRun({
      token: ghToken,
      owner: parsedPr.owner,
      repo: parsedPr.repo,
      headSha: prHeadSha,
      detailsUrl: stored.kind === "pr" ? stored.prUrl.trim() : undefined,
    });
  }

  await job?.updateProgress({ stage: "analyzing" });
  let result: AnalysisResult;
  try {
    result = await analyzeFiles(files, {
      workspaceId: workspaceId ?? null,
      prDiff: prDiff ?? undefined,
      prHygiene:
        prTitle != null
          ? {
              title: prTitle,
              body: prBody ?? "",
              authorType: prAuthorType,
            }
          : null,
      contributingGuidelines: contributingGuidelines ?? null,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (checkRunId != null && parsedPr && ghToken) {
      await completeAnalysisCheckRun({
        token: ghToken,
        owner: parsedPr.owner,
        repo: parsedPr.repo,
        checkRunId,
        decision: "BLOCK",
        score: 0,
        summary: `Analysis pipeline error: ${msg}`,
        issueCount: 0,
      });
    }
    throw e;
  }

  if (checkRunId != null && parsedPr && ghToken) {
    await completeAnalysisCheckRun({
      token: ghToken,
      owner: parsedPr.owner,
      repo: parsedPr.repo,
      checkRunId,
      decision: result.decision,
      score: result.score,
      summary: result.summary,
      issueCount: result.issues.length,
    });
  }

  await job?.updateProgress({ stage: "scoring" });

  await job?.updateProgress({ stage: "persisting" });

  let prCommentUrl: string | null = null;
  let prCommentId: string | null = null;
  if (parsedPr) {
    const shouldPost = process.env.GITHUB_POST_PR_COMMENT !== "false";
    const postThread =
      shouldPost && ghToken && shouldPostPrThreadComments(result.decision);
    if (!postThread && shouldPost && ghToken) {
      console.info(
        `[github] skip PR summary/inline (GITHUB_PR_COMMENT_POLICY): verdict=${result.decision}`,
      );
    }
    if (postThread) {
      try {
        const evidence =
          prHeadSha?.trim()
            ? {
                owner: parsedPr.owner,
                repo: parsedPr.repo,
                headSha: prHeadSha,
              }
            : undefined;
        const commentBody = buildPrCommentBody(result, evidence);
        const ref = await createOrUpdatePrComment(
          ghToken,
          parsedPr,
          commentBody,
          undefined,
        );
        prCommentUrl = ref.htmlUrl;
        prCommentId = ref.commentId;
      } catch (e) {
        console.error("GitHub PR comment failed:", e);
      }

      // Inline review comments: attach each diff-line finding to its exact
      // line in the Files Changed tab. Runs after the summary comment so a
      // failure here never blocks the summary from being posted.
      if (
        process.env.GITHUB_POST_INLINE_REVIEW_COMMENTS !== "false" &&
        shouldPostPrThreadComments(result.decision, false) &&
        prHeadSha?.trim() &&
        prDiff?.trim()
      ) {
        try {
          const changedRegions = extractChangedLines(prDiff).files;
          await postInlineReviewComments({
            token: ghToken,
            parsed: parsedPr,
            headSha: prHeadSha,
            issues: result.issues,
            changedRegions,
          });
        } catch (e) {
          console.error("[inline-review] post failed:", e);
        }
      }
    }
  }

  let id: string | null = null;
  if (isDatabaseConfigured()) {
    const prMeta =
      parsedPr && stored.kind === "pr"
        ? {
            repoUrl: canonicalRepoUrl(repoUrlFromParsed(parsedPr)),
            prUrl: stored.prUrl.trim(),
            prNumber: parsedPr.pull_number,
            prHeadSha: prHeadSha ?? null,
          }
        : {
            repoUrl: null as string | null,
            prUrl: null as string | null,
            prNumber: null as number | null,
            prHeadSha: null as string | null,
          };

    const row = await saveAnalysis(result, stored, projectId, {
      prCommentUrl,
      prCommentId,
      workspaceId: workspaceId ?? null,
      userId: persistContext?.userId ?? null,
      apiKeyId: persistContext?.apiKeyId ?? null,
      ...prMeta,
    });
    id = row.id;
  }

  if (id) {
    await logAudit({
      action: "analysis.completed",
      workspaceId: workspaceId ?? null,
      meta: { analysisId: id, decision: result.decision, score: result.score },
    });
    void deliverAnalysisWebhooks({
      analysisId: id,
      workspaceId: workspaceId ?? null,
      result,
      repoMeta:
        parsedPr && stored.kind === "pr"
          ? {
              repoUrl: canonicalRepoUrl(repoUrlFromParsed(parsedPr)),
              prUrl: stored.prUrl.trim(),
              prNumber: parsedPr.pull_number,
            }
          : null,
    }).catch((e) => console.error("developer webhooks:", e));
  }

  await job?.updateProgress({ stage: "complete" });

  return {
    id,
    prCommentUrl,
    prCommentId,
    modelVersion: result.modelVersion,
    score: result.score,
    decision: result.decision,
    summary: result.summary,
    issues: result.issues.map((i) => ({
      category: i.category,
      severity: i.severity,
      message: i.message,
      filePath: i.filePath,
      lineNumber: i.lineNumber,
    })),
    sources: result.sources,
    dimensionScores: result.dimensionScores,
    ...(result.prFeedback
      ? {
          prFeedback: {
            decision: result.prFeedback.decision,
            score: result.prFeedback.score,
            summary: result.prFeedback.summary,
            issues: result.prFeedback.issues.map((i) => ({
              filePath: i.filePath,
              lineNumber: i.lineNumber,
              severity: i.severity,
              message: i.message,
              whyItMatters: i.whyItMatters,
              category: i.category,
            })),
            isPrSpecific: result.prFeedback.isPrSpecific,
          },
        }
      : {}),
  };
}
