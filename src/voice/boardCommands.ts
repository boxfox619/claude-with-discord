/** 음성 비서를 거치지 않고 현황판 화면이 바로 알아듣는 말. 말 전체가 그 뜻일 때만 받는다 */

export type BoardView = "run" | "decision" | "stop";

const TAIL = "(?:\\s*(?:줘|줄래|주세요|봐|봐줘))?(?:요)?";
const END = /^(?:(?:이제|대화|오케이|응|어|아니|좀)\s*)*(?:끝|끝이야|끝났어|끝내|끝내자|됐어|됐다|그만|그만해|그만하자|멈춰|멈춰 ?줘|스톱|스탑|그만 ?들어|그만 ?말해|듣지 ?마)(?:요)?$/;
const VIEWS: [BoardView, RegExp][] = [
  ["decision", viewCommand("(?:결정\\s*필요(?:한\\s*(?:거|것|일))?|결정할\\s*(?:거|것|일))")],
  ["run", viewCommand("(?:진행\\s*중(?:인\\s*(?:거|것|일))?|하고\\s*있는\\s*(?:거|것|일))")],
  ["stop", viewCommand("(?:멈춘|중단된|점검할)\\s*(?:거|것|일)")],
];

function viewCommand(name: string): RegExp {
  return new RegExp(`^${name}\\s*(?:을|를)?\\s*(?:화면\\s*(?:을|를|으로|만)?)?\\s*(?:좀\\s*)?(?:보여|띄워|보자)${TAIL}$`);
}

function plain(text: string): string {
  return text.replace(/[.,!?~「」"]/g, " ").replace(/\s+/g, " ").trim();
}

/** 「끝」「그만」처럼 듣기를 마치라는 말 */
export function isEndCommand(text: string): boolean {
  return END.test(plain(text));
}

/** 「결정 필요 보여 줘」처럼 화면을 잠깐 고정하라는 말 */
export function parseViewCommand(text: string): BoardView | null {
  const said = plain(text);
  return VIEWS.find(([, pattern]) => pattern.test(said))?.[0] ?? null;
}
