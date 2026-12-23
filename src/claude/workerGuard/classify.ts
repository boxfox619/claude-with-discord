/**
 * 음성으로 맡긴 작업의 도구 호출을 실행 전에 본다.
 * 명령 종류를 막지 않는다. 되돌릴 수 없는 삭제·외부 발송·돈·라이브 변경만 골라 사람에게 넘긴다.
 * 잘 알려진 모양만 알아보는 안전망이라 브라우저 자동화처럼 속을 볼 수 없는 것은 잡지 못한다.
 */
import { CommandInspector } from "./commands.js";
import { sqlWrite } from "./content.js";
import { show, type GuardContext, type RiskKind, type Verdict } from "./types.js";

const READ_VERB = /^(get|list|search|read|query|find|describe|fetch|count|check|view|whoami|execute_(query|funnel|graph|statistics|comparison|distribution|retention|path))/i;
const MCP_RULES: [RegExp, RiskKind, string][] = [
  [/^(mail_)?(send|reply|publish|tweet|dm)(_|[A-Z]|$)|_(send|reply|publish)$|^post_?(comment|message|tweet)|^PostComment$|^SubmitToolFeedback$|^ShareDocument$/i, "send", "보내기"],
  [/(delete|destroy|purge|trash|remove(?!_label))/i, "delete", "지우기"],
  [/(refund|payment|charge|budget|invoice_issue|issue_invoice|transfer|withdraw)/i, "money", "돈 움직이기"],
  [/(apply_migration|set_env|update_env|update_config|set_config|deploy_edge)/i, "live", "설정 바꾸기"],
];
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
  if (READ_VERB.test(name)) return { action: "allow" };
  const rule = MCP_RULES.find(([pattern]) => pattern.test(name));
  return rule ? { action: "approve", risks: [{ kind: rule[1], what: `${server} ${name} (${rule[2]})` }], evidence: "" } : { action: "allow" };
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
