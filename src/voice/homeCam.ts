/**
 * 외출 모드 홈캠.
 * 외출 모드가 켜지면 아이패드 현황판 화면이 카메라를 켜고, 움직임이 보일 때만 사진과 짧은 영상(소리 없음)을 보낸다.
 * 이 모듈은 상태를 들고 있다가 받은 사진·영상을 디스코드 음성 비서 채널에 올린다.
 * 켜고 끄기: 음성 비서 채널 맨 위에 「외출 모드 켜/꺼」 (허용된 사용자 또는 등록한 웹후크 = 아이폰 단축어 자동화)
 */
import type { Client, Message, TextChannel } from "discord.js";
import { ChannelType } from "discord.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { getConfig, isAllowedUser } from "../config.js";

const STATE_PATH = resolve(process.cwd(), "data", "homecam.json");
const CLIP_DIR = resolve(process.cwd(), "data", "homecam");
const KEEP_CLIPS_MS = 14 * 24 * 3600 * 1000;
const DISCORD_FILE_LIMIT = 9.5 * 1024 * 1024;
const MENTION_EVERY_MS = 2 * 60 * 1000; // 알림이 쏟아지지 않게 부르는 간격
const SILENT_LIMIT_MS = 3 * 60 * 1000; // 카메라 생존 신호가 이만큼 끊기면 알린다
const WATCH_EVERY_MS = 60 * 1000;
const MAX_POSTS_PER_HOUR = 60;
const ON_COMMAND = /^!?\s*외출\s*(모드)?\s*(켜|켜줘|켜기|시작|on)\s*$/i;
const OFF_COMMAND = /^!?\s*(귀가|외출\s*(모드)?\s*(꺼|꺼줘|끄기|끝|off))\s*$/i;

export type CamEvent = "alive" | "snap" | "clip";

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
  private lastSeenAt = 0; // 아이패드 카메라가 마지막으로 살아 있다고 알린 때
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
      this.watchSilence().catch((err) => console.error("[homecam] watch failed:", err));
    }, WATCH_EVERY_MS).unref();
  }

  async setAway(on: boolean, source: string): Promise<void> {
    if (this.state.away === on) {
      await this.post(on ? "🏠 이미 외출 모드예요." : "🏠 외출 모드가 이미 꺼져 있어요.");
      return;
    }
    this.state = on ? { away: true, since: new Date().toISOString() } : { away: false };
    writeFileSync(STATE_PATH, JSON.stringify(this.state, null, 2));
    this.announced = false;
    this.silentWarned = false;
    const text = on
      ? `🏠 외출 모드 켰어요 (${source}). 아이패드가 움직임을 볼 때만 사진과 영상을 올려요.`
      : `🏠 외출 모드 껐어요 (${source}).`;
    await this.post(text);
  }

  /** 아이패드 화면이 보낸 사진·영상. 외출 모드가 아닐 때 온 것은 버린다 */
  async receive(kind: CamEvent, body: Buffer, mime: string): Promise<boolean> {
    if (!this.state.away) return false;
    if (kind === "alive") {
      await this.markAlive();
      return true;
    }
    const now = new Date();
    const name = `${fileStamp(now)}-${now.getMilliseconds()}-${kind}.${extensionFor(mime, kind)}`;
    const path = this.saveClip(name, body); // 디스코드 한도에 걸려도 Mac 에는 남긴다
    if (!this.allowPost()) return true;
    const label = kind === "snap" ? `🚨 움직임 감지 ${formatTime(now)}` : `🎥 영상 ${formatTime(now)}`;
    if (body.length > DISCORD_FILE_LIMIT) {
      await this.post(`${label} — 파일이 커서 Mac 에만 저장했어요: ${path}`, undefined, kind === "snap");
      return true;
    }
    await this.post(label, { attachment: body, name }, kind === "snap");
    return true;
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

  private async markAlive(): Promise<void> {
    this.lastSeenAt = Date.now();
    if (this.silentWarned) {
      this.silentWarned = false;
      await this.post("📷 아이패드 카메라가 다시 지켜보고 있어요.");
      return;
    }
    if (this.announced) return;
    this.announced = true;
    await this.post("📷 아이패드 카메라가 지켜보기 시작했어요.");
  }

  /** 외출 중에 카메라 생존 신호가 끊기면 한 번 알린다 (켠 직후 안 켜지는 경우 포함) */
  private async watchSilence(): Promise<void> {
    if (!this.state.away || this.silentWarned) return;
    const since = Math.max(this.lastSeenAt, Date.parse(this.state.since ?? "") || 0);
    if (Date.now() - since < SILENT_LIMIT_MS) return;
    this.silentWarned = true;
    await this.post("⚠️ 아이패드 카메라 신호가 3분째 없어요. 현황판 화면이 켜져 있는지 봐 주세요.", undefined, true);
  }

  private allowPost(): boolean {
    const hourAgo = Date.now() - 3600 * 1000;
    this.postTimes = this.postTimes.filter((t) => t > hourAgo);
    if (this.postTimes.length >= MAX_POSTS_PER_HOUR) return false;
    this.postTimes = [...this.postTimes, Date.now()];
    return true;
  }

  private saveClip(name: string, body: Buffer): string {
    mkdirSync(CLIP_DIR, { recursive: true });
    const path = join(CLIP_DIR, name);
    writeFileSync(path, body);
    this.pruneClips();
    return path;
  }

  private pruneClips(): void {
    const cutoff = Date.now() - KEEP_CLIPS_MS;
    for (const file of readdirSync(CLIP_DIR)) {
      const path = join(CLIP_DIR, file);
      if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
    }
  }

  private async post(content: string, file?: { attachment: Buffer; name: string }, mention = false): Promise<void> {
    const channel = await this.client.channels.fetch(this.channelId);
    if (!channel || channel.type !== ChannelType.GuildText) return;
    const userId = getConfig().allowed_users?.[0];
    const shouldMention = mention && userId && Date.now() - this.lastMentionAt > MENTION_EVERY_MS;
    if (shouldMention) this.lastMentionAt = Date.now();
    await (channel as TextChannel).send({
      content: shouldMention ? `<@${userId}> ${content}` : content,
      files: file ? [file] : [],
      allowedMentions: { users: shouldMention && userId ? [userId] : [] },
    });
  }
}
