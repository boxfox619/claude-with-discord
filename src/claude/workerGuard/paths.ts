/** 지우려는 경로가 다시 만들 수 있거나 되살릴 수 있는 것인지 본다 */
import { execFileSync } from "child_process";
import { existsSync, lstatSync, realpathSync } from "fs";
import { basename, dirname, join, normalize, resolve } from "path";
import { ReadTimeout, readNames } from "./files.js";
import { UNKNOWN, type GuardContext } from "./types.js";

export type PathVerdict = "safe" | "risky" | "unknown";

export const DEFAULT_TMP_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/var/tmp"];
const BUILD_OUTPUT = new Set([
  "node_modules", "dist", "build", ".next", ".nuxt", ".turbo", ".cache", ".parcel-cache", "__pycache__", ".pytest_cache", ".mypy_cache",
  "coverage", ".venv", "DerivedData", "Pods", ".expo", ".gradle", ".vite", "playwright-report", "test-results", ".DS_Store",
]);
const THROWAWAY_FILE = /\.(log|pyc|tmp|pid|lock|tsbuildinfo|swp)$/;
const GIT_TIMEOUT_MS = 2_000;
const MAX_GLOB_MATCHES = 200;
const MAX_BRACE_MATCHES = 200;
/** 봇이 멈추지 않게 git 으로 하나씩 확인하는 개수를 묶는다 */
const MAX_CHECKED_MATCHES = 40;

/** 한 번 시간을 넘기면 잠시 git 확인을 건너뛴다. 되살릴 수 있는지 모르는 것으로 보아 승인을 묻는다 */
const GIT_PAUSE_MS = 10_000;
let gitPausedUntil = 0;

function git(dir: string, args: string[]): string | null {
  if (Date.now() < gitPausedUntil) return null;
  try {
    return execFileSync("git", ["-c", "core.fsmonitor=false", "-C", dir, ...args], {
      encoding: "utf-8",
      timeout: GIT_TIMEOUT_MS,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }).trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ETIMEDOUT") gitPausedUntil = Date.now() + GIT_PAUSE_MS;
    return null;
  }
}

function underTmp(path: string, ctx: GuardContext): boolean {
  return (ctx.tmpRoots ?? DEFAULT_TMP_ROOTS).some((root) => path.startsWith(`${root}/`) && path.length > root.length + 1);
}

function isBuildOutput(path: string): boolean {
  return path.split("/").some((part) => BUILD_OUTPUT.has(part)) || THROWAWAY_FILE.test(path);
}

/** 이름만 보고 지워도 되는 곳인지 */
function safeByName(path: string, ctx: GuardContext): boolean {
  return underTmp(path, ctx) || isBuildOutput(path);
}

function lstat(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** 바로가기 폴더를 거쳐 다른 곳을 지우는 것을 막으려고 부모 폴더의 실제 위치로 바꾼다 */
function realParent(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return path;
  }
}

/** 원본 저장소에서 갈라 낸 작업 폴더(git worktree) 의 맨 위인지 */
export function isLinkedWorktree(path: string): boolean {
  return Boolean(lstat(join(path, ".git"))?.isFile());
}

export function createdByTask(path: string, ctx: GuardContext): boolean {
  const stat = lstat(path);
  return Boolean(stat && stat.birthtimeMs >= ctx.startedAt);
}

/** 커밋돼 있고 고친 것이 없으면 git 으로 되살릴 수 있다 */
function isCommitted(path: string): boolean {
  if (existsSync(join(path, ".git"))) return false;
  const dir = dirname(path);
  if (!git(dir, ["ls-files", "--", path])) return false;
  return git(dir, ["status", "--porcelain", "--ignored", "--", path]) === "";
}

export function isCleanWorktree(path: string): boolean {
  return isLinkedWorktree(path) && git(path, ["status", "--porcelain"]) === "";
}

function globToRegExp(pattern: string): RegExp {
  const body = pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*+/g, ".*").replace(/\?/g, ".").replace(/\[!/g, "[^");
  try {
    return new RegExp(`^${body}$`);
  } catch {
    return /^.*$/;
  }
}

const BRACES = /^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/s;

/** 펼친 것이 너무 많으면 null */
function expandBraces(path: string): string[] | null {
  let paths = [path];
  while (paths.some((one) => BRACES.test(one))) {
    paths = paths.flatMap((one) => {
      const m = one.match(BRACES);
      return m ? m[2].split(",").map((item) => `${m[1]}${item}${m[3]}`) : [one];
    });
    if (paths.length > MAX_BRACE_MATCHES) return null;
  }
  return paths;
}

/** 맞는 파일이 없으면 빈 목록, 너무 많거나 폴더를 제때 읽지 못하면 null */
function expandGlob(path: string): string[] | null {
  try {
    return matchGlob(path);
  } catch (err) {
    if (err instanceof ReadTimeout) return null;
    throw err;
  }
}

function matchGlob(path: string): string[] | null {
  let found = ["/"];
  for (const part of path.split("/").filter(Boolean)) {
    if (!/[*?[]/.test(part)) {
      found = found.map((dir) => join(dir, part));
      continue;
    }
    const pattern = globToRegExp(part);
    found = found.flatMap((dir) => {
      try {
        return readNames(dir).filter((name) => pattern.test(name) && (part.startsWith(".") || !name.startsWith("."))).map((name) => join(dir, name));
      } catch (err) {
        if (err instanceof ReadTimeout) throw err;
        return [];
      }
    });
    if (found.length > MAX_GLOB_MATCHES) return null;
  }
  return found;
}

function judgeExisting(path: string, ctx: GuardContext): PathVerdict {
  const real = realParent(path);
  if (safeByName(real, ctx)) return "safe";
  const stat = lstat(real);
  if (!stat || stat.isSymbolicLink()) return "safe";
  if (createdByTask(real, ctx) || isCleanWorktree(real) || isCommitted(real)) return "safe";
  return "risky";
}

/**
 * @param cwd 그 자리의 작업 폴더. 알 수 없으면 null
 * @param remote 다른 기기의 경로라 파일을 직접 볼 수 없다
 */
export function judgePath(target: string, cwd: string | null, remote: boolean, ctx: GuardContext): PathVerdict {
  const home = ctx.home ?? process.env.HOME ?? "/";
  const targets = expandBraces(target);
  if (targets === null) return "unknown";
  const verdicts = targets.map((one): PathVerdict => {
    const path = one === "~" || one.startsWith("~/") ? `${remote ? "/~" : home}${one.slice(1)}` : one;
    if (!path) return "safe";
    const absolute = path.startsWith("/");
    if (!absolute && (cwd === null || cwd.includes(UNKNOWN))) {
      return !path.includes(UNKNOWN) && !normalize(path).startsWith("..") && isBuildOutput(normalize(path)) ? "safe" : "unknown";
    }
    const full = absolute ? path : `${cwd}/${path}`;
    if (full.includes(UNKNOWN)) {
      // 모르는 자리가 비어 있어도, 무엇이 들어가도 안전한 곳이어야 한다
      const safe = ["", "x"].every((fill) => safeByName(normalize(full.replaceAll(UNKNOWN, fill)).replace(/\/+$/, ""), ctx));
      return safe ? "safe" : "unknown";
    }
    const clean = resolve(full);
    if (remote) return safeByName(clean, ctx) ? "safe" : "risky";
    if (!/[*?[]/.test(clean)) return judgeExisting(clean, ctx);
    const matches = expandGlob(clean);
    if (matches === null) return safeByName(realParent(clean), ctx) ? "safe" : "risky";
    const checked = matches.filter((match) => !safeByName(realParent(match), ctx));
    if (checked.length > MAX_CHECKED_MATCHES) return "risky";
    return checked.every((match) => judgeExisting(match, ctx) === "safe") ? "safe" : "risky";
  });
  return verdicts.includes("risky") ? "risky" : verdicts.includes("unknown") ? "unknown" : "safe";
}
