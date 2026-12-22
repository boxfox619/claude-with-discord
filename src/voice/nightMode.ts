/**
 * 야간 모드. 켜져 있으면 아이패드는 소리를 내지 않고 답을 화면에 글로만 보여 준다.
 * 정한 시각(config voice.night_start ~ night_end, 기본 00:00~07:00)에 저절로 켜지고 꺼진다.
 * 말로 켜거나 끈 것은 다음 전환 시각까지만 간다. 그 뒤엔 다시 시각을 따른다.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";

const STATE_PATH = resolve(process.cwd(), "data", "night-mode.json");
const DEFAULT_START = "00:00";
const DEFAULT_END = "07:00";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const KST = 9 * 60 * MINUTE;

export interface NightSchedule {
  night_start?: string;
  night_end?: string;
}

export interface NightStatus {
  on: boolean;
  manual: boolean; // 말로 바꾼 상태인지 (아니면 시각에 따른 것)
  until: string | null; // 켜져 있으면 꺼질 시각 "07:00", 정해진 시각이 없으면 null
}

interface Override {
  on: boolean;
  expiresAt: number | null;
}

function parseClock(value: string | undefined, fallback: string): number {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value ?? "") ?? /^(\d+):(\d+)$/.exec(fallback)!;
  return (Number(match[1]) * 60 + Number(match[2])) * MINUTE;
}

function formatClock(ms: number): string {
  const minutes = ms / MINUTE;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

// 말 전체가 전환 명령일 때만 받는다 (「야간 모드 기능 고쳐 줘」 같은 일감은 음성 비서에게 넘긴다)
const NAME = "(?:야간|밤|취침|수면)\\s*모드\\s*(?:를|을|로|는)?\\s*(?:좀\\s*)?";
const ON_COMMAND = new RegExp(
  `^(?:${NAME}(?:켜|켜\\s*줘|켜\\s*줄래|시작|시작해|시작해\\s*줘|해|해\\s*줘|바꿔|바꿔\\s*줘|전환|전환해|전환해\\s*줘)|(?:좀\\s*)?조용히\\s*(?:좀\\s*)?(?:해|해\\s*줘|해라|해\\s*줄래|있어|하자))(?:요)?$`,
);
const OFF_COMMAND = new RegExp(`^${NAME}(?:꺼|꺼\\s*줘|꺼\\s*줄래|끄기|꺼라|끝|끝내|해제|해제해|해제해\\s*줘|종료|종료해|종료해\\s*줘)(?:요)?$`);

/** 켜라는 말이면 true, 끄라는 말이면 false, 아니면 null */
export function parseNightCommand(text: string): boolean | null {
  const plain = text.replace(/[.,!?~]/g, " ").replace(/\s+/g, " ").trim();
  if (ON_COMMAND.test(plain)) return true;
  if (OFF_COMMAND.test(plain)) return false;
  return null;
}

export class NightMode {
  private override: Override | null;

  /** schedule 은 물을 때마다 읽는다 (설정을 바꾸면 봇을 다시 띄우지 않아도 따라간다) */
  constructor(
    private readonly schedule: () => NightSchedule,
    private readonly statePath = STATE_PATH,
  ) {
    this.override = this.load();
  }

  status(now = Date.now()): NightStatus {
    const { start, end } = this.clocks();
    const scheduled = this.scheduled(now);
    const active = this.override && (this.override.expiresAt === null || now < this.override.expiresAt) ? this.override : null;
    const on = active ? active.on : scheduled;
    return { on, manual: active !== null && active.on !== scheduled, until: on && start !== end ? formatClock(end) : null };
  }

  set(on: boolean, now = Date.now()): NightStatus {
    this.override = on === this.scheduled(now) ? null : { on, expiresAt: this.nextSwitch(now) };
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      writeFileSync(this.statePath, JSON.stringify(this.override));
    } catch (err) {
      console.error("[voice] night mode save failed:", err instanceof Error ? err.message : err);
    }
    console.log(`[voice] night mode ${on ? "on" : "off"} (수동)`);
    return this.status(now);
  }

  private clocks(): { start: number; end: number } {
    const { night_start, night_end } = this.schedule();
    return { start: parseClock(night_start, DEFAULT_START), end: parseClock(night_end, DEFAULT_END) };
  }

  /** 시작과 끝이 같으면 저절로 켜지지 않는다. 시작이 더 늦으면(23:00~07:00) 자정을 넘는 구간이다 */
  private scheduled(now: number): boolean {
    const { start, end } = this.clocks();
    const clock = (now + KST) % DAY;
    return start <= end ? clock >= start && clock < end : clock >= start || clock < end;
  }

  private nextSwitch(now: number): number | null {
    const { start, end } = this.clocks();
    if (start === end) return null;
    const clock = (now + KST) % DAY;
    return now + Math.min(...[start, end].map((at) => (at > clock ? at - clock : at - clock + DAY)));
  }

  private load(): Override | null {
    if (!existsSync(this.statePath)) return null;
    try {
      const saved = JSON.parse(readFileSync(this.statePath, "utf-8")) as Partial<Override> | null;
      if (typeof saved?.on !== "boolean") return null;
      return { on: saved.on, expiresAt: typeof saved.expiresAt === "number" ? saved.expiresAt : null };
    } catch {
      return null;
    }
  }
}
