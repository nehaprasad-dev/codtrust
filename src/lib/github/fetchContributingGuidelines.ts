import { Octokit } from "@octokit/rest";

const CANDIDATE_PATHS = [
  "CONTRIBUTING.md",
  "contributing.md",
  ".github/CONTRIBUTING.md",
  "docs/CONTRIBUTING.md",
];

const MAX_AGGREGATED_CHARS = 12_000;

/**
 * Load CONTRIBUTING-style text from the repo (Jacquez-style paths).
 * Optionally follows one level of relative markdown links to pull in
 * linked guideline docs, capped by `MAX_AGGREGATED_CHARS`.
 */
export async function fetchContributingGuidelines(
  octokit: Octokit,
  owner: string,
  repo: string,
  defaultBranch?: string | null,
): Promise<string | null> {
  let main = "";
  let foundPath = "";

  for (const path of CANDIDATE_PATHS) {
    try {
      const { data } = await octokit.repos.getContent({
        owner,
        repo,
        path,
      });
      if (Array.isArray(data) || data.type !== "file" || !("content" in data) || !data.content) {
        continue;
      }
      main = Buffer.from(data.content, "base64").toString("utf8");
      foundPath = path;
      break;
    } catch {
      continue;
    }
  }

  if (!main.trim()) return null;

  let out = main.trim();
  const branch =
    defaultBranch?.trim() ||
    (await resolveDefaultBranch(octokit, owner, repo)) ||
    "main";

  const links = extractRelativeMarkdownLinks(main);
  const seen = new Set<string>();
  for (const rel of links.slice(0, 8)) {
    if (out.length >= MAX_AGGREGATED_CHARS) break;
    const resolved = rel.replace(/^\.\//, "");
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    try {
      const { data } = await octokit.repos.getContent({
        owner,
        repo,
        path: resolved,
        ref: branch,
      });
      if (Array.isArray(data) || data.type !== "file" || !("content" in data) || !data.content) {
        continue;
      }
      const extra = Buffer.from(data.content, "base64").toString("utf8").trim();
      if (!extra) continue;
      const header = `\n\n--- Linked from ${foundPath}: ${resolved} ---\n`;
      const room = MAX_AGGREGATED_CHARS - out.length - header.length;
      if (room <= 0) break;
      out += header + extra.slice(0, room);
    } catch {
      continue;
    }
  }

  if (out.length > MAX_AGGREGATED_CHARS) {
    out = `${out.slice(0, MAX_AGGREGATED_CHARS)}\n\n… [truncated]`;
  }
  return out;
}

async function resolveDefaultBranch(
  octokit: Octokit,
  owner: string,
  repo: string,
): Promise<string | null> {
  try {
    const { data } = await octokit.repos.get({ owner, repo });
    return typeof data.default_branch === "string" ? data.default_branch : null;
  } catch {
    return null;
  }
}

function extractRelativeMarkdownLinks(md: string): string[] {
  const re = /\[([^\]]*)\]\(([^)]+)\)/g;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null) {
    const url = m[2].trim();
    if (url.startsWith("http") || url.startsWith("#") || url.startsWith("mailto:")) continue;
    out.push(url.split("#")[0] ?? url);
  }
  return out;
}
