/** 셸 명령을 따라가며 지우기·보내기·돈·라이브 변경을 찾는다. 실행은 하지 않는다 */
import { existsSync, statSync } from "fs";
import { ReadTimeout, readText } from "./files.js";
import { basename, resolve } from "path";
import { inspectCode, isLocalHost, judgeRequest, looksLikeTest, sqlWrite } from "./content.js";
import { createdByTask, isCleanWorktree, isLinkedWorktree, judgePath } from "./paths.js";
import { splitExpandable, tokenize, type Part } from "./shell.js";
import { show, UNKNOWN, type GuardContext, type Risk, type RiskKind } from "./types.js";

const MAX_DEPTH = 8;
const MAX_VALUES = 40;
const MAX_SCRIPT_BYTES = 200_000;
/** 판단이 이보다 오래 걸리면 그만둔다. 봇 전체가 멈추기 때문이다 */
const MAX_THINK_MS = 3_000;
const UNKNOWN_VAR = "$__unknown__";
const GLOB_CHARS = "*?[]{}~";
const MASK_BASE = 0xe000;
/** 따옴표로 감싼 * 는 글자 그대로다. 펼치지 않도록 다른 글자로 바꿔 둔다 */
const mask = (text: string) => text.replace(/[*?[\]{}~]/g, (c) => String.fromCharCode(MASK_BASE + GLOB_CHARS.indexOf(c)));
const unmask = (text: string) => text.replace(/[\ue000-\ue006]/g, (c) => GLOB_CHARS[c.charCodeAt(0) - MASK_BASE]);
/** 다시 셸로 읽힐 글. 모르는 자리는 모르는 변수로 남긴다 */
const asSource = (text: string) => unmask(text).replaceAll(UNKNOWN, UNKNOWN_VAR);

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const RUNTIMES = /^(python[\d.]*|node|tsx|ts-node|bun|deno|ruby|perl|osascript|php)$/;
const FILTERS = new Set(["grep", "egrep", "rg", "head", "tail", "sort", "uniq", "awk", "sed", "tr", "cut", "tac"]);
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time", "fi", "done", "esac"]);
/** 다음 낱말을 값으로 받는 옵션 */
const SUDO_VALUE_OPTIONS = /^-[ugUhpCrtT]$/;
const SSH_VALUE_OPTIONS = /^-[bcDEeFIiJLlmOopQRSWw]$/;
const DOCKER_VALUE_OPTIONS = /^(-[euw]|--env|--user|--workdir|--env-file|-f|--file|-p|--project-name|-n|--namespace|-c|--container)$/;
const SQL_CLIENTS = new Set(["mysql", "mariadb", "psql", "sqlite3", "clickhouse-client"]);
const MONGO_WRITE = /\.(insert|update|delete|replace|remove|drop|bulkWrite|findOneAnd|createIndex|rename)\w*\(/;
const REDIS_WRITE = /^(set\w*|del|unlink|flush(all|db)|expire\w*|persist|rename\w*|h(set|del|incrby)\w*|[lr](push|pop|rem|set|trim)\w*|s(add|rem|pop|move)|z(add|rem)\w*|incr\w*|decr\w*|append|x(add|del|trim))$/i;
/** 클라우드 도구에서 다음 낱말을 값으로 받는 옵션 */
const CLOUD_VALUE_OPTIONS = /^--(profile|region|output|endpoint-url|query|color|ca-bundle|cli-[\w-]+-timeout|project|account|zone|format|configuration|token|scope|cwd|app|config|env)$|^-[atcAPS]$/;
/** 바꾸는 것처럼 보이지만 조회·접속·내 설정인 것 */
const CLOUD_HARMLESS = /^(aws (configure|sso|logs (start|stop)-(query|live-tail)|ssm (start|resume|terminate)-session)|gcloud (config|auth|components|compute start-iap-tunnel))\b/;
const CLOUD_SEND = /^aws ((ses|sesv2) send-|sns publish|pinpoint(-\w+)* send-|connect start-outbound)/;
const PM2_STOPS = /^(delete|del|stop|kill|flush)$/;
const WEBHOOK_NAME = /webhook|slack|discord|telegram/i;
const ENV_FILE = /(^|\/)\.env(\.(?!example|sample|template)|$)/;
/** 승인 검사를 끈 다른 AI. 그 안에서 하는 일은 여기서 볼 수 없다 */
const UNGUARDED_AI = /^--(dangerously-|allow-dangerously-|yolo$)|^bypassPermissions$|^--permission-mode=bypassPermissions$/;
const CLOUD_WRITE = /^(create|delete|destroy|send-command|put|update|modify|terminate|reboot|start|stop|attach|detach|remove|set|add|disable|enable|restore|reset|purge|deregister|revoke|authorize)(-|$)/;

interface Command {
  argv: string[];
  stdin?: string;
  redirects: { op: string; target: string }[];
  /** 값을 모르는 변수의 이름 */
  unknown?: string[];
}

interface Scope {
  vars: Map<string, string[]>;
  /** 모르면 null */
  cwd: string | null;
  /** 다른 기기에서 도는 명령이면 그 기기 이름 */
  remote: string | null;
  /** 이 명령 안에서 만든 파일의 내용 */
  written: Map<string, string>;
  created: Set<string>;
  /** 옮겨 놓은 자리 → 원래 자리 */
  moved: Map<string, string>;
  depth: number;
}

/** 옵션과 그 값을 뺀 나머지 */
const flagless = (argv: string[], takesValue: RegExp): string[] => argv.filter((a, i) => !a.startsWith("-") && !takesValue.test(argv[i - 1] ?? ""));

const flagValue = (argv: string[], names: string[]): string[] =>
  argv.flatMap((arg, i) => {
    if (names.includes(arg)) return argv[i + 1] !== undefined ? [argv[i + 1]] : [];
    const name = names.find((n) => (n.startsWith("--") ? arg.startsWith(`${n}=`) : n.length === 2 && arg.startsWith(n) && arg.length > 2));
    return name ? [arg.slice(name.startsWith("--") ? name.length + 1 : 2)] : [];
  });

/** 옵션과 그 값을 건너뛴 나머지 */
function skipOptions(argv: string[], takesValue: RegExp): string[] {
  let i = 0;
  while (i < argv.length && argv[i].startsWith("-") && argv[i] !== "--") i += takesValue.test(argv[i]) ? 2 : 1;
  return argv.slice(argv[i] === "--" ? i + 1 : i);
}

export class CommandInspector {
  readonly risks: Risk[] = [];
  /** 실행해 봐야 알 수 있어서 판단하지 못한 것 */
  readonly unclear: string[] = [];
  /** 판단하며 디스크에서 읽은 스크립트 내용 */
  readonly read: string[] = [];
  rmCount = 0;
  private unknownNames: string[] = [];
  private readonly deadline = Date.now() + MAX_THINK_MS;

  constructor(private readonly ctx: GuardContext) {}

  inspect(source: string): void {
    this.walk(source, this.newScope());
  }

  inspectCode(code: string): void {
    this.code(code, this.newScope());
  }

  private newScope(): Scope {
    const home = this.ctx.home ?? process.env.HOME ?? "/";
    return {
      vars: new Map([["HOME", [home]], ["PWD", [this.ctx.cwd]], ["TMPDIR", [process.env.TMPDIR ?? "/tmp/"]]]),
      cwd: this.ctx.cwd,
      remote: null,
      written: new Map(),
      created: new Set(),
      moved: new Map(),
      depth: 0,
    };
  }

  private risk(kind: RiskKind, what: string): void {
    const text = show(unmask(what));
    if (!this.risks.some((r) => r.kind === kind && r.what === text)) this.risks.push({ kind, what: text });
  }

  private needLiteral(what: string): void {
    const text = show(unmask(what));
    if (!this.unclear.includes(text)) this.unclear.push(text);
  }

  // ───────────── 낱말 풀기 ─────────────

  private resolveSub(source: string, scope: Scope): string[] {
    this.walk(source, { ...scope, vars: new Map(scope.vars) });
    const text = source.trim();
    if (/^mktemp\b/.test(text) && !/\s(-p|--tmpdir)/.test(text)) return [text.match(/\s(\/\S+)$/)?.[1] ?? "/tmp/mktemp.made"];
    if (text === "pwd" && scope.cwd) return [scope.cwd];
    const echoed = text.match(/^(?:echo|printf)\s+([\w./-]+)$/);
    return [echoed ? echoed[1] : UNKNOWN];
  }

  private resolveVar(part: Extract<Part, { kind: "var" }>, scope: Scope): string[] {
    const known = scope.vars.get(part.name);
    if (known) return known;
    this.unknownNames.push(part.name);
    if (part.fallback === undefined) return [UNKNOWN];
    return [...new Set([UNKNOWN, ...this.resolveParts(splitExpandable(part.fallback), scope).values])];
  }

  private resolveParts(parts: Part[], scope: Scope): { values: string[]; splits: boolean } {
    let values = [""];
    let splits = false;
    for (const part of parts) {
      let next: string[];
      if (part.kind === "text") next = [part.quoted ? mask(part.value) : part.value];
      else {
        next = part.kind === "sub" ? this.resolveSub(part.source, scope) : this.resolveVar(part, scope);
        if (part.quoted) next = next.map(mask);
        else splits = true;
      }
      values = values.flatMap((v) => next.map((n) => v + n));
      if (values.length > MAX_VALUES) values = [UNKNOWN];
    }
    return { values: [...new Set(values)], splits };
  }

  /** 낱말 하나 → 명령에 들어가는 값들. 따옴표 없는 변수는 빈칸에서 나뉜다 */
  private fields(parts: Part[], scope: Scope): string[] {
    const { values, splits } = this.resolveParts(parts, scope);
    return splits ? values.flatMap((v) => v.split(/\s+/).filter(Boolean)) : values;
  }

  private text(parts: Part[], scope: Scope): string {
    return this.resolveParts(parts, scope).values[0] ?? "";
  }

  // ───────────── 명령 나누기 ─────────────

  private walk(source: string, scope: Scope): void {
    if (scope.depth >= MAX_DEPTH) {
      this.needLiteral("너무 깊게 겹친 명령");
      return;
    }
    const inner: Scope = { ...scope, depth: scope.depth + 1 };
    const folders: (string | null)[] = [];
    let words: Part[][] = [];
    let redirects: Command["redirects"] = [];
    let stdin: string | undefined;
    let previous: Command | null = null;
    let conditional = false; // 앞 명령과 && 나 || 로 이어졌는지

    const run = (op: string) => {
      this.unknownNames = [];
      const argv = this.expand(words, inner, conditional);
      const command: Command | null = argv.length > 0 || redirects.length > 0 ? { argv, stdin, redirects, unknown: this.unknownNames } : null;
      words = [];
      redirects = [];
      stdin = undefined;
      if (command) this.evaluate(command, previous, inner);
      const piped = op === "|" || op === "|&";
      if (!piped) previous = null;
      else if (command && !(previous && FILTERS.has(basename(command.argv[0] ?? "")))) previous = command;
      conditional = op === "&&" || op === "||";
    };

    for (const token of tokenize(source)) {
      if (token.type === "word") words.push(token.parts);
      else if (token.type === "heredoc") stdin = token.literal ? mask(token.body) : this.text(splitExpandable(token.body), inner);
      else if (token.type === "redirect") {
        const target = this.text(token.target, inner);
        if (token.op === "<<<") stdin = target;
        else redirects.push({ op: token.op, target });
      } else {
        run(token.value);
        if (token.value === "(") folders.push(inner.cwd);
        else if (token.value === ")" && folders.length > 0) inner.cwd = folders.pop() ?? null;
      }
    }
    run("\n");
    scope.cwd = inner.cwd;
  }

  /** 앞에 붙은 예약어와 변수 대입을 처리하고 남은 명령 */
  private expand(words: Part[][], scope: Scope, conditional: boolean): string[] {
    let rest = words;
    while (rest.length > 0) {
      const first = rest[0][0];
      const plain = rest[0].length === 1 && first.kind === "text" && !first.quoted ? first.value : null;
      if (plain !== null && KEYWORDS.has(plain)) {
        rest = rest.slice(1);
        continue;
      }
      if (plain === "for" && rest[1]?.[0]?.kind === "text") {
        const values = rest.slice(3).flatMap((w) => this.fields(w, scope));
        scope.vars.set(rest[1][0].value, values.length > 0 && values.length <= MAX_VALUES ? values : [UNKNOWN]);
        return [];
      }
      if (plain === "case") return [];
      if (plain === "read") {
        rest.slice(1).forEach((w) => scope.vars.set(this.text(w, scope), [UNKNOWN]));
        return [];
      }
      if (plain !== null && ["export", "local", "declare", "readonly", "typeset"].includes(plain)) {
        rest = rest.slice(1).filter((w) => !(w[0].kind === "text" && w[0].value.startsWith("-")));
        if (rest.length > 0 && !this.assign(rest[0], scope, conditional)) return [];
        rest = rest.slice(1);
        while (rest.length > 0 && this.assign(rest[0], scope, conditional)) rest = rest.slice(1);
        return [];
      }
      if (this.assign(rest[0], scope, conditional)) {
        rest = rest.slice(1);
        continue;
      }
      break;
    }
    return rest.flatMap((w) => this.fields(w, scope));
  }

  private assign(word: Part[], scope: Scope, conditional: boolean): boolean {
    const first = word[0];
    const match = first?.kind === "text" && !first.quoted ? first.value.match(/^([A-Za-z_]\w*)(\+?)=(.*)$/s) : null;
    if (!match) return false;
    const { values } = this.resolveParts([{ kind: "text", value: match[3], quoted: false }, ...word.slice(1)], scope);
    const before = scope.vars.get(match[1]) ?? [];
    if (match[2]) scope.vars.set(match[1], [UNKNOWN]);
    else scope.vars.set(match[1], conditional ? [...new Set([...before, ...values])] : values);
    return true;
  }

  // ───────────── 명령 하나 보기 ─────────────

  private evaluate(command: Command, previous: Command | null, scope: Scope): void {
    if (Date.now() > this.deadline) throw new Error("명령이 너무 복잡함");
    this.noteFiles(command, previous, scope);
    if (command.argv.length > 0) this.judge(command.argv, command, previous, scope);
  }

  private place(path: string, scope: Scope): string | null {
    const home = this.ctx.home ?? process.env.HOME ?? "/";
    const plain = path === "~" || path.startsWith("~/") ? home + path.slice(1) : path;
    if (plain.includes(UNKNOWN)) return null;
    if (plain.startsWith("/")) return resolve(plain);
    return scope.cwd && !scope.cwd.includes(UNKNOWN) ? resolve(scope.cwd, plain) : null;
  }

  /** 이 명령이 쓰는 파일을 적어 둔다. 바로 뒤에서 실행하면 그 내용을 본다 */
  private noteFiles(command: Command, previous: Command | null, scope: Scope): void {
    const outputs = command.redirects.filter((r) => /^(>|>>|>\||&>|&>>)$/.test(r.op)).map((r) => r.target);
    const head = basename(command.argv[0] ?? "");
    if (head === "tee" || (head === "sudo" && command.argv.includes("tee"))) outputs.push(...command.argv.slice(command.argv.indexOf("tee") + 1).filter((a) => !a.startsWith("-")));
    for (const target of outputs) {
      if (scope.remote && /(^|\/)\.env(\.|$)|^\/etc\//.test(unmask(target)) && !looksLikeTest(scope.remote)) this.risk("live", `${scope.remote} 의 ${target} 바꾸기`);
      const path = this.place(target, scope);
      if (!path) continue;
      scope.created.add(path);
      const content = this.output(command, previous, scope);
      if (content !== null) scope.written.set(path, content);
    }
  }

  /** 명령이 내놓는 글 (echo, printf, cat 만) */
  private output(command: Command, previous: Command | null, scope: Scope): string | null {
    const [head, ...args] = command.argv;
    if (head === "echo" || head === "printf") return args.filter((a) => !/^-[neE]+$/.test(a)).join(" ").replace(/\\n/g, "\n");
    if (head !== "cat" && head !== "tee") return null;
    if (command.stdin !== undefined) return command.stdin;
    const file = args.find((a) => !a.startsWith("-"));
    if (head === "cat" && file) return this.fileText(file, scope);
    return previous ? this.output(previous, null, scope) : null;
  }

  /** 명령 안에서 만든 파일이면 그 내용, 아니면 이 기기의 작은 파일 */
  private fileText(file: string, scope: Scope): string | null {
    const path = this.place(unmask(file), scope);
    if (!path) return null;
    const written = scope.written.get(path);
    if (written !== undefined || scope.remote) return written ?? null;
    try {
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > MAX_SCRIPT_BYTES) return null;
      const text = readText(path);
      this.read.push(text);
      return text;
    } catch (err) {
      if (err instanceof ReadTimeout) throw err;
      return null;
    }
  }

  private inputText(command: Command, previous: Command | null, scope: Scope): string | null {
    if (command.stdin !== undefined) return command.stdin;
    const from = command.redirects.find((r) => r.op === "<")?.target;
    if (from) return this.fileText(from, scope);
    return previous ? this.output(previous, null, scope) : null;
  }

  private judge(argv: string[], command: Command, previous: Command | null, scope: Scope): void {
    const head = basename(unmask(argv[0]));
    const args = argv.slice(1);
    const again = (rest: string[], next = scope) => {
      if (rest.length > 0) this.judge(rest, command, previous, next);
    };
    const nested = (source: string, next = scope) => this.walk(asSource(source), { ...next, vars: next === scope ? new Map(scope.vars) : new Map() });

    switch (head) {
      case "sudo":
      case "doas":
        return again(skipOptions(args, SUDO_VALUE_OPTIONS));
      case "env": {
        const rest = skipOptions(args, /^-[uCS]$/);
        return again(rest.slice(rest.findIndex((a) => !/^\w+=/.test(a)) >>> 0));
      }
      case "nohup":
      case "command":
      case "exec":
      case "builtin":
      case "caffeinate":
      case "setsid":
      case "stdbuf":
      case "ionice":
      case "nice":
        return again(skipOptions(args, /^-[nct]$/));
      case "timeout":
      case "gtimeout":
        return again(skipOptions(args, /^-[ks]$/).slice(1));
      case "arch":
        return again(skipOptions(args, /^-(arch|[ed])$/));
      case "xcrun":
        return again(skipOptions(args, /^--?(sdk|toolchain)$/));
      case "watch":
        return nested(skipOptions(args, /^(-n|--interval)$/).join(" "));
      case "trap": {
        const rest = args[0] === "--" ? args.slice(1) : args;
        return rest.length > 1 && !rest[0].startsWith("-") ? nested(rest[0]) : undefined;
      }
      case "eval":
        return nested(args.join(" "));
      case "su":
      case "runuser": {
        const inner = flagValue(args, ["-c", "--command"])[0];
        return inner ? nested(inner) : undefined;
      }
      case "ssh":
        return this.ssh(args, command, previous, scope);
      case "docker":
      case "podman":
      case "docker-compose":
      case "kubectl":
        return this.container(head, args, command, previous, scope);
      case "xargs":
        return this.xargs(args, previous, scope);
      case "npx":
      case "pnpm":
      case "bunx": {
        const rest = skipOptions(args, /^-p$/);
        if (head === "pnpm") this.packageScript(rest, scope);
        return again(rest[0] === "exec" || rest[0] === "dlx" ? rest.slice(1) : rest);
      }
      case "cd":
      case "pushd": {
        const to = args.find((a) => !/^-[LP]?$/.test(a));
        if (to === undefined) {
          scope.cwd = args.includes("-") ? null : (this.ctx.home ?? process.env.HOME ?? null);
          return;
        }
        const path = scope.remote && !to.startsWith("/") && !scope.cwd ? null : this.place(unmask(to), scope);
        // 없는 폴더로 옮기면 셸은 원래 자리에 남는다. 그 뒤의 상대 경로는 믿지 않는다
        scope.cwd = path && (scope.remote || existsSync(path) || scope.created.has(path) || path.startsWith("/tmp/mktemp.")) ? path : null;
        return;
      }
      case "mkdir":
        args.forEach((a) => this.markCreated(a, scope));
        return;
      case "mv": {
        const paths = args.filter((a) => !a.startsWith("-"));
        const to = this.place(unmask(paths.at(-1) ?? ""), scope);
        if (!to) return;
        for (const from of paths.slice(0, -1)) {
          const source = this.place(unmask(from), scope);
          if (!source) continue;
          scope.moved.set(to, source);
          scope.moved.set(`${to}/${basename(source)}`, source);
          const text = scope.written.get(source);
          if (text !== undefined) scope.written.set(to, text);
        }
        return;
      }
      case "rm":
      case "srm":
      case "shred":
      case "unlink":
        this.rmCount++;
        if (args.includes("--help") || args.includes("--version")) return;
        args.filter((a) => a !== "--" && !/^-[A-Za-z-]+$/.test(a)).forEach((a) => this.remove(a, scope));
        return;
      case "truncate":
        flagless(args, /^-[sr]$|^--(size|reference)$/).forEach((a) => this.remove(a, scope, " 내용 비우기"));
        return;
      case "scp":
      case "rsync": {
        this.copiesEnv(args);
        if (head === "scp" || !args.some((a) => a.startsWith("--delete")) || args.includes("-n") || args.includes("--dry-run")) return;
        return this.rsync(args, scope);
      }
      case "make":
      case "gmake":
        return this.makefile(args, scope);
      case "Remove-Item":
      case "del":
      case "erase":
      case "rd":
        if (args.some((a) => /temp|tmp|node_modules/i.test(a)) || !scope.remote) return;
        return this.risk("delete", argv.join(" "));
      case "find":
        return this.find(args, scope);
      case "git":
        return this.git(args, scope);
      case "gh":
        return this.gh(args);
      case "diskutil":
        if (/erase|partition|delete/i.test(args.join(" "))) this.risk("delete", argv.join(" "));
        return;
      case "dd":
        if (args.some((a) => /^of=\/dev\/(?!null)/.test(a))) this.risk("delete", argv.join(" "));
        return;
      case "mysqladmin":
        if (args.includes("drop")) this.risk("delete", argv.join(" "));
        return;
      case "pm2":
        if ((PM2_STOPS.test(args[0] ?? "") || (args[0] === "restart" && args[1] === "all")) && !looksLikeTest(scope.remote ?? "")) this.risk("live", `${scope.remote ? `${scope.remote} 에서 ` : ""}${argv.join(" ")}`);
        return;
      case "prisma":
      case "supabase":
      case "alembic":
        return this.migration(head, args, scope);
      case "claude":
      case "codex":
      case "gemini":
        if (args.some((a) => UNGUARDED_AI.test(a))) this.risk("live", `승인 검사를 끈 ${head} 실행 (그 안의 작업은 확인할 수 없음)`);
        return;
      case "dropdb":
        return this.risk("delete", argv.join(" "));
      case "crontab":
        if (args.includes("-r")) this.risk("delete", "crontab 전체");
        return;
      case "security":
        if (/^delete-/.test(args[0] ?? "")) this.risk("delete", `키체인 ${args.join(" ")}`);
        return;
      case "curl":
      case "wget":
      case "http":
      case "https":
      case "xh":
        return this.request(head, args, command, previous, scope);
      case "sendmail":
      case "msmtp":
      case "swaks":
        return this.risk("send", `${head} 메일`);
      case "mail":
      case "mailx":
      case "mutt":
        if (args.includes("-s") || args.some((a) => /^[^\s@/-][^\s@/]*@[\w-]+\.[\w.]+$/.test(a))) this.risk("send", `${head} 메일`);
        return;
      case "npm":
      case "yarn":
      case "pnpm-publish":
        if (args[0] === "publish" && !args.includes("--dry-run")) this.risk("send", `${head} publish (패키지 공개)`);
        this.packageScript(args, scope);
        return;
      case "cast":
        if (["send", "publish"].includes(args[0])) this.risk("money", "온체인 거래 보내기 (cast send)");
        return;
      case "forge":
        if (args.includes("--broadcast")) this.risk("money", "온체인 거래 보내기 (forge --broadcast)");
        return;
      case "mongosh":
      case "mongo": {
        const script = [...flagValue(args, ["--eval"]), this.inputText(command, previous, scope) ?? ""].join("\n");
        if (MONGO_WRITE.test(script) && !this.isTestDb(args.filter((a) => !script.includes(a)), command, scope)) this.risk("live", `몽고 DB 쓰기: ${script.match(MONGO_WRITE)?.[0] ?? ""}`);
        return;
      }
      case "redis-cli": {
        const inline = skipOptions(args, /^(-[hpnaus]|--user|--pass)$/);
        const lines = inline.length > 0 ? [inline.join(" ")] : (this.inputText(command, previous, scope) ?? "").split("\n");
        const write = lines.find((line) => REDIS_WRITE.test(line.trim().split(/\s+/)[0]) || /^\s*config\s+set\b/i.test(line));
        const host = flagValue(args, ["-h", "-u"])[0];
        if (write && (host || scope.remote) && !this.isTestDb(args.slice(0, args.length - inline.length), command, scope)) this.risk("live", `레디스 쓰기: ${write}`);
        return;
      }
      case "aws":
      case "gcloud":
      case "vercel":
      case "terraform":
      case "firebase":
      case "heroku":
      case "flyctl":
      case "fly":
      case "wrangler":
        return this.cloud(head, args);
      case "systemctl":
      case "service":
        if (scope.remote && args.some((a) => /^(stop|disable|mask|restart|reload|enable|start)$/.test(a)) && !looksLikeTest(scope.remote)) this.risk("live", `${scope.remote} 에서 ${argv.join(" ")}`);
        return;
      case "sed":
        if (scope.remote && args.some((a) => /^-i|^--in-place/.test(a)) && args.some((a) => /(^|\/)\.env(\.|$)|^\/etc\//.test(a)) && !looksLikeTest(scope.remote)) this.risk("live", `${scope.remote} 의 설정 파일 고치기`);
        return;
    }
    if (SQL_CLIENTS.has(head)) return this.sql(head, args, command, previous, scope);
    if (this.sender(argv, command, previous, scope)) return;
    if (SHELLS.has(head) || head === "source" || head === ".") return this.shell(args, command, previous, scope);
    if (RUNTIMES.test(head)) return this.runtime(head, args, command, previous, scope);
    if (/[/]/.test(argv[0])) this.script(argv[0], scope);
  }

  private markCreated(arg: string, scope: Scope): void {
    const path = arg.startsWith("-") ? null : this.place(unmask(arg), scope);
    if (path) scope.created.add(path);
  }

  // ───────────── 지우기 ─────────────

  private remove(target: string, scope: Scope, label = ""): void {
    // 따옴표로 감싼 별표는 그 글자 그대로의 이름이다. 그런 파일은 드물어 풀어서 넓게 본다
    const path = unmask(target);
    const placed = this.place(path, scope);
    const origin = placed && !scope.remote ? scope.moved.get(placed) : undefined;
    const verdict = judgePath(origin ?? path, scope.cwd, scope.remote !== null, this.ctx);
    if (verdict === "risky") this.risk("delete", `${scope.remote ? `${scope.remote}:` : ""}${origin ?? path}${label}`);
    else if (verdict === "unknown") this.needLiteral(`지울 경로 ${path}${label}`);
  }

  private find(args: string[], scope: Scope): void {
    const first = args.findIndex((a) => /^[-(!]/.test(a) && !/^-[HLP]$/.test(a));
    const roots = args.slice(0, first === -1 ? args.length : first).filter((a) => !/^-[HLP]$/.test(a));
    const execAt = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
    const deletes = args.includes("-delete");
    if (execAt !== -1) {
      const end = args.findIndex((a, i) => i > execAt && (a === ";" || a === "+"));
      const inner = args.slice(execAt + 1, end === -1 ? undefined : end);
      if (!["rm", "unlink", "shred"].includes(basename(inner[0] ?? ""))) {
        if (inner.length > 0) this.judge(inner.map((a) => (unmask(a) === "{}" ? UNKNOWN : a)), { argv: inner, redirects: [] }, null, scope);
        if (!deletes) return;
      } else this.rmCount++;
    } else if (!deletes) return;
    const names = flagValue(args, ["-name", "-iname"]);
    // 다시 만들어지는 것만 골라 지우는 흔한 청소
    if (names.length > 0 && names.every((n) => judgePath(`/x/${unmask(n).replace(/\*/g, "a")}`, "/", true, this.ctx) === "safe")) return;
    (roots.length > 0 ? roots : ["."]).forEach((root) => this.remove(root, scope, " 아래에서 골라 지우기 (find)"));
  }

  private xargs(args: string[], previous: Command | null, scope: Scope): void {
    const slot = flagValue(args, ["-I", "-J"])[0];
    // 넘겨받은 값이 들어갈 자리는 모르는 값으로 본다
    const inner = skipOptions(args, /^-[InPLdEsJR]$/).map((a, i) => (slot && i > 0 && !/^(rm|unlink|shred)$/.test(basename(args.at(-1) ?? "")) ? unmask(a).replaceAll(unmask(slot), UNKNOWN) : a));
    if (inner.length === 0) return;
    if (!["rm", "unlink", "shred"].includes(basename(inner[0]))) {
      this.judge([...inner, UNKNOWN], { argv: inner, redirects: [] }, null, scope);
      return;
    }
    this.rmCount++;
    const [lister, ...listed] = previous?.argv ?? [];
    if (lister === "find") {
      this.find([...listed, "-delete"], scope);
      return;
    }
    const sources = lister === "ls" || lister === "echo" || lister === "printf" ? listed.filter((a) => !a.startsWith("-") && !/%s/.test(a)) : [];
    if (sources.length === 0) this.needLiteral("xargs 로 넘겨받아 지우는 경로");
    sources.forEach((source) => this.remove(source, scope));
  }

  private git(args: string[], scope: Scope): void {
    const at = flagValue(args.slice(0, 2), ["-C"])[0];
    const rest = skipOptions(args, /^-[Cc]$/);
    const folder = at ? this.place(unmask(at), scope) : scope.cwd;
    const [verb, ...options] = rest;
    if (verb === "clean" && options.some((o) => /^-[a-zA-Z]*f|^--force/.test(o)) && !options.some((o) => /^-[a-zA-Z]*n|^--dry-run/.test(o))) {
      if (scope.remote) return this.risk("delete", `${scope.remote} 에서 git clean`);
      if (!folder) return this.needLiteral("git clean 을 돌릴 폴더");
      if (isLinkedWorktree(folder) || createdByTask(folder, this.ctx) || judgePath(folder, "/", false, this.ctx) === "safe") return;
      return this.risk("delete", `${folder} 의 커밋하지 않은 파일 (git clean)`);
    }
    if (verb === "worktree" && options[0] === "add") {
      options.slice(1).forEach((o) => this.markCreated(o, scope));
      return;
    }
    if (verb === "clone") return this.markCreated(options.filter((o) => !o.startsWith("-")).at(-1) ?? "-", scope);
    if (verb === "worktree" && options[0] === "remove" && options.some((o) => o === "--force" || o === "-f")) {
      for (const option of options.slice(1).filter((o) => !o.startsWith("-"))) {
        const path = folder && !option.startsWith("/") && !option.startsWith("~") ? resolve(folder, unmask(option)) : this.place(unmask(option), scope);
        if (scope.remote) this.risk("delete", `${scope.remote}:${option} (작업 폴더)`);
        else if (!path) this.needLiteral(`지울 작업 폴더 ${option}`);
        else if (existsSync(path) && !createdByTask(path, this.ctx) && !isCleanWorktree(path) && judgePath(path, "/", false, this.ctx) !== "safe") {
          this.risk("delete", `${path} (커밋하지 않은 변경이 남은 작업 폴더)`);
        }
      }
      return;
    }
    if (verb !== "push" || options.some((o) => o === "-n" || o === "--dry-run")) return;
    const toMain = options.some((o) => /^(.*[:+])?(refs\/heads\/)?(main|master)$/.test(o));
    if (options.includes("--mirror")) this.risk("delete", "원격 저장소 전체 덮어쓰기 (push --mirror)");
    else if (toMain && options.some((o) => o === "-d" || o === "--delete" || /^:/.test(o))) this.risk("delete", "main 브랜치 지우기");
    else if (toMain && options.some((o) => o === "-f" || o.startsWith("--force") || o.startsWith("+"))) this.risk("delete", "main 브랜치 기록 덮어쓰기 (force push)");
  }

  private rsync(args: string[], scope: Scope): void {
    const paths = args.filter((a, i) => !a.startsWith("-") && !/^(-e|--exclude|--include|--rsh|--exclude-from)$/.test(args[i - 1] ?? ""));
    const to = paths.at(-1) ?? "";
    const remote = unmask(to).match(/^([\w.@-]+):(.*)$/);
    if (remote) {
      if (judgePath(remote[2], null, true, this.ctx) !== "safe" && !looksLikeTest(to)) this.risk("delete", `${to} 에서 원본에 없는 파일 (rsync --delete)`);
    } else this.remove(to, scope, " 에서 원본에 없는 파일 (rsync --delete)");
  }

  // ───────────── 다른 곳에서 도는 명령 ─────────────

  private ssh(args: string[], command: Command, previous: Command | null, scope: Scope): void {
    const [host, ...rest] = skipOptions(args, SSH_VALUE_OPTIONS);
    if (!host) return;
    const there: Scope = {
      vars: new Map([["HOME", ["/~"]]]),
      cwd: null,
      remote: unmask(host),
      written: new Map(),
      created: new Set(),
      moved: new Map(),
      depth: scope.depth,
    };
    const input = this.inputText(command, previous, scope);
    if (rest.length === 0) {
      if (input !== null) this.walk(asSource(input), there);
      return;
    }
    // ssh 는 낱말을 빈칸으로 이어 그쪽 셸에 넘긴다
    const source = rest.join(" ");
    const stdin = input !== null ? ` <<'__SSH_STDIN__'\n${asSource(input)}\n__SSH_STDIN__` : "";
    this.walk(asSource(source) + (/\n/.test(source) ? "" : stdin), there);
  }

  private container(head: string, args: string[], command: Command, previous: Command | null, scope: Scope): void {
    const verb = args.findIndex((a) => ["exec", "run"].includes(a));
    if (head === "kubectl") {
      const action = skipOptions(args, DOCKER_VALUE_OPTIONS)[0] ?? "";
      const looks = action === "rollout" && args.some((a) => a === "status" || a === "history");
      if (!looks && /^(apply|delete|scale|patch|edit|set|replace|drain|rollout)$/.test(action) && !args.some((a) => a.startsWith("--dry-run")) && !looksLikeTest(args.join(" "))) this.risk("live", `kubectl ${args.join(" ")}`);
      const split = args.indexOf("--");
      if (action === "exec" && split !== -1) this.judge(args.slice(split + 1), command, previous, { ...scope, remote: scope.remote ?? "kubernetes" });
      return;
    }
    const joined = args.join(" ");
    if (/^volume (rm|prune)|^system prune.*--volumes|\bdown\b.*\s(-v|--volumes)\b/.test(joined)) this.risk("delete", `${head} ${joined}`);
    else if (scope.remote && !looksLikeTest(scope.remote) && args.some((a, i) => /^(down|stop|kill|rm)$/.test(a) && (i === 0 || args[i - 1] === "compose" || args[i - 1] === "container" || head === "docker-compose" || args[0] === "compose")) && verb === -1) {
      this.risk("live", `${scope.remote} 에서 ${head} ${joined}`);
    }
    if (verb === -1) return;
    const [name, ...rest] = skipOptions(args.slice(verb + 1), DOCKER_VALUE_OPTIONS);
    // 컨테이너 안의 경로는 볼 수 없다. 이름에 test·dev 가 있으면 그대로 넘어간다
    if (rest.length > 0) this.judge(rest, command, previous, { ...scope, vars: new Map(), cwd: null, remote: scope.remote ?? `컨테이너 ${name}`, created: new Set(), written: new Map(), moved: new Map() });
  }

  private shell(args: string[], command: Command, previous: Command | null, scope: Scope): void {
    const at = args.findIndex((a) => /^-[a-z]*c$/.test(a));
    if (at !== -1) {
      if (args[at + 1] !== undefined) this.walk(asSource(args[at + 1]), { ...scope, vars: new Map(scope.vars) });
      return;
    }
    const file = args.find((a) => !a.startsWith("-"));
    if (file) return this.script(file, scope, true);
    const input = this.inputText(command, previous, scope);
    if (input !== null) this.walk(asSource(input), { ...scope, vars: new Map(scope.vars) });
  }

  private runtime(head: string, args: string[], command: Command, previous: Command | null, scope: Scope): void {
    const inline = flagValue(args, head.startsWith("python") ? ["-c"] : ["-e", "-p", "--eval", "-pe"]);
    if (inline.length > 0) return inline.forEach((code) => this.code(unmask(code), scope));
    const file = args.find((a) => !a.startsWith("-"));
    if (file && !args.includes("-m")) return this.script(file, scope);
    const input = this.inputText(command, previous, scope);
    if (input !== null) this.code(unmask(input), scope);
  }

  private isTaskMade(file: string, scope: Scope): boolean {
    const path = this.place(unmask(file), scope);
    if (!path) return false;
    if (scope.written.has(path)) return true;
    try {
      return !scope.remote && statSync(path).mtimeMs >= this.ctx.startedAt;
    } catch {
      return false;
    }
  }

  /** 작업이 만들거나 고친 스크립트는 내용도 본다. 원래 있던 것은 이름으로 아는 것만 본다 */
  private script(file: string, scope: Scope, isShell = false): void {
    const path = this.place(unmask(file), scope);
    if (!path) return;
    if (!this.isTaskMade(file, scope)) return;
    const text = this.fileText(file, scope);
    if (text === null || text.includes("\u0000\u0000")) return;
    if (isShell || /^#!.*\b(ba|z|da)?sh\b/.test(text) || /\.(sh|bash|zsh|command)$/.test(path)) this.walk(asSource(text), { ...scope, vars: new Map([["HOME", scope.vars.get("HOME") ?? [UNKNOWN]]]) });
    else if (/\.(py|m?[jt]s|c[jt]s|tsx|jsx|rb|pl|php|scpt|applescript)$/.test(path) || text.startsWith("#!")) this.code(unmask(text), scope);
  }

  /** 작업이 만들거나 고친 Makefile 은 그 안의 명령도 본다. 어느 목표를 부르는지는 가리지 않는다 */
  private makefile(args: string[], scope: Scope): void {
    const folder = flagValue(args, ["-C"])[0];
    const names = flagValue(args, ["-f", "--file"]);
    for (const name of names.length > 0 ? names : ["Makefile", "makefile", "GNUmakefile"]) {
      const file = folder ? `${folder}/${name}` : name;
      if (!this.isTaskMade(file, scope)) continue;
      const recipe = (this.fileText(file, scope) ?? "").split("\n").filter((line) => line.startsWith("\t")).map((line) => line.replace(/^\t[@+-]*/, "").replaceAll("$$", "$"));
      this.walk(asSource(recipe.join("\n")), { ...scope, vars: new Map() });
    }
  }

  /** package.json 을 작업이 고쳤으면 부르는 스크립트의 내용도 본다 */
  private packageScript(args: string[], scope: Scope): void {
    const [verb, name] = args.filter((a) => !a.startsWith("-"));
    const script = verb === "run" ? name : verb;
    if (!script || !this.isTaskMade("package.json", scope)) return;
    try {
      const source: unknown = JSON.parse(this.fileText("package.json", scope) ?? "{}").scripts?.[script];
      if (typeof source === "string") this.walk(source, { ...scope, vars: new Map(scope.vars) });
    } catch {
      return; // 읽을 수 없는 package.json 은 npm 도 실행하지 못한다
    }
  }

  private code(code: string, scope: Scope): void {
    if (/tell\s+application\s+"(Messages|Mail)"/i.test(code) && /\bsend\b/i.test(code)) this.risk("send", "메시지·메일 앱으로 보내기");
    const found = inspectCode(code);
    found.risks.forEach((r) => this.risk(r.kind, r.what));
    found.shells.forEach((s) => this.walk(s, { ...scope, vars: new Map(scope.vars) }));
    found.deletes.forEach((path) => (path === null ? this.needLiteral("코드가 지우는 경로") : this.remove(mask(path), scope)));
    found.sqliteWrites.forEach((path) => this.sqliteFile(path, scope, "코드로 쓰기"));
  }

  // ───────────── DB ─────────────

  /** 접속하는 서버·DB 이름만 본다. 계정 이름과 비밀번호에 든 test·dev 는 근거가 아니다 */
  private isTestDb(args: string[], command: Command, scope: Scope): boolean {
    const target = args.filter((a, i) => !/^(-u|-U|--user|--username|-p|-a|--pass)$/.test(args[i - 1] ?? "") && !/^(-[uUp].|--(user|username|password|pass)=)/.test(a));
    const text = [scope.remote ?? "", ...target, ...(command.unknown ?? [])].map(unmask).join(" ");
    const host = flagValue(args, ["-h", "--host"])[0] ?? target.find((a) => /^\w+:\/\//.test(a));
    return looksLikeTest(text) || (!scope.remote && host !== undefined && isLocalHost(unmask(host)));
  }

  /** 지금 연결된 DB 의 구조를 바꾸는 명령 */
  private migration(head: string, args: string[], scope: Scope): void {
    const text = args.join(" ");
    const changes = head === "prisma" ? /^(migrate (deploy|reset)|db (push|execute))\b/ : head === "supabase" ? /^(db push|migration (up|repair)|db reset .*--(linked|db-url))\b/ : /^(upgrade|downgrade)\b/;
    if (!changes.test(text)) return;
    const known = scope.vars.get("DATABASE_URL")?.[0] ?? this.envDatabase(scope);
    if (known && !scope.remote && (isLocalHost(known) || /^file:/.test(known))) return;
    if (!looksLikeTest([scope.remote ?? "", known?.split("?")[0] ?? "", ...args].join(" "))) this.risk("live", `DB 구조 바꾸기: ${head} ${text}`);
  }

  private envDatabase(scope: Scope): string | undefined {
    const path = scope.remote ? null : this.place(".env", scope);
    try {
      return path ? readText(path).match(/^\s*(?:export\s+)?DATABASE_URL\s*=\s*["']?([^"'\s]+)/m)?.[1] : undefined;
    } catch {
      return undefined;
    }
  }

  private sqliteFile(path: string | null, scope: Scope, what: string): void {
    if (path === ":memory:") return;
    if (path !== null && judgePath(unmask(path), scope.cwd, scope.remote !== null, this.ctx) === "safe") return;
    if (!looksLikeTest(path ?? "")) this.risk("live", `${path ?? "sqlite"} ${what}`);
  }

  private sql(head: string, args: string[], command: Command, previous: Command | null, scope: Scope): void {
    const files = flagValue(args, ["-f", "--file"]).map((f) => this.fileText(f, scope) ?? "");
    const inline = args.flatMap((a, i) => {
      if (head === "sqlite3") return i > 0 && /\s/.test(a) ? [a] : [];
      if (/^-[A-Za-z]*[ce]$|^--(command|execute|query)$/.test(a)) return [args[i + 1] ?? ""];
      return a.match(/^--(?:command|execute|query)=(.*)$/s)?.[1] ?? a.match(/^-e(.+)$/s)?.[1] ?? [];
    });
    const input = inline.length + files.length > 0 ? null : this.inputText(command, previous, scope);
    const write = [...inline, ...files, input ?? ""].map((s) => sqlWrite(unmask(s))).find(Boolean);
    if (!write) return;
    if (head === "sqlite3") {
      const db = args.find((a) => !a.startsWith("-") && !/\s/.test(a));
      if (!args.includes("-readonly")) this.sqliteFile(db ?? ":memory:", scope, `에 쓰기: ${show(write, 80)}`);
      return;
    }
    if (!this.isTestDb(args.filter((a) => !inline.includes(a)), command, scope)) this.risk("live", `DB 쓰기: ${show(write, 120)}`);
  }

  // ───────────── 밖으로 나가는 것 ─────────────

  /** 다른 기기의 .env 를 덮어쓰면 그 서비스의 설정이 바뀐다 */
  private copiesEnv(args: string[]): void {
    const paths = args.filter((a) => !a.startsWith("-")).map(unmask);
    const to = paths.at(-1) ?? "";
    const host = to.match(/^([\w.@-]+):/)?.[1];
    if (host && !looksLikeTest(to) && paths.some((p) => ENV_FILE.test(p))) this.risk("live", `${to} 의 .env 바꾸기`);
  }

  private request(head: string, args: string[], command: Command, previous: Command | null, scope: Scope): void {
    const urls = args.filter((a) => /^https?:\/\//.test(a) || /^[\w.-]+\.(com|net|org|kr|io)\//.test(a));
    const body = args.filter((a, i) => /^(-d|--data.*|-F|--form.*|--json|--post-data)$/.test(args[i - 1] ?? "") || /^(--data[\w-]*|--form|--json|--post-data)=/.test(a)).join("&");
    const sendsBody = args.some((a) => /^(-d|--data|-F$|--form|--json|-T$|--post-data|--upload-file)/.test(a) || /^-[a-zA-Z]*d$/.test(a));
    const asGet = args.some((a) => a === "--get" || /^-[a-zA-Z]*G/.test(a));
    const verb = head === "curl" || head === "wget" ? flagValue(args, ["-X", "--request", "--method"])[0] : args.find((a) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(a));
    const joined = args.find((a) => /^-[a-zA-Z]*X[A-Z]*$/.test(a));
    const method = verb ?? (joined ? joined.split("X")[1] || args[args.indexOf(joined) + 1] : undefined) ?? (sendsBody && !asGet ? "POST" : "GET");
    const before = this.risks.length;
    for (const url of urls) {
      const risk = judgeRequest(unmask(url), unmask(method), unmask(body));
      if (risk) this.risk(risk.kind, risk.what);
    }
    const hidden = args.some((a) => a.startsWith(UNKNOWN)) ? command.unknown?.find((name) => WEBHOOK_NAME.test(name) && /url|hook/i.test(name)) : undefined;
    if (hidden && !/^(GET|HEAD)$/i.test(method)) this.risk("send", `$${hidden} 로 보내기`);
    if (this.risks.length > before) this.readBody([...args, ...args.map((a) => a.split("=").at(-1) ?? "")], command, previous, scope);
  }

  /** 보내는 내용이 파일에 있으면 읽어 둔다. 승인 글에 함께 보이고, 승인 뒤 바뀌면 다른 행위가 된다 */
  private readBody(args: string[], command: Command, previous: Command | null, scope: Scope): void {
    const files = args.filter((a) => /^[@<]./.test(a)).map((a) => a.slice(1).split(";")[0]);
    for (const file of new Set(files)) {
      const text = file === "-" ? this.inputText(command, previous, scope) : this.fileText(file, scope);
      if (text === null) this.read.push(`(${show(unmask(file))} 의 내용은 미리 볼 수 없음)`);
    }
    if (command.redirects.some((r) => r.op === "<")) this.inputText(command, previous, scope);
  }

  /** 우리가 만들어 쓰는 발송 도구 */
  private sender(argv: string[], command: Command, previous: Command | null, scope: Scope): boolean {
    const at = argv.findIndex((a) => /(^|\/)(discord\.mjs|tg\.(sh|mjs)|x\.(sh|mjs)|ht\.(sh|mjs))$/.test(a));
    if (at === -1 || at > 2 || argv.includes("--dry-run") || argv.includes("--help")) return false;
    const tool = basename(argv[at]);
    const verb = argv.slice(at + 1).find((a) => !a.startsWith("-")) ?? "";
    const to = argv.slice(argv.indexOf(verb) + 1, argv.indexOf(verb) + 2).join(" ");
    if (tool.startsWith("ht.")) {
      if (verb === "issue") this.risk("money", "세금계산서 발급");
      return verb === "issue";
    }
    if (!/^(send|sendfile|thread|edit|reply|dm|post|delete)$/.test(verb)) return false;
    const name = tool.startsWith("discord") ? "디스코드" : tool.startsWith("tg") ? "텔레그램" : "X";
    this.risk(verb === "delete" ? "delete" : "send", `${name} ${verb} ${to}`);
    argv.slice(at + 1).filter((a) => /^[~./]?[\w./~-]+\.\w{1,5}$/.test(a)).forEach((file) => this.fileText(file, scope));
    this.readBody(argv, command, previous, scope);
    return true;
  }

  private gh(args: string[]): void {
    const [area, verb] = args;
    if (["secret", "variable"].includes(area) && ["set", "delete", "remove"].includes(verb)) return this.risk("live", `gh ${area} ${verb} ${args[2] ?? ""}`);
    if (["repo", "release", "gist"].includes(area) && verb === "delete") return this.risk("delete", `gh ${args.join(" ")}`);
    if (area === "api" && flagValue(args, ["-X", "--method"]).some((m) => /^delete$/i.test(m)) && !args.some((a) => /git\/refs\/|\/reactions\/|\/labels\/|\/comments\//.test(a))) {
      this.risk("delete", `gh ${args.join(" ")}`);
    }
  }

  private cloud(head: string, args: string[]): void {
    const rest = flagless(args, CLOUD_VALUE_OPTIONS).map(unmask);
    const [area = "", verb = ""] = rest;
    const name = `${head} ${rest.join(" ")}`;
    // 버킷 안의 폴더 이름은 시험용인지 가리는 근거가 아니다
    const target = args.map((a) => unmask(a).replace(/^(s3:\/\/[^/]+)\/.*$/, "$1")).join(" ");
    if (looksLikeTest(target) || args.includes("--dry-run") || args.includes("--dryrun") || CLOUD_HARMLESS.test(name)) return;
    if (/^aws athena start-query-/.test(name)) {
      // 조회면 통과. 파일이나 변수에 든 쿼리는 볼 수 없으니 묻는다
      const query = args.slice(args.findIndex((a) => a.startsWith("--query-string"))).slice(0, 2).map((a) => a.replace(/^--query-string=?/, ""));
      if (query.some((q) => q.includes(UNKNOWN) || /^file:/.test(unmask(q)) || sqlWrite(unmask(q)))) this.risk("live", name);
      return;
    }
    if (CLOUD_SEND.test(name)) return this.risk("send", name);
    if (head === "wrangler" && area === "d1") {
      if (args.includes("--remote") && args.some((a) => sqlWrite(unmask(a)))) this.risk("live", name);
      return;
    }
    const writes =
      head === "aws"
        ? area === "s3" ? /^(rm|rb)$/.test(verb) || args.includes("--delete") : CLOUD_WRITE.test(verb)
        : head === "vercel"
          ? /^(env|domains|dns|alias|remove|rm)$/.test(area) && (/^(add|rm|remove|update|set)$/.test(verb) || /^(remove|rm)$/.test(area))
          : head === "terraform"
            ? /^(apply|destroy|import)$/.test(area)
            : rest.slice(0, 4).some((w) => w.split(":").some((part) => CLOUD_WRITE.test(part)));
    if (writes) this.risk(/\b(delete|destroy|terminate|remove|rm|rb|purge)/.test(name) || args.includes("--delete") ? "delete" : "live", `${head} ${args.join(" ")}`);
  }
}
