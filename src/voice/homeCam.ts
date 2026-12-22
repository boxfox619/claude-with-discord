/**
 * 외출 모드 홈캠.
 * 외출 모드가 켜지면 아이패드 현황판 화면이 카메라를 켜고, 지금 화면(정지 사진)을 몇 초마다, 움직임이 보이면 짧은 영상(소리 없음)을 보낸다.
 * 집 안 사진·영상은 이 Mac 밖으로 내보내지 않는다. 지금 화면은 메모리에 한 장만, 움직임 영상은 data/homecam 에만 두고
 * 보기 화면(/voice/cam)으로만 보여 준다. 디스코드에는 글 알림만 올린다.
 * 켜고 끄기: 음성 비서 채널 글 「외출 모드 켜/꺼」(허용된 사용자 또는 등록한 웹후크 = 아이폰 단축어 자동화), 말 「나 나갈게」「나 왔어」, 화면의 「집에 왔어요」
 */
import type { Client, Message, TextChannel } from "discord.js";
import { ChannelType } from "discord.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { getConfig, isAllowedUser } from "../config.js";

const STATE_PATH = resolve(process.cwd(), "data", "homecam.json");
const CLIP_DIR = resolve(process.cwd(), "data", "homecam");
const KEEP_CLIPS_MS = 14 * 24 * 3600 * 1000;
const MENTION_EVERY_MS = 2 * 60 * 1000; // 알림이 쏟아지지 않게 부르는 간격
const SILENT_LIMIT_MS = 60 * 1000; // 카메라 화면이 이만큼 안 오면 알린다
const WATCH_EVERY_MS = 15 * 1000;
const LEAVING_MS = 60 * 1000; // 켠 직후에는 나가는 본인이 찍히므로 움직임을 보지 않는다
const LAST_CLIP_MS = 60 * 1000; // 끄는 순간 찍고 있던 영상은 이 안에 오면 받는다
const WATCHED_FOR_MS = 10 * 1000; // 누가 보고 있으면 아이패드가 화면을 더 자주 보낸다
const LIST_CLIPS = 40;
const CLIP_NAME = /^\d{8}-\d{6}-\d{1,3}-(snap|clip)\.(jpg|mp4|webm)$/;
const MAX_POSTS_PER_HOUR = 60;
const ON_COMMAND = /^!?\s*외출\s*(모드)?\s*(켜|켜줘|켜기|시작|on)\s*$/i;
const OFF_COMMAND = /^!?\s*(귀가|외출\s*(모드)?\s*(꺼|꺼줘|끄기|끝|off))\s*$/i;

// 말은 문장 전체가 맞을 때만 받는다 (「나갈 때 뭐 챙겨야 해」 같은 말은 음성 비서에게 넘긴다)
const LEAVE_WORDS = /^(?:(?:나|저)\s*)?(?:이제\s*|지금\s*)?(?:나갈게|나갈께|나간다|나가요|나갔다\s*올게|나갔다\s*올께|나갔다\s*온다|다녀올게|다녀올께|다녀오겠습니다|외출할게|외출할께|외출한다|외출해)(?:요)?$/;
// 「집에 왔어」는 가족이 왔는지 묻는 말일 수 있어 「나」가 붙을 때만 귀가로 본다
const HOME_WORDS = /^(?:(?:(?:나|저)\s+)?(?:이제\s*|지금\s*|방금\s*)?(?:다녀왔어|다녀왔습니다|귀가했어)|(?:나|저)\s+(?:이제\s*|지금\s*|방금\s*)?(?:집에\s*)?(?:왔어|왔다|왔습니다|갔다\s*왔어|돌아왔어|돌아왔다|도착했어|들어왔어))(?:요)?$/;
const HOME_GLUED = /^(?:나|저)(?:집에)?왔어(?:요)?$/; // 받아 적기가 붙여 쓴 「나 왔어」. 「(뭐가) 나왔어」와 같아 아이패드에서만 받는다
const MODE_WORDS = /^외출\s*모드\s*(?:를|을|로|는)?\s*(?:좀\s*)?(?:(켜|켜\s*줘|켜\s*줄래|시작|시작해|시작해\s*줘)|(?:꺼|꺼\s*줘|꺼\s*줄래|끄기|끝|종료|종료해|종료해\s*줘|해제|해제해|해제해\s*줘))(?:요)?$/;

/** 나간다는 말이면 true, 돌아왔다는 말이면 false, 아니면 null */
export function parseAwayCommand(text: string, atHome = false): boolean | null {
  if (text.includes("?")) return null; // 묻는 말로는 켜고 끄지 않는다
  const plain = text.replace(/[.,!~]/g, " ").replace(/\s+/g, " ").trim();
  const mode = MODE_WORDS.exec(plain);
  if (mode) return mode[1] !== undefined;
  if (LEAVE_WORDS.test(plain)) return true;
  if (HOME_WORDS.test(plain) || (atHome && HOME_GLUED.test(plain))) return false;
  return null;
}

export type CamEvent = "frame" | "snap" | "clip";

export interface CamClip {
  name: string;
  kind: "snap" | "clip";
  at: number;
}

interface CamState {
  away: boolean;
  since?: string;
}

function readState(): CamState {
  if (!existsSync(STATE_PATH)) return { away: false };
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, "utf-8")) as Partial<CamState>;
    return { away: parsed.away === true, since: parsed.since };
  } catch {
    return { away: false };
  }
}

function formatTime(date: Date): string {
  return date.toLocaleTimeString("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fileStamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

function extensionFor(mime: string, kind: CamEvent): string {
  if (kind === "snap") return "jpg";
  return mime.includes("webm") ? "webm" : "mp4";
}

export class HomeCam {
  private state: CamState = readState();
  private readonly bootAt = Date.now();
  private frame: { body: Buffer; at: number } | null = null; // 지금 화면 한 장. 파일로 남기지 않는다
  private viewedAt = 0;
  private offAt = 0;
  private lastSeenAt = 0; // 아이패드 카메라 화면이 마지막으로 온 때
  private announced = false; // 이번 외출에 「지켜보기 시작」을 올렸는지
  private silentWarned = false;
  private lastMentionAt = 0;
  private postTimes: number[] = [];

  constructor(
    private readonly client: Client,
    private readonly channelId: string,
  ) {}

  isAway(): boolean {
    return this.state.away;
  }

  /** 음성 비서 채널 맨 위 글로 켜고 끈다 */
  listen(): void {
    this.client.on("messageCreate", (message) => {
      this.handleCommand(message).catch((err) => console.error("[homecam] command failed:", err));
    });
    setInterval(() => {
      this.watchSilence();
    }, WATCH_EVERY_MS).unref();
  }

  async setAway(on: boolean, source: string): Promise<void> {
    if (this.state.away === on) {
      // 말과 아이폰 자동화가 둘 다 신호를 주는 것이 보통이라, 글로 시킨 때만 답한다
      if (source === "디스코드") this.post(on ? "🏠 이미 외출 모드예요." : "🏠 외출 모드가 이미 꺼져 있어요.");
      return;
    }
    this.state = on ? { away: true, since: new Date().toISOString() } : { away: false };
    mkdirSync(dirname(STATE_PATH), { recursive: true });
    writeFileSync(STATE_PATH, JSON.stringify(this.state, null, 2));
    this.frame = null;
    if (!on) this.offAt = Date.now();
    this.announced = false;
    this.silentWarned = false;
    const text = on
      ? `🏠 외출 모드 켰어요 (${source}). 움직임이 보이면 글로 알려 드려요. 영상은 Mac 에만 저장해요.`
      : `🏠 외출 모드 껐어요 (${source}).`;
    // 집에서 끈 것은 본인이 아닐 수도 있어 부른다
    this.post(text, !on && (source === "음성" || source === "아이패드 화면"));
  }

  /** 아이패드 화면이 보낸 사진·영상. 외출 모드가 아닐 때 온 것은 버린다 */
  async receive(kind: CamEvent, body: Buffer, mime: string): Promise<boolean> {
    const lastClip = kind === "clip" && Date.now() - this.offAt < LAST_CLIP_MS;
    if (!this.state.away && !lastClip) return false;
    if (kind === "frame") {
      this.frame = { body, at: Date.now() };
      this.markAlive();
      return true;
    }
    const now = new Date();
    const name = `${fileStamp(now)}-${now.getMilliseconds()}-${kind}.${extensionFor(mime, kind)}`;
    this.saveClip(name, body);
    if (kind === "snap" && this.allowPost()) this.post(`🚨 집에서 움직임이 보여요 (${formatTime(now)})`, true);
    return true;
  }

  /** 켠 뒤 움직임을 보기 시작할 때까지 남은 시간 */
  quietMs(): number {
    const since = Date.parse(this.state.since ?? "") || 0;
    return this.state.away ? Math.max(since + LEAVING_MS - Date.now(), 0) : 0;
  }

  /** 보기 화면이 열려 있는지 */
  isWatched(): boolean {
    return Date.now() - this.viewedAt < WATCHED_FOR_MS;
  }

  /** 보기 화면에 줄 지금 화면. 외출 모드가 꺼지면 없다 */
  view(): Buffer | null {
    this.viewedAt = Date.now();
    return this.frame?.body ?? null;
  }

  status(): { away: boolean; since: string | null; frameAt: number | null } {
    return { away: this.state.away, since: this.state.since ?? null, frameAt: this.frame?.at ?? null };
  }

  /** 저장해 둔 움직임 사진·영상, 최신부터 */
  clips(): CamClip[] {
    if (!existsSync(CLIP_DIR)) return [];
    return readdirSync(CLIP_DIR)
      .filter((name) => CLIP_NAME.test(name))
      .sort()
      .reverse()
      .slice(0, LIST_CLIPS)
      .map((name) => ({ name, kind: name.includes("-snap.") ? "snap" : "clip", at: statSync(join(CLIP_DIR, name)).mtimeMs }));
  }

  clipPath(name: string): string | null {
    const path = join(CLIP_DIR, name);
    return CLIP_NAME.test(name) && existsSync(path) ? path : null;
  }

  private async handleCommand(message: Message): Promise<void> {
    if (message.channelId !== this.channelId) return;
    const text = message.content.trim();
    const on = ON_COMMAND.test(text);
    if (!on && !OFF_COMMAND.test(text)) return;
    const source = this.commandSource(message);
    if (!source) return;
    await this.setAway(on, source);
  }

  /** 허용된 사용자 글이면 「디스코드」, 등록한 웹후크(아이폰 자동화)면 「아이폰」, 그 밖은 무시 */
  private commandSource(message: Message): string | null {
    const webhookId = getConfig().voice?.home_cam_webhook_id;
    if (message.webhookId) return webhookId && message.webhookId === webhookId ? "아이폰" : null;
    if (message.author.bot) return null;
    return isAllowedUser(getConfig(), message.author.id) ? "디스코드" : null;
  }

  private markAlive(): void {
    this.lastSeenAt = Date.now();
    if (this.silentWarned) {
      this.silentWarned = false;
      this.post("📷 아이패드 카메라가 다시 지켜보고 있어요.");
      return;
    }
    if (this.announced) return;
    this.announced = true;
    this.post("📷 아이패드 카메라가 지켜보기 시작했어요.");
  }

  /** 외출 중에 카메라 생존 신호가 끊기면 한 번 알린다 (켠 직후 안 켜지는 경우 포함) */
  private watchSilence(): void {
    if (!this.state.away || this.silentWarned) return;
    const since = Math.max(this.lastSeenAt, this.bootAt, Date.parse(this.state.since ?? "") || 0);
    if (Date.now() - since < SILENT_LIMIT_MS) return;
    this.silentWarned = true;
    this.post("⚠️ 아이패드 카메라 화면이 1분째 안 와요. 아이패드에 「작업 현황 S」가 떠 있어야 카메라가 켜져요.", true);
  }

  private allowPost(): boolean {
    const hourAgo = Date.now() - 3600 * 1000;
    this.postTimes = this.postTimes.filter((t) => t > hourAgo);
    if (this.postTimes.length >= MAX_POSTS_PER_HOUR) return false;
    this.postTimes = [...this.postTimes, Date.now()];
    return true;
  }

  private saveClip(name: string, body: Buffer): void {
    mkdirSync(CLIP_DIR, { recursive: true });
    writeFileSync(join(CLIP_DIR, name), body, { mode: 0o600 });
    this.pruneClips();
  }

  private pruneClips(): void {
    const cutoff = Date.now() - KEEP_CLIPS_MS;
    for (const file of readdirSync(CLIP_DIR)) {
      const path = join(CLIP_DIR, file);
      if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
    }
  }

  /** 글만 올린다 (사진·영상은 밖으로 내보내지 않는다). 디스코드가 안 돼도 켜고 끄기와 저장은 그대로 된다 */
  private post(content: string, mention = false): void {
    this.send(content, mention).catch((err) => console.error("[homecam] post failed:", err instanceof Error ? err.message : err));
  }

  private async send(content: string, mention: boolean): Promise<void> {
    const channel = await this.client.channels.fetch(this.channelId);
    if (!channel || channel.type !== ChannelType.GuildText) return;
    const userId = getConfig().allowed_users?.[0];
    const shouldMention = mention && userId && Date.now() - this.lastMentionAt > MENTION_EVERY_MS;
    if (shouldMention) this.lastMentionAt = Date.now();
    await (channel as TextChannel).send({
      content: shouldMention ? `<@${userId}> ${content}` : content,
      allowedMentions: { users: shouldMention && userId ? [userId] : [] },
    });
  }
}
