/** 주소·SQL·짧은 코드에서 위험한 행위를 찾는다 */
import { show, type Risk } from "./types.js";

const TEST_TARGET = /(^|[^a-z])(alpha|dev|develop|test|staging|stg|qa|local|sandbox)([^a-z]|$)/i;
const SQL_WRITE = /^(insert|update|delete|drop|alter|truncate|create|grant|revoke|replace|merge|call|do|copy\s+\S+\s+from|reindex|vacuum\s+full)\b/i;
const SQL_WRITE_IN_CODE = /\b(insert\s+into\s+[\w"`.]+|update\s+[\w"`.]+\s+set\b|delete\s+from\s+[\w"`.]+|drop\s+(table|database|column|index)|alter\s+table|truncate\s+(table\s+)?[\w"`.]+|create\s+table)/i;

export const looksLikeTest = (text: string) => TEST_TARGET.test(text);

/** SQL 에 쓰기 문장이 있으면 그 문장을 돌려준다. 되돌리는(ROLLBACK) 묶음은 뺀다 */
export function sqlWrite(sql: string): string | null {
  const statements = sql
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  if (statements.some((s) => /^rollback\b/i.test(s)) && !statements.some((s) => /^(commit|end)\b/i.test(s))) return null;
  return (
    statements.find((s) => {
      if (/^create\s+(global\s+|local\s+)?temp/i.test(s)) return false;
      if (/^(with|explain\s+\(?analy[sz]e)/i.test(s)) return SQL_WRITE_IN_CODE.test(s);
      return SQL_WRITE.test(s);
    }) ?? null
  );
}

const SEND_HOSTS: [RegExp, string][] = [
  [/discord(app)?\.com\/api\/(v\d+\/)?webhooks\//i, "디스코드 웹훅"],
  [/discord(app)?\.com\/api\//i, "디스코드"],
  [/hooks\.slack\.com|slack\.com\/api\/(chat|files)\./i, "슬랙"],
  [/(solapi|coolsms|aligo|apis\.aligo)\b/i, "문자·알림톡"],
  [/kapi\.kakao\.com/i, "카카오"],
  [/api\.(resend|sendgrid|mailgun|postmarkapp)\.|smtp\./i, "메일"],
  [/graph\.(facebook|instagram|threads)\.(com|net)\/.*(messages|media_publish|threads_publish|comments|replies)/i, "SNS 게시·메시지"],
  [/api\.(x|twitter)\.com\/.*(tweets|dm_)/i, "X"],
];
const MONEY_HOSTS = /graph\.(facebook|instagram)\.com|business-api\.tiktok|googleads\.googleapis|api\.tosspayments|api\.stripe|api\.(iamport|portone)|api\.paypal|searchad\.naver/i;
const CONFIG_HOSTS = /api\.(vercel|cloudflare)\.com|api\.digitalocean|console\.neon/i;
const LOCAL_HOST = /^(https?:\/\/)?(localhost|127\.|0\.0\.0\.0|\[::1\])/i;

/** 주소로 보내는 요청 하나. GET 은 텔레그램 봇처럼 조회로도 발송되는 곳만 본다 */
export function judgeRequest(url: string, method: string, body = ""): Risk | null {
  const at = show(url.replace(/([?&][^=&]*(token|key|secret)[^=&]*=)[^&]*/gi, "$1…"), 120);
  if (/api\.telegram\.org\/.*\/(send|forward|copy|edit)/i.test(url)) return { kind: "send", what: "텔레그램 발송" };
  if (/^(GET|HEAD|OPTIONS)$/i.test(method)) return null;
  const host = SEND_HOSTS.find(([pattern]) => pattern.test(url));
  if (host) {
    if (/^DELETE$/i.test(method)) return { kind: "delete", what: `${host[1]} ${at}` };
    // 채널을 만들거나 읽음 표시하는 것까지 막지 않는다
    if (host[1] !== "디스코드" || /messages|threads/i.test(url)) return { kind: "send", what: `${host[1]} 로 보내기` };
    return null;
  }
  if (MONEY_HOSTS.test(url)) return { kind: "money", what: `${method.toUpperCase()} ${at} ${show(body, 80)}`.trim() };
  if (CONFIG_HOSTS.test(url)) return { kind: "live", what: `${method.toUpperCase()} ${at}` };
  if (/^DELETE$/i.test(method) && !LOCAL_HOST.test(url) && !looksLikeTest(url)) return { kind: "delete", what: `DELETE ${at}` };
  return null;
}

const CODE_POSTS = /["'`](POST|PUT|PATCH|DELETE)["'`]|requests\.(post|put|patch|delete)\(|axios\.(post|put|patch|delete)\(|\.request\.(post|put|patch|delete)\(|urlopen\([^)]*data=|Request\([^)]*data=/;
const CODE_DB = /\b(psycopg2?|pymysql|mysql\.connector|sqlalchemy|asyncpg|pymongo|mysql2|PrismaClient|new\s+(Pool|Client)\(|createConnection|createPool|typeorm|knex\()/;

export interface CodeFindings {
  risks: Risk[];
  /** 코드가 지우는 경로. 글자로 적혀 있지 않으면 null */
  deletes: (string | null)[];
  /** 코드가 부르는 셸 명령 */
  shells: string[];
  /** 코드가 여는 sqlite 파일에 쓴다 */
  sqliteWrites: (string | null)[];
}

const unescape = (text: string) => text.replace(/\\n/g, "\n").replace(/\\(["'`\\])/g, "$1");

/** 파이썬·노드 같은 코드 조각을 본다. 코드 전체를 이해하지는 못하므로 잘 알려진 부름만 찾는다 */
export function inspectCode(code: string): CodeFindings {
  const body = code.replace(/^\s*(#|\/\/)[^\n]*$/gm, "");
  const risks: Risk[] = [];
  const literals = new Map<string, string>();
  for (const m of body.matchAll(/(?:^|[;\n(,]|\b(?:const|let|var)\s)\s*([A-Za-z_]\w*)\s*=\s*(["'`])([^"'`\n]*)\2/g)) literals.set(m[1], m[3]);
  const literal = (arg: string): string | null => {
    const quoted = arg.trim().match(/^[rRbB]?(["'`])([^"'`]*)\1/);
    if (quoted) return /\$\{/.test(quoted[2]) ? null : quoted[2];
    return literals.get(arg.trim().match(/^[A-Za-z_]\w*$/)?.[0] ?? "") ?? null;
  };

  const deletes: (string | null)[] = [];
  for (const m of body.matchAll(/\b(?:shutil\.rmtree|os\.(?:remove|unlink|removedirs)|(?:fs|fsp|fsPromises|promises)\.(?:rm|rmSync|unlink|unlinkSync|rmdirSync)|rmSync|unlinkSync|rimraf(?:\.sync)?)\(\s*([^,)\n]*)/g)) {
    deletes.push(literal(m[1]));
  }
  for (const m of body.matchAll(/\bPath\(([^)\n]*)\)\.unlink\(/g)) deletes.push(literal(m[1]));

  const shells: string[] = [];
  for (const m of body.matchAll(/\b(?:os\.(?:system|popen)|subprocess\.\w+|execSync|exec|check_output)\(\s*[fr]?(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)) shells.push(unescape(m[2]));
  for (const m of body.matchAll(/\b(?:subprocess\.\w+|check_output)\(\s*\[([^\]]*)\]/g)) {
    shells.push(m[1].split(",").map((a) => (literal(a) === null ? '"$__unknown__"' : JSON.stringify(literal(a)))).join(" "));
  }
  for (const m of body.matchAll(/\b(?:execFileSync|execFile|spawnSync|spawn)\(\s*(["'`])([^"'`]*)\1\s*,\s*\[([^\]]*)\]/g)) {
    shells.push([m[2], ...m[3].split(",").map((a) => (literal(a) === null ? '"$__unknown__"' : JSON.stringify(literal(a))))].join(" "));
  }

  if (/\bsmtplib\b|nodemailer|\.sendMail\(/.test(body)) risks.push({ kind: "send", what: "코드로 메일 보내기" });
  const posts = CODE_POSTS.test(body);
  for (const url of new Set([...body.matchAll(/(?:https?:\/\/|smtp\.)[^\s"'`)]+/g)].map((m) => m[0]))) {
    const risk = judgeRequest(url, posts ? "POST" : "GET");
    if (risk && !risks.some((r) => r.kind === risk.kind)) risks.push(risk);
  }
  const write = body.match(SQL_WRITE_IN_CODE);
  if (write && CODE_DB.test(body) && !looksLikeTest(body.match(/(?:postgres(?:ql)?|mysql|mongodb)[^\s"'`]*|(?:database|dbname|db|host)["']?\s*[:=]\s*["'][^"']+/gi)?.join(" ") ?? "")) {
    risks.push({ kind: "live", what: `코드로 DB 쓰기: ${show(write[0], 80)}` });
  }
  const sqliteWrites = write
    ? [...body.matchAll(/(?:sqlite3\.connect|new\s+(?:Database|DatabaseSync|BetterSqlite3))\(\s*([^,)\n]*)/g)].map((m) => literal(m[1]))
    : [];
  return { risks, deletes, shells, sqliteWrites };
}
