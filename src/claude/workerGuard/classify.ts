/**
 * 음성으로 맡긴 작업의 도구 호출을 실행 전에 본다.
 * 명령 종류를 막지 않는다. 되돌릴 수 없는 삭제·외부 발송·돈·라이브 변경만 골라 사람에게 넘긴다.
 * 잘 알려진 모양만 알아보는 안전망이라 브라우저 자동화처럼 속을 볼 수 없는 것은 잡지 못한다.
 */
import { CommandInspector } from "./commands.js";
import { sqlWrite } from "./content.js";
import { show, type GuardContext, type RiskKind, type Verdict } from "./types.js";

const READ_WORDS = new Set(["get", "list", "search", "read", "query", "find", "describe", "fetch", "count", "check", "view", "whoami", "execute", "retrieve"]);
const SEND_WORDS = new Set(["send", "reply", "publish", "tweet", "dm", "post", "share", "broadcast"]);
const DELETE_WORDS = new Set(["delete", "destroy", "purge", "trash", "remove"]);
const MONEY_WORDS = new Set(["refund", "payment", "charge", "budget", "transfer", "withdraw", "payout"]);
const LIVE_NAME = /(apply_migration|set_env|update_env|update_config|set_config|deploy_edge)/i;
const wordsOf = (name: string) => name.replace(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z\d]+/).filter(Boolean);

/** 도구 이름에서 무엇을 하는지 읽는다. 앞에 서비스 이름이 붙기도 해서(slack_send_message) 처음 나오는 동사로 정한다 */
function mcpRisk(name: string): [RiskKind, string] | null {
  const words = wordsOf(name);
  const first = words.find((w) => READ_WORDS.has(w) || SEND_WORDS.has(w) || DELETE_WORDS.has(w));
  if (first && READ_WORDS.has(first)) return null;
  const has = (...all: string[]) => all.every((w) => words.includes(w));
  if (words.some((w) => MONEY_WORDS.has(w)) || has("issue", "invoice")) return ["money", "돈 움직이기"];
  if (first && DELETE_WORDS.has(first)) return has("remove", "label") ? null : ["delete", "지우기"];
  if (first || has("schedule", "message") || has("create", "comment") || has("submit", "feedback") || /^create(project|initiative)update$/i.test(name)) return ["send", "보내기"];
  return LIVE_NAME.test(name) ? ["live", "설정 바꾸기"] : null;
}
/** 우리 봇 안에서만 오가거나 도구 회사로 가는 것 */
const INTERNAL_SERVERS = new Set(["subsession", "voice", "figma"]);

export function classifyTool(toolName: string, input: Record<string, unknown>, ctx: GuardContext): Verdict {
  if (toolName === "Bash") return classifyBash(String(input.command ?? ""), ctx);
  const mcp = toolName.match(/^mcp__(.+?)__(.+)$/);
  if (!mcp || INTERNAL_SERVERS.has(mcp[1])) return { action: "allow" };
  const [, server, name] = mcp;
  const sql = [input.sql, input.query].find((v): v is string => typeof v === "string");
  const write = sql && /sql|postgres|mysql|supabase|database/i.test(toolName) ? sqlWrite(sql) : null;
  if (write) return { action: "approve", risks: [{ kind: "live", what: `DB 쓰기: ${show(write, 120)}` }], evidence: "" };
  const rule = mcpRisk(name);
  if (!rule) return { action: "allow" };
  // 초안 번호만 받아 보내는 도구는 무엇을 보내는지 여기서 볼 수 없다
  const blind = rule[0] === "send" && JSON.stringify(input).length < 120 ? ". 내용은 작업이 스레드에 적은 글을 확인하세요" : "";
  return { action: "approve", risks: [{ kind: rule[0], what: `${server} ${name} (${rule[1]}${blind})` }], evidence: "" };
}

function verdictOf(inspector: CommandInspector): Verdict {
  if (inspector.risks.length > 0) return { action: "approve", risks: inspector.risks, evidence: inspector.read.join("\0") };
  if (inspector.unclear.length > 0) return { action: "rewrite", reason: inspector.unclear.slice(0, 3).join(", ") };
  return { action: "allow" };
}

export function classifyBash(command: string, ctx: GuardContext): Verdict {
  const inspector = new CommandInspector(ctx);
  inspector.inspect(command);
  return verdictOf(inspector);
}

/** CLI 가 지우기를 의심해 물어 왔는데 우리가 찾은 rm 이 원문보다 적으면 놓친 것이 있다 */
export function missedRemoval(command: string, ctx: GuardContext): boolean {
  const inspector = new CommandInspector(ctx);
  inspector.inspect(command);
  const written = command.match(/(?:^|[\s;&|(`'"{])(?:\/bin\/)?rm\s+-/g)?.length ?? 0;
  return written > inspector.rmCount;
}
