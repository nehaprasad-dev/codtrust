import { NextResponse } from "next/server";
import { analyzeFiles, type AnalysisResult } from "@/lib/analysis/run";
import { fetchPrFilesForAnalysis } from "@/lib/github/fetchPrFiles";
import { fetchContributingGuidelines } from "@/lib/github/fetchContributingGuidelines";
import { fetchRawPrDiff } from "@/lib/github/diff";
import { parseGithubPrUrl } from "@/lib/github/parsePrUrl";
import { Octokit } from "@octokit/rest";
import {
  buildPrCommentBody,
  createOrUpdatePrComment,
} from "@/lib/github/postPrComment";
import { postInlineReviewComments } from "@/lib/github/postInlineReview";
import { shouldPostPrThreadComments } from "@/lib/github/prCommentPolicy";
import { extractChangedLines } from "@/lib/analysis/diff-parser";
import { isDatabaseConfigured, getPrisma } from "@/lib/db";
import {
  updateAnalysisRerun,
  type StoredAnalysisInput,
} from "@/lib/persistAnalysis";

export async function POST(
  _req: Request,
  context: { params: Promise<{ id: string }> },
) {
  if (!isDatabaseConfigured()) {
    return NextResponse.json(
      { error: "DATABASE_URL is not configured." },
      { status: 503 },
    );
  }

  const { id } = await context.params;
  const prisma = getPrisma();
  const row = await prisma.analysis.findUnique({ where: { id } });
  if (!row) {
    return NextResponse.json({ error: "Analysis not found." }, { status: 404 });
  }

  const raw = row.inputJson;
  if (!raw || typeof raw !== "object") {
    return NextResponse.json(
      { error: "No stored input available for rerun." },
      { status: 400 },
    );
  }

  const input = raw as StoredAnalysisInput;
  let rerunHeadSha: string | undefined;
  let rerunPrDiff: string | undefined;
  let result: AnalysisResult;

  if (input.kind === "paste") {
    if (!input.files?.length) {
      return NextResponse.json({ error: "Invalid stored paste input." }, { status: 400 });
    }
    result = await analyzeFiles(input.files, {
      workspaceId: row.workspaceId,
    });
  } else if (input.kind === "pr") {
    const token = process.env.GITHUB_TOKEN;
    if (!token) {
      return NextResponse.json(
        { error: "GITHUB_TOKEN is required to rerun a pull request analysis." },
        { status: 400 },
      );
    }
    try {
      const pr = await fetchPrFilesForAnalysis(input.prUrl, token);
      const files = pr.files;
      rerunHeadSha = pr.headSha;
      rerunPrDiff = await fetchRawPrDiff(input.prUrl, token);

      let contributing: string | null = null;
      const parsedForGuide = parseGithubPrUrl(input.prUrl);
      if (parsedForGuide && process.env.ENABLE_CONTRIBUTING_GUIDELINES !== "false") {
        const octokit = new Octokit({ auth: token });
        contributing = await fetchContributingGuidelines(
          octokit,
          parsedForGuide.owner,
          parsedForGuide.repo,
          pr.defaultBranch,
        );
      }

      result = await analyzeFiles(files, {
        workspaceId: row.workspaceId,
        prDiff: rerunPrDiff,
        prHygiene: {
          title: pr.title,
          body: pr.body,
          authorType: pr.authorType,
        },
        contributingGuidelines: contributing,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed to fetch pull request.";
      return NextResponse.json({ error: msg }, { status: 502 });
    }
  } else {
    return NextResponse.json({ error: "Unknown stored input kind." }, { status: 400 });
  }

  let prCommentPatch: { url: string | null; id: string | null } | undefined;
  if (input.kind === "pr") {
    const shouldPost = process.env.GITHUB_POST_PR_COMMENT !== "false";
    const token = process.env.GITHUB_TOKEN;
    const parsed = parseGithubPrUrl(input.prUrl);
    const canPost = Boolean(parsed && shouldPost && token);
    const postThread =
      canPost &&
      shouldPostPrThreadComments(result.decision, Boolean(row.prCommentId));
    if (canPost && !postThread) {
      console.info(
        `[github] skip PR summary/inline on rerun (GITHUB_PR_COMMENT_POLICY): verdict=${result.decision}`,
      );
    }
    if (postThread && parsed && token) {
      try {
        const evidence = rerunHeadSha
          ? { owner: parsed.owner, repo: parsed.repo, headSha: rerunHeadSha }
          : undefined;
        const body = buildPrCommentBody(result, evidence);
        const ref = await createOrUpdatePrComment(
          token,
          parsed,
          body,
          row.prCommentId,
        );
        prCommentPatch = { url: ref.htmlUrl, id: ref.commentId };
      } catch (e) {
        console.error("GitHub PR comment on rerun failed:", e);
      }

      if (
        process.env.GITHUB_POST_INLINE_REVIEW_COMMENTS !== "false" &&
        shouldPostPrThreadComments(result.decision, false) &&
        rerunHeadSha &&
        rerunPrDiff?.trim()
      ) {
        try {
          const changedRegions = extractChangedLines(rerunPrDiff).files;
          await postInlineReviewComments({
            token,
            parsed,
            headSha: rerunHeadSha,
            issues: result.issues,
            changedRegions,
          });
        } catch (e) {
          console.error("[inline-review] rerun post failed:", e);
        }
      }
    }
  }

  const updated = await updateAnalysisRerun(id, result, prCommentPatch, {
    prHeadSha: rerunHeadSha ?? null,
  });
  if (!updated) {
    return NextResponse.json({ error: "Update failed." }, { status: 500 });
  }

  return NextResponse.json({
    id: updated.id,
    prCommentUrl: updated.prCommentUrl,
    prCommentId: updated.prCommentId,
    modelVersion: result.modelVersion,
    score: updated.score,
    decision: updated.decision,
    previousScore: updated.previousScore,
    previousDecision: updated.previousDecision,
    summary: updated.summary,
    issues: result.issues.map((i) => ({
      category: i.category,
      severity: i.severity,
      message: i.message,
      filePath: i.filePath,
      lineNumber: i.lineNumber,
    })),
    sources: result.sources,
    dimensionScores: result.dimensionScores,
  });
}
