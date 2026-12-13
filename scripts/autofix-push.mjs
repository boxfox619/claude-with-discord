#!/usr/bin/env node
// GitHub 이슈 자동 수정(github-autofix) 작업 폴더의 커밋을 push 하고 PR 을 만들거나 갱신한다.
//
//   node scripts/autofix-push.mjs <worktree 경로>
//
// 봇(src/services/githubAutofix.ts)이 첫 작업이 끝난 뒤 부르고,
// 스레드에서 후속 수정을 한 Claude 세션도 같은 명령으로 PR 을 갱신한다.
// 토큰은 원격 URL 에 남기지 않고 이번 명령에만 헤더로 넘긴다.
//
// 종료 코드: 0 = PR 생성/갱신, 2 = 커밋 없음, 3 = 커밋 안 된 변경 있음, 1 = 그 밖의 오류
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = join(ROOT, "data", "github-autofix.json");
const DEFAULT_TOKEN_FILE = join(homedir(), ".claude", "secrets", "github-tokens.env");
const STATUS_LABELS = ["claude-working", "claude-pr", "claude-blocked"];

function fail(code, msg) {
  console.error(msg);
  process.exit(code);
}

function readTokens(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const raw of readFileSync(file, "utf-8").split("\n")) {
    const m = raw.trim().match(/^(?:export\s+)?([A-Z0-9_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, "");
  }
  return out;
}

async function gh(token, method, path, body) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok && res.status !== 404) {
    throw new Error(`GitHub ${method} ${path} → ${res.status}: ${data?.message ?? text}`);
  }
  return { status: res.status, data };
}

function git(cwd, args, extraConfig = []) {
  return execFileSync("git", [...extraConfig, ...args], { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const worktree = resolve(process.argv[2] ?? process.cwd());
if (!existsSync(STATE_PATH)) fail(1, `상태 파일이 없습니다: ${STATE_PATH}`);
const state = JSON.parse(readFileSync(STATE_PATH, "utf-8"));
const entry = Object.entries(state.issues ?? {}).find(([, v]) => resolve(v.worktree) === worktree);
if (!entry) fail(1, `이 폴더는 자동 수정 작업 폴더가 아닙니다: ${worktree}`);
const [key, job] = entry;

const tokens = readTokens(job.tokenFile ?? DEFAULT_TOKEN_FILE);
const token = tokens[job.tokenEnv] ?? process.env[job.tokenEnv];
if (!token) fail(1, `토큰 ${job.tokenEnv} 을 찾지 못했습니다.`);

const dirty = git(worktree, ["status", "--porcelain"]);
if (dirty) fail(3, `커밋하지 않은 변경이 있습니다. 먼저 커밋하세요:\n${dirty}`);

const ahead = Number(git(worktree, ["rev-list", "--count", `${job.baseRef}..HEAD`]));
if (!ahead) fail(2, "기준 브랜치보다 앞선 커밋이 없습니다.");

const authHeader = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
git(worktree, ["push", "--force", `https://github.com/${job.repo}.git`, `HEAD:refs/heads/${job.branch}`], [
  "-c",
  `http.https://github.com/.extraheader=${authHeader}`,
]);

const [owner] = job.repo.split("/");
const readOpt = (p) => (p && existsSync(p) ? readFileSync(p, "utf-8").trim() : "");
const title = readOpt(job.titleFile).split("\n")[0] || `fix: ${job.issueTitle} (#${job.issueNumber})`;
const summary = readOpt(job.bodyFile) || "_Claude 가 PR 설명을 남기지 않았습니다. 커밋을 확인해 주세요._";
const body = `${summary}\n\nCloses #${job.issueNumber}\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)`;

const existing = await gh(token, "GET", `/repos/${job.repo}/pulls?state=open&head=${owner}:${encodeURIComponent(job.branch)}`);
let pr = Array.isArray(existing.data) ? existing.data[0] : undefined;
let created = false;
if (pr) {
  await gh(token, "PATCH", `/repos/${job.repo}/pulls/${pr.number}`, { title, body });
} else {
  const res = await gh(token, "POST", `/repos/${job.repo}/pulls`, { title, body, head: job.branch, base: job.base });
  if (res.status === 404) fail(1, "PR 생성 권한이 없습니다.");
  pr = res.data;
  created = true;
}

// 라벨: working/blocked → pr
for (const l of STATUS_LABELS.filter((l) => l !== "claude-pr")) {
  await gh(token, "DELETE", `/repos/${job.repo}/issues/${job.issueNumber}/labels/${l}`).catch(() => {});
}
await gh(token, "POST", `/repos/${job.repo}/issues/${job.issueNumber}/labels`, { labels: ["claude-pr"] });
if (created) {
  await gh(token, "POST", `/repos/${job.repo}/issues/${job.issueNumber}/comments`, {
    body: `🤖 수정 PR 을 올렸습니다: ${pr.html_url}`,
  });
}

// 상태 갱신 (다시 읽어서 다른 쓰기와 덜 겹치게)
const fresh = JSON.parse(readFileSync(STATE_PATH, "utf-8"));
fresh.issues[key] = { ...fresh.issues[key], status: "pr", prUrl: pr.html_url, updatedAt: new Date().toISOString() };
writeFileSync(STATE_PATH, JSON.stringify(fresh, null, 2));

console.log(`${created ? "PR 생성" : "PR 갱신"}: ${pr.html_url}`);
