/**
 * 셸 명령을 낱말 단위로 나눈다. 실행하지 않고 「무엇을 지우고 어디로 보내는지」 만 알아내려는 것이라
 * 문법을 엄격히 따지지 않고, 모르는 문법은 낱말로 흘려보낸다.
 */
export type Part =
  | { kind: "text"; value: string; quoted: boolean }
  | { kind: "var"; name: string; fallback?: string; quoted: boolean }
  | { kind: "sub"; source: string; quoted: boolean };

export type Token =
  | { type: "word"; parts: Part[] }
  | { type: "op"; value: string }
  | { type: "redirect"; op: string; target: Part[] }
  /** 본문은 그 줄이 끝난 뒤에 나오므로 나중에 채운다 */
  | { type: "heredoc"; body: string; literal: boolean };

const OPERATORS = ["&&", "||", ";;", "|&", ";", "&", "|", "(", ")", "\n"];

/** src[start] 바로 뒤부터 짝이 맞는 닫는 괄호의 위치 (따옴표 안은 건너뛴다) */
function closing(src: string, start: number, open: string, close: string): number {
  let depth = 1;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") i++;
    else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end === -1) return src.length;
      i = end;
    } else if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") i++;
        else if (src[i] === "$" && src[i + 1] === "(") i = closing(src, i + 2, "(", ")");
        i++;
      }
    } else if (c === open) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return src.length;
}

/** `$` 로 시작하는 자리를 읽는다. 변수·명령 치환이 아니면 null */
function readDollar(src: string, i: number, quoted: boolean): { part: Part; next: number } | null {
  const next = src[i + 1];
  if (next === "(") {
    if (src[i + 2] === "(") {
      const end = closing(src, i + 2, "(", ")");
      return { part: { kind: "var", name: "((", quoted }, next: end + 1 };
    }
    const end = closing(src, i + 2, "(", ")");
    return { part: { kind: "sub", source: src.slice(i + 2, end), quoted }, next: end + 1 };
  }
  if (next === "{") {
    const end = closing(src, i + 2, "{", "}");
    const inner = src.slice(i + 2, end);
    const simple = inner.match(/^([A-Za-z_]\w*|\d+)$/);
    const fallback = inner.match(/^([A-Za-z_]\w*):?[-=](.*)$/s);
    if (simple) return { part: { kind: "var", name: simple[1], quoted }, next: end + 1 };
    if (fallback) return { part: { kind: "var", name: fallback[1], fallback: fallback[2], quoted }, next: end + 1 };
    return { part: { kind: "var", name: `{${inner}}`, quoted }, next: end + 1 };
  }
  const name = src.slice(i + 1).match(/^([A-Za-z_]\w*|[0-9@*#?$!-])/);
  if (!name) return null;
  return { part: { kind: "var", name: name[1], quoted }, next: i + 1 + name[1].length };
}

/** 큰따옴표 안(또는 heredoc 본문)을 조각으로 나눈다 */
export function splitExpandable(src: string): Part[] {
  const parts: Part[] = [];
  let text = "";
  const flush = () => {
    if (text) parts.push({ kind: "text", value: text, quoted: true });
    text = "";
  };
  for (let i = 0; i < src.length; ) {
    const c = src[i];
    if (c === "\\" && i + 1 < src.length && '$`"\\\n'.includes(src[i + 1])) {
      if (src[i + 1] !== "\n") text += src[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      const end = src.indexOf("`", i + 1);
      const stop = end === -1 ? src.length : end;
      flush();
      parts.push({ kind: "sub", source: src.slice(i + 1, stop), quoted: true });
      i = stop + 1;
      continue;
    }
    const dollar = c === "$" ? readDollar(src, i, true) : null;
    if (dollar) {
      flush();
      parts.push(dollar.part);
      i = dollar.next;
      continue;
    }
    text += c;
    i++;
  }
  flush();
  return parts;
}

export function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  const pendingDocs: { delimiter: string; strip: boolean; token: { body: string } }[] = [];
  let i = 0;

  const readWord = (): Part[] => {
    const parts: Part[] = [];
    let text = "";
    const flush = () => {
      if (text) parts.push({ kind: "text", value: text, quoted: false });
      text = "";
    };
    while (i < src.length) {
      const c = src[i];
      if (/[\s;&|()<>]/.test(c)) break;
      if (c === "\\") {
        if (src[i + 1] === "\n") {
          i += 2;
          continue;
        }
        flush();
        if (i + 1 < src.length) parts.push({ kind: "text", value: src[i + 1], quoted: true });
        i += 2;
        continue;
      }
      if (c === "'" || (c === "$" && src[i + 1] === "'")) {
        const from = c === "$" ? i + 2 : i + 1;
        let end = from;
        while (end < src.length && src[end] !== "'") end += c === "$" && src[end] === "\\" ? 2 : 1;
        flush();
        parts.push({ kind: "text", value: src.slice(from, end), quoted: true });
        i = end + 1;
        continue;
      }
      if (c === '"') {
        let end = i + 1;
        while (end < src.length && src[end] !== '"') {
          if (src[end] === "\\") end += 2;
          else if (src[end] === "$" && src[end + 1] === "(") end = closing(src, end + 2, "(", ")") + 1;
          else if (src[end] === "`") {
            const tick = src.indexOf("`", end + 1);
            end = tick === -1 ? src.length : tick + 1;
          } else end++;
        }
        flush();
        const inner = splitExpandable(src.slice(i + 1, end));
        parts.push(...(inner.length > 0 ? inner : [{ kind: "text" as const, value: "", quoted: true }]));
        i = end + 1;
        continue;
      }
      if (c === "`") {
        const end = src.indexOf("`", i + 1);
        const stop = end === -1 ? src.length : end;
        flush();
        parts.push({ kind: "sub", source: src.slice(i + 1, stop), quoted: false });
        i = stop + 1;
        continue;
      }
      const dollar = c === "$" ? readDollar(src, i, false) : null;
      if (dollar) {
        flush();
        parts.push(dollar.part);
        i = dollar.next;
        continue;
      }
      text += c;
      i++;
    }
    flush();
    return parts;
  };

  const readDocs = () => {
    for (const doc of pendingDocs.splice(0)) {
      const lines: string[] = [];
      while (i < src.length) {
        const end = src.indexOf("\n", i);
        const line = src.slice(i, end === -1 ? src.length : end);
        i = end === -1 ? src.length : end + 1;
        if ((doc.strip ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
        lines.push(line);
      }
      doc.token.body = lines.join("\n");
    }
  };

  while (i < src.length) {
    const c = src[i];
    if (c === "\n") {
      i++;
      readDocs();
      tokens.push({ type: "op", value: "\n" });
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "\\" && src[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (c === "#") {
      const end = src.indexOf("\n", i);
      i = end === -1 ? src.length : end;
      continue;
    }
    const redirect = src.slice(i, i + 12).match(/^(?:\d*(?:<<<|<<-|<<|<>|<&|>>|>\||>&|<|>)|&>>|&>)/);
    if (redirect && !/^[<>]\(/.test(src.slice(i))) {
      const op = redirect[0].replace(/^\d+/, "");
      i += redirect[0].length;
      while (src[i] === " " || src[i] === "\t") i++;
      if (op === "<<" || op === "<<-") {
        const word = readWord();
        const token = { type: "heredoc" as const, body: "", literal: word.some((p) => p.quoted) };
        tokens.push(token);
        pendingDocs.push({ delimiter: word.map((p) => (p.kind === "text" ? p.value : "")).join(""), strip: op === "<<-", token });
      } else {
        tokens.push({ type: "redirect", op, target: readWord() });
      }
      continue;
    }
    if (/^[<>]\(/.test(src.slice(i))) {
      const end = closing(src, i + 2, "(", ")");
      tokens.push({ type: "word", parts: [{ kind: "sub", source: src.slice(i + 2, end), quoted: true }] });
      i = end + 1;
      continue;
    }
    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (op) {
      tokens.push({ type: "op", value: op });
      i += op.length;
      continue;
    }
    const before = i;
    const parts = readWord();
    if (i === before) i++;
    else tokens.push({ type: "word", parts });
  }
  readDocs();
  return tokens;
}
