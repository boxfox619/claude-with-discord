export type RiskKind = "delete" | "send" | "money" | "live";

export const RISK_LABEL: Record<RiskKind, string> = {
  delete: "되돌릴 수 없는 삭제",
  send: "외부 발송",
  money: "돈·결제·광고 예산",
  live: "라이브 DB·설정 변경",
};

export interface Risk {
  kind: RiskKind;
  what: string;
}

/**
 * allow: 그대로 실행 / rewrite: 무엇을 건드리는지 알 수 없으니 풀어 쓰게 한다 (사람을 부르지 않는다)
 * approve: 사람 승인이 필요하다
 */
export type Verdict =
  | { action: "allow" }
  | { action: "rewrite"; reason: string }
  /** evidence: 판단하며 읽은 로컬 스크립트 내용. 승인 뒤 내용이 바뀌면 다른 행위로 본다 */
  | { action: "approve"; risks: Risk[]; evidence: string };

export interface GuardContext {
  cwd: string;
  /** 작업이 시작된 시각. 그 뒤에 생긴 파일은 작업이 만든 것으로 본다 */
  startedAt: number;
  home?: string;
  tmpRoots?: string[];
}

/** 실행 전에는 값을 알 수 없는 자리 */
export const UNKNOWN = "\u0000";

const SECRET_PATTERNS: [RegExp, string][] = [
  [/(authorization\s*["']?\s*[:=]\s*["']?\s*(?:(?:bearer|bot|basic|token)\s+)?)(?!\$)[^\s"'`]+/gi, "$1…"],
  [/\b((?:x-)?[\w-]*(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key)[\w-]*["']?\s*[:=]\s*["']?)(?![$\s"'])[^\s"'`&;|,}]+/gi, "$1…"],
  [/(--(?:password|token|secret|api-key)[= ]["']?)(?![$"'])[^\s"'`]+/gi, "$1…"],
  [/(\b(?:mysql|mariadb|mysqladmin|mysqldump)\b[^|;&\n]*?\s-p["']?)(?![$\s"'])[^\s"']+/g, "$1…"],
  [/(\bredis-cli\b[^|;&\n]*?\s-a\s+["']?)(?![$\s"'])[^\s"']+/g, "$1…"],
  [/(\bcurl\b[^|;&\n]*?\s(?:-u|--user)\s+["']?[^\s"':]+:)(?!\$)[^\s"']+/g, "$1…"],
  [/(:\/\/[^\s/:@"']+:)(?!\$)[^\s@"']+@/g, "$1…@"],
  [/(\/webhooks\/\d+\/)[\w-]+/g, "$1…"],
  [/(hooks\.slack\.com\/services\/)[\w/]+/g, "$1…"],
  [/(\/bot\d+:)[\w-]+/g, "$1…"],
  [/\b(?:sk-|ghp_|gho_|github_pat_|xox[abprs]-|EAA|AKIA)[\w-]{12,}/g, "…"],
];

/** 사람에게 보여 줄 글에서 비밀값을 가린다. 실행·대조에는 원문을 쓴다 */
export const redact = (text: string) => SECRET_PATTERNS.reduce((t, [pattern, to]) => t.replace(pattern, to), text);

export const show = (text: string, max = 160) => {
  const clean = redact(text).replaceAll(UNKNOWN, "…").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};
