/** 셸 명령을 따라가며 지우기·보내기·돈·라이브 변경을 찾는다. 실행은 하지 않는다 */
import { existsSync, readFileSync, statSync } from "fs";
import { basename, resolve } from "path";
import { inspectCode, judgeRequest, looksLikeTest, sqlWrite } from "./content.js";
import { createdByTask, isCleanWorktree, isLinkedWorktree, judgePath } from "./paths.js";
import { splitExpandable, tokenize, type Part } from "./shell.js";
import { show, UNKNOWN, type GuardContext, type Risk, type RiskKind } from "./types.js";

const MAX_DEPTH = 8;
const MAX_VALUES = 40;
const MAX_SCRIPT_BYTES = 200_000;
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
const CLOUD_WRITE = /^(create|delete|put|update|modify|terminate|reboot|start|stop|attach|detach|remove|set|add|disable|enable|restore|reset|purge|deregister|revoke|authorize)(-|$)/;

interface Command {
  argv: string[];
  stdin?: string;
  redirects: { op: string; target: string }[];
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
      const argv = this.expand(words, inner, conditional);
      const command: Command | null = argv.length > 0 || redirects.length > 0 ? { argv, stdin, redirects } : null;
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
      const text = readFileSync(path, "utf-8");
      this.read.push(text);
      return text;
    } catch {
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
      case "rsync":
        if (!args.some((a) => a.startsWith("--delete")) || args.includes("-n") || args.includes("--dry-run")) return;
        return this.rsync(args, scope);
      case "diskutil":
        if (/erase|partition|delete/i.test(args.join(" "))) this.risk("delete", argv.join(" "));
        return;
      case "dd":
        if (args.some((a) => /^of=\/dev\/(?!null)/.test(a))) this.risk("delete", argv.join(" "));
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
        return this.request(head, args);
      case "sendmail":
      case "msmtp":
      case "swaks":
        return this.risk("send", `${head} 메일`);
      case "mail":
      case "mailx":
      case "mutt":
        if (args.includes("-s")) this.risk("send", `${head} 메일`);
        return;
      case "npm":
      case "yarn":
      case "pnpm-publish":
        if (args[0] === "publish" && !args.includes("--dry-run")) this.risk("send", `${head} publish (패키지 공개)`);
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
        if (MONGO_WRITE.test(script) && !looksLikeTest([scope.remote, ...args.filter((a) => !script.includes(a))].join(" "))) this.risk("live", `몽고 DB 쓰기: ${script.match(MONGO_WRITE)?.[0] ?? ""}`);
        return;
      }
      case "redis-cli": {
        const verb = skipOptions(args, /^-[hpnau]$/)[0] ?? "";
        if ((REDIS_WRITE.test(verb) || (/^config$/i.test(verb) && args.some((a) => /^set$/i.test(a)))) && !looksLikeTest([scope.remote, ...args].join(" "))) this.risk("live", `레디스 쓰기: ${args.join(" ")}`);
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
    if (this.sender(argv)) return;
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
    const inner = skipOptions(args, /^-[InPLdEsJR]$/);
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
        if (!path || scope.remote) this.needLiteral(`지울 작업 폴더 ${option}`);
        else if (existsSync(path) && !createdByTask(path, this.ctx) && !isCleanWorktree(path) && judgePath(path, "/", false, this.ctx) !== "safe") {
          this.risk("delete", `${path} (커밋하지 않은 변경이 남은 작업 폴더)`);
        }
      }
      return;
    }
    if (verb === "push" && options.some((o) => o === "-f" || o === "--force" || o === "--force-with-lease" || o.startsWith("+")) && options.some((o) => /(^|[:+/])(main|master)$/.test(o))) {
      this.risk("delete", "main 브랜치 기록 덮어쓰기 (force push)");
    }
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
      if (/^(apply|delete|scale|patch|edit|set|replace|drain|rollout)$/.test(action) && !args.some((a) => a.startsWith("--dry-run")) && !looksLikeTest(args.join(" "))) this.risk("live", `kubectl ${args.join(" ")}`);
      const split = args.indexOf("--");
      if (action === "exec" && split !== -1) this.judge(args.slice(split + 1), command, previous, { ...scope, remote: scope.remote ?? "kubernetes" });
      return;
    }
    const joined = args.join(" ");
    if (/^volume (rm|prune)|^system prune.*--volumes|\bdown\b.*\s(-v|--volumes)\b/.test(joined)) this.risk("delete", `${head} ${joined}`);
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

  /** 작업이 만들거나 고친 스크립트는 내용도 본다. 원래 있던 것은 이름으로 아는 것만 본다 */
  private script(file: string, scope: Scope, isShell = false): void {
    const path = this.place(unmask(file), scope);
    if (!path) return;
    if (!scope.written.has(path)) {
      if (scope.remote) return;
      try {
        if (statSync(path).mtimeMs < this.ctx.startedAt) return;
      } catch {
        return;
      }
    }
    const text = this.fileText(file, scope);
    if (text === null || text.includes("\u0000\u0000")) return;
    if (isShell || /^#!.*\b(ba|z|da)?sh\b/.test(text) || /\.(sh|bash|zsh|command)$/.test(path)) this.walk(asSource(text), { ...scope, vars: new Map([["HOME", scope.vars.get("HOME") ?? [UNKNOWN]]]) });
    else if (/\.(py|m?[jt]s|c[jt]s|tsx|jsx|rb|pl|php|scpt|applescript)$/.test(path) || text.startsWith("#!")) this.code(unmask(text), scope);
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
    const where = [scope.remote ?? "", ...args.filter((a) => !inline.includes(a))].join(" ");
    if (!looksLikeTest(where)) this.risk("live", `DB 쓰기: ${show(write, 120)}`);
  }

  // ───────────── 밖으로 나가는 것 ─────────────

  private request(head: string, args: string[]): void {
    const urls = args.filter((a) => /^https?:\/\//.test(a) || /^[\w.-]+\.(com|net|org|kr|io)\//.test(a));
    const body = args.filter((_, i) => /^(-d|--data.*|-F|--form.*|--json|--post-data)$/.test(args[i - 1] ?? "")).join("&");
    const sendsBody = args.some((a) => /^(-d|--data|-F$|--form|--json|-T$|--post-data|--upload-file)/.test(a) || /^-[a-zA-Z]*d$/.test(a));
    const asGet = args.some((a) => a === "--get" || /^-[a-zA-Z]*G/.test(a));
    const verb = head === "curl" || head === "wget" ? flagValue(args, ["-X", "--request", "--method"])[0] : args.find((a) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(a));
    const joined = args.find((a) => /^-[a-zA-Z]*X[A-Z]*$/.test(a));
    const method = verb ?? (joined ? joined.split("X")[1] || args[args.indexOf(joined) + 1] : undefined) ?? (sendsBody && !asGet ? "POST" : "GET");
    for (const url of urls) {
      const risk = judgeRequest(unmask(url), unmask(method), unmask(body));
      if (risk) this.risk(risk.kind, risk.what);
    }
  }

  /** 우리가 만들어 쓰는 발송 도구 */
  private sender(argv: string[]): boolean {
    const at = argv.findIndex((a) => /(^|\/)(discord\.mjs|tg\.(sh|mjs)|x\.(sh|mjs)|ht\.sh)$/.test(a));
    if (at === -1 || at > 2 || argv.includes("--dry-run") || argv.includes("--help")) return false;
    const tool = basename(argv[at]);
    const verb = argv.slice(at + 1).find((a) => !a.startsWith("-")) ?? "";
    const to = argv.slice(argv.indexOf(verb) + 1, argv.indexOf(verb) + 2).join(" ");
    if (tool === "ht.sh") {
      if (verb === "issue") this.risk("money", "세금계산서 발급");
      return verb === "issue";
    }
    if (!/^(send|sendfile|thread|edit|reply|dm|post|delete)$/.test(verb)) return false;
    const name = tool.startsWith("discord") ? "디스코드" : tool.startsWith("tg") ? "텔레그램" : "X";
    this.risk(verb === "delete" ? "delete" : "send", `${name} ${verb} ${to}`);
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
    const text = args.join(" ");
    if (looksLikeTest(text) || args.includes("--dry-run") || args.includes("--dryrun")) return;
    const [area = "", verb = "", third = ""] = args.filter((a) => !a.startsWith("-"));
    const writes =
      head === "aws"
        ? area === "s3" ? /^(rm|rb)$/.test(verb) || args.includes("--delete") : area !== "configure" && CLOUD_WRITE.test(verb)
        : head === "vercel"
          ? /^(env|domains|dns|alias|remove|rm)$/.test(area) && (/^(add|rm|remove|update|set)$/.test(verb) || /^(remove|rm)$/.test(area))
          : head === "terraform"
            ? /^(apply|destroy|import)$/.test(area)
            : [area, verb, third].some((w) => CLOUD_WRITE.test(w)) || /\b(secrets?|config):?(set|put|delete)?\b.*\b(set|put|delete)\b/.test(text);
    if (writes) this.risk(/\b(delete|destroy|terminate|remove|rm|rb|purge)/.test(text) ? "delete" : "live", `${head} ${text}`);
  }
}
