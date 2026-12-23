/**
 * 아이패드 시리 단축어가 부르는 HTTP 입구.
 * POST /voice/ask {"text": "..."}  (Authorization: Bearer <VOICE_API_TOKEN>)
 *   ?format=mp3 (기본) → audio/mpeg, 답 글자는 X-Reply-Text 헤더(URL 인코딩)
 *   ?format=json       → {"reply", "timedOut", "elapsedMs", "contextTokens"}
 * GET /voice/board       아이패드 작업 현황판 화면(빈 껍데기, 열쇠는 ?k= 로 한 번 받아 기기에 저장)
 * GET /voice/board.json  작업 보드 상태 (Bearer <현황판 열쇠>. boardKey() 참고)
 * POST /voice/board/ask  현황판 화면이 「클로드」 뒤 말을 보내는 곳 (Bearer <명령 열쇠>, 형식은 /voice/ask 와 같다)
 *   ?parts=1 이면 첫 문장 소리만 주고(X-Reply-Id, X-Reply-Parts), 나머지는 GET /voice/board/reply.mp3?id=&part= 로 이어 받는다
 * GET /voice/board/away  외출 모드인지 (Bearer <명령 열쇠>. 집이 비었는지라 주소에 남는 현황판 열쇠로는 주지 않는다)
 * POST /voice/board/hear?follow=0|1|2|3  현황판이 자른 말소리 조각(16kHz 모노 WAV)을 받아 적는다 → {"heard", "wake", "command", "mine"}
 *   follow 1 은 부름 없이 들린 새 말(사용자 목소리만 받는다), 2 는 이미 받은 명령에 이어 붙인 소리,
 *   3 은 부르기만 한 조각에 이어 붙인 소리(이름이 들리면 0, 놓쳤으면 1 처럼 받는다)
 * POST /voice/board/status  현황판이 듣기 상태를 알린다 → {"build", "test"} (화면이 바뀌었는지, 틀어 볼 점검 소리가 있는지)
 * GET /voice/board/test.mp3  점검 소리 (아이패드 스피커로 틀어 마이크로 다시 듣게 한다)
 * POST /voice/board/away {"on": false}  화면의 「집에 왔어요」 (Bearer <명령 열쇠>. 끄기만 된다)
 * POST /voice/board/cam?kind=frame|snap|clip  외출 모드 중 지금 화면과 움직임 사진·영상 (Bearer <명령 열쇠>, 본문은 파일 그대로)
 * GET /voice/cam         집 카메라 보기 화면(빈 껍데기). 열쇠는 #k= 로 한 번 받아 기기에 저장한다
 * GET /voice/cam/state, /voice/cam/live.jpg, /voice/cam/file/:name  상태, 지금 화면, 저장한 움직임 (Bearer <보기 열쇠>)
 *   집 안 영상이라 https 이거나 Tailscale·이 Mac 안에서 온 요청에만 준다
 * POST /voice/away {"on": true|false}  외출 모드 켜고 끄기 (Bearer <VOICE_API_TOKEN>)
 * GET /voice/hearing       최근에 들은 말과 아이패드 듣기 상태 (Bearer <VOICE_API_TOKEN>)
 * POST /voice/hearing/test {"text", "volume"?}  아이패드가 스피커로 틀 점검 소리를 만든다 (Bearer <VOICE_API_TOKEN>)
 * POST /voice/hearing/test-audio?volume=&record=1  소리 파일(audio/*)을 그대로 점검 소리로 쓴다. record 면 이어진 답의 마이크·스피커 소리를 한 번 모은다 (Bearer <VOICE_API_TOKEN>)
 * GET /voice/hearing/echo-record  그렇게 모은 소리를 한 번 내주고 지운다 (Bearer <VOICE_API_TOKEN>)
 * 야간 모드(nightMode.ts)면 답에 소리를 넣지 않는다. 현황판에는 {"reply", "quiet": true}, 단축어에는 소리 없는 mp3 를 준다
 * GET /voice/shortcut/leave.shortcut|home.shortcut?k=  아이폰 외출·귀가 단축어 내려받기 (사파리로 열어야 해서 전용 열쇠를 주소에 넣는다)
 * GET /voice/ca.crt      아이패드에 넣을 홈캠 인증서 (공개 인증서라 열쇠 없이 준다)
 * 카메라는 https 에서만 켜지므로 data/certs 에 인증서가 있으면 같은 화면을 https 로도 연다.
 */
import express from "express";
import type { Server } from "http";
import { createServer as createHttpsServer } from "https";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { createHash, randomUUID, timingSafeEqual } from "crypto";
import { generateAudio, extractTextForTTS, warmUpTTS } from "../utils/audioGenerator.js";
import type { VoiceManager } from "./voiceManager.js";
import { boardKey, boardTalkKey, camViewKey, readWorkBoard, shortcutKey } from "./workBoard.js";
import type { ShortTitles } from "./shortTitles.js";
import { WORK_BOARD_HTML } from "./workBoardPage.js";
import { HOME_CAM_HTML } from "./homeCamPage.js";
import { parseAwayCommand, type CamEvent, type HomeCam } from "./homeCam.js";
import { Hearing, isUsableWav } from "./hear.js";
import { parseNightCommand, type NightMode } from "./nightMode.js";
import { isEndCommand, parseViewCommand } from "./boardCommands.js";
import type { VoiceConfig } from "../types.js";

const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 3858;
const DEFAULT_HTTPS_PORT = 3859;
const CERT_DIR = resolve(process.cwd(), "data", "certs");
const SHORTCUT_DIR = resolve(process.cwd(), "data", "shortcuts"); // scripts/homecam-shortcuts.py 가 만든다
const SHORTCUTS: Record<string, string> = { "leave.shortcut": "집 나갈 때", "home.shortcut": "집에 왔을 때" };
const CAM_EVENTS: readonly CamEvent[] = ["frame", "snap", "clip"];
const MAX_CAM_UPLOAD = "50mb"; // 사파리가 영상 비트레이트를 무시할 때가 있다. 큰 파일은 Mac 에만 남긴다
const MAX_HEAR_UPLOAD = "2mb"; // 이어 붙인 명령은 길어야 50초(약 1.6MB)
const TEST_SOUND_MS = 30_000; // 점검 소리는 만든 뒤 이 시간 안에 화면이 가져가야 튼다
const MAX_TEST_CHARS = 200;
const MAX_TEST_PARTS = 4;
const MAX_TEST_UPLOAD = "4mb";
const MAX_ECHO_RECORD = "16mb";
const RECORD_WINDOW_MS = 180_000; // 시킨 뒤 이 시간이 지나 온 소리는 받지 않는다
// 화면이 바뀌면 값이 달라져 열려 있던 아이패드 화면이 스스로 새로 받는다
const BOARD_BUILD = createHash("sha1").update(WORK_BOARD_HTML).digest("hex").slice(0, 10);
const BOARD_HTML = WORK_BOARD_HTML.replace("__BUILD__", BOARD_BUILD);
// 0.2초짜리 소리 없는 mp3. 단축어는 mp3 를 받아야 다음으로 넘어간다
const SILENT_MP3 = Buffer.from("//NExAAAAANIAAAAAExBTUU0LjFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTQu//NExFMAAANIAAAAADFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTQu//NExKYAAANIAAAAADFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTQu//NExKwAAANIAAAAADFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTQu//NExKwAAANIAAAAADFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTQu//NExKwAAANIAAAAADFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTQu//NExKwAAANIAAAAADFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTQu//NExKwAAANIAAAAADFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVTEFNRTQu//NExKwAAANIAAAAADFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//NExKwAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//NExKwAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV", "base64");
const MAX_TEXT_CHARS = 2000;
const REPLY_KEEP_MS = 5 * 60_000;
const FIRST_PIECE_CHARS = 12; // 첫 토막은 짧게 (빨리 읽기 시작하려고)
const NEXT_PIECE_CHARS = 60;
const MAX_PIECES = 6;
const TTS_HEDGE_MS = 900; // 소리 만들기는 보통 1초 안팎인데 가끔 3~6초로 늘어진다

/** 읽을 글을 문장 단위 토막으로 나눈다. 너무 짧은 문장은 다음 문장과 붙인다 */
export function splitForSpeech(text: string): string[] {
  // 문장 끝 부호 뒤에 빈칸이 올 때만 끊는다 (3.5도 같은 소수점은 끊지 않는다)
  const sentences = text.split(/(?<=[.!?])\s+/);
  const pieces: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    current += (current ? " " : "") + sentence;
    const enough = current.trim().length >= (pieces.length === 0 ? FIRST_PIECE_CHARS : NEXT_PIECE_CHARS);
    if (enough && pieces.length < MAX_PIECES - 1) {
      pieces.push(current.trim());
      current = "";
    }
  }
  if (current.trim()) pieces.push(current.trim());
  return pieces.length > 0 ? pieces : [text];
}

/** 첫 토막이 늦으면 같은 소리를 한 번 더 청해 먼저 온 것을 쓴다. 둘 다 실패하면 null */
export function firstOf(make: () => Promise<Buffer | null>, hedgeMs = TTS_HEDGE_MS): Promise<Buffer | null> {
  return new Promise((done) => {
    let running = 0;
    let hedged = false;
    const run = () => {
      running++;
      make()
        .catch(() => null)
        .then((audio) => {
          running--;
          if (!audio && !hedged) return hedge();
          if (!audio && running > 0) return;
          hedged = true; // 끝났으면 예비 요청을 내지 않는다
          clearTimeout(timer);
          done(audio);
        });
    };
    const hedge = () => {
      if (hedged) return;
      hedged = true;
      run();
    };
    const timer = setTimeout(hedge, hedgeMs);
    run();
    timer.unref();
  });
}

/**
 * 답을 쓰는 도중에 이미 끝난 문장의 소리부터 만든다. 답이 다 됐을 때 같은 문장이면 그 소리를 쓴다.
 * 답이 바뀌었으면(도구를 쓰기 전에 한 말 등) 만든 소리는 버려진다.
 */
export class EarlySpeech {
  private readonly made = new Map<string, Promise<Buffer | null>>();

  constructor(private readonly make: (piece: string) => Promise<Buffer | null>) {}

  /** 마지막 토막은 아직 쓰는 중이라 만들지 않는다 */
  onPartialText = (text: string): void => {
    splitForSpeech(extractTextForTTS(text)).slice(0, -1).forEach((piece, i) => { this.sound(piece, i); });
  };

  sound(piece: string, index: number): Promise<Buffer | null> {
    const known = this.made.get(piece);
    if (known) return known;
    const sound = index === 0 ? firstOf(() => this.make(piece)) : this.make(piece).catch(() => null);
    this.made.set(piece, sound);
    return sound;
  }
}

const MIN_TOKEN_LENGTH = 24;
const MAX_HEADER_CHARS = 800; // 한글은 URL 인코딩하면 9배로 커진다

function isValidToken(header: string | undefined, expected: string): boolean {
  const given = Buffer.from((header ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** 암호화된 길로 온 요청인지: https, Tailscale(100.64.0.0/10), 이 Mac 안 */
export function isPrivatePath(secure: boolean, address: string | undefined): boolean {
  if (secure) return true;
  const ip = (address ?? "").replace(/^::ffff:/, "");
  if (ip === "127.0.0.1" || ip === "::1") return true;
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] < 128;
}

const ROTATE_SECONDS = { fallback: 9, min: 4, max: 60 };
const TALK_SECONDS = { fallback: 25, min: 5, max: 60 };

function clampSeconds(value: unknown, { fallback, min, max }: { fallback: number; min: number; max: number }): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(value, min), max) : fallback;
}

interface VoiceHttpOptions {
  /** 현황판에 크게 띄울 짧은 제목을 붙인다 */
  titles?: Pick<ShortTitles, "apply">;
  /** 물을 때마다 읽는다 (설정을 바꾸면 봇을 다시 띄우지 않아도 화면이 따라간다) */
  board?: () => Pick<VoiceConfig, "board_rotate_seconds" | "talk_seconds" | "voice_match">;
  host?: string;
  port?: number;
  httpsPort?: number;
  guildId?: string;
}

export function startVoiceHttp(
  manager: Pick<VoiceManager, "ask" | "cancel" | "warmUp" | "markDelivered">,
  homeCam: Pick<HomeCam, "isAway" | "receive" | "setAway" | "quietMs" | "isWatched" | "view" | "status" | "clips" | "clipPath">,
  night: Pick<NightMode, "status" | "set">,
  options: VoiceHttpOptions,
): Server[] {
  const token = process.env.VOICE_API_TOKEN?.trim();
  if (!token || token.length < MIN_TOKEN_LENGTH) {
    console.warn("[voice] VOICE_API_TOKEN 이 없거나 너무 짧아 음성 HTTP 를 켜지 않습니다.");
    return [];
  }

  warmUpTTS();
  const app = express();
  app.get("/voice/health", (_req, res) => {
    res.json({ ok: true });
  });
  // 화면 껍데기에는 데이터가 없다. 데이터는 아래 토큰 검사를 거친 board.json 으로만 나간다
  app.get("/voice/ca.crt", (_req, res) => {
    const caPath = resolve(CERT_DIR, "ca.crt");
    if (!existsSync(caPath)) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.type("application/x-x509-ca-cert").send(readFileSync(caPath));
  });
  app.get("/voice/board", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.type("html").send(BOARD_HTML);
  });

  // 현황판 열쇠: 아이패드 홈 화면 앱 주소(?k=)에 들어가는 열쇠라 음성 열쇠(단축어용)와 나눈다
  const readKey = boardKey(token);
  app.get("/voice/board.json", (req, res) => {
    if (!isValidToken(req.header("authorization"), readKey)) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    const board = readWorkBoard(options.guildId);
    if (!board) {
      res.status(503).json({ error: "작업 보드 상태 파일을 읽지 못했습니다" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    const settings = options.board?.() ?? {};
    res.json({
      ...board,
      items: options.titles?.apply(board.items) ?? board.items,
      rotateMs: clampSeconds(settings.board_rotate_seconds, ROTATE_SECONDS) * 1000,
      talkMs: clampSeconds(settings.talk_seconds, TALK_SECONDS) * 1000,
    });
  });

  // 여러 토막으로 나눈 답의 뒷부분 소리. 화면이 이어서 가져간다
  const replySounds = new Map<string, { at: number; sounds: Promise<Buffer | null>[] }>();

  /** 음성 비서를 거치지 않고 바로 처리하는 말(외출·야간 모드)의 답. 아니면 null */
  async function quickReply(text: string, fromBoard: boolean): Promise<string | null> {
    const awayCommand = parseAwayCommand(text, fromBoard);
    if (awayCommand !== null) {
      const changed = homeCam.isAway() !== awayCommand;
      await homeCam.setAway(awayCommand, "음성");
      if (awayCommand) return changed ? "다녀오세요. 집은 카메라로 지켜볼게요." : "이미 외출 모드예요.";
      return changed ? "어서 오세요. 카메라는 껐어요." : "어서 오세요.";
    }
    // 집이 비어 있을 때 아이패드 앞에서 나는 말로는 일을 시키지 못하게 한다
    if (fromBoard && homeCam.isAway()) return "지금은 외출 모드예요. 돌아오셨으면 「나 왔어」라고 말해 주세요.";
    const nightCommand = parseNightCommand(text);
    if (nightCommand === null) return null;
    night.set(nightCommand);
    return nightCommand ? "야간 모드를 켰어요. 답은 화면에 글로만 보여 드릴게요." : "야간 모드를 껐어요.";
  }

  async function answer(req: express.Request, res: express.Response): Promise<void> {
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!text || text.length > MAX_TEXT_CHARS) {
      res.status(400).json({ error: "text 가 비었거나 너무 깁니다" });
      return;
    }
    try {
      const fromBoard = req.path === "/voice/board/ask";
      // 생각하는 동안 이어 한 말이면 하던 답을 그만두고 두 말을 합쳐 답한다
      if (fromBoard && req.body.merge === true) manager.cancel(true);
      const quick = await quickReply(text, fromBoard);
      const inParts = req.query.parts === "1";
      const speech = new EarlySpeech(generateAudio);
      const onPartialText = inParts && !night.status().on ? speech.onPartialText : undefined;
      const result = quick === null
        ? await manager.ask(text, { cutOff: fromBoard && req.body.cutOff === true, onPartialText })
        : { reply: quick, timedOut: false, elapsedMs: 0 };
      if ("cancelled" in result && result.cancelled) {
        res.status(409).json({ cancelled: true });
        return;
      }
      // 답을 만드는 사이에 밤이 됐거나 비서가 야간 모드를 바꿨을 수 있어 소리를 만들기 직전에 본다
      const nightNow = night.status();
      res.setHeader("X-Night", encodeURIComponent(JSON.stringify(nightNow)));
      if (nightNow.on || req.query.format === "json") manager.markDelivered();
      if (req.query.format === "json") {
        res.json({ ...result, quiet: nightNow.on });
        return;
      }
      if (nightNow.on) {
        if (req.query.parts === "1") {
          res.json({ reply: result.reply, quiet: true });
          return;
        }
        res.setHeader("X-Reply-Text", encodeURIComponent(result.reply.slice(0, MAX_HEADER_CHARS)));
        res.type("audio/mpeg").send(SILENT_MP3);
        return;
      }
      const ttsStartedAt = Date.now();
      const spoken = extractTextForTTS(result.reply);
      // 현황판 화면(parts=1)에는 첫 문장 소리부터 주고 나머지는 이어서 가져가게 한다. 긴 답을 통째로 만들면 10초 넘게 조용하다
      const pieces = inParts ? splitForSpeech(spoken) : [spoken];
      const sounds = pieces.map((piece, i) => speech.sound(piece, i));
      const audio = await sounds[0];
      console.log(`[voice] tts first ${Date.now() - ttsStartedAt}ms (${result.reply.length}자, ${pieces.length}토막)`);
      if (!audio) {
        res.json(result);
        if (!res.destroyed) manager.markDelivered();
        return;
      }
      res.setHeader("Content-Type", "audio/mpeg");
      // 토막마다 한 줄. 화면이 지금 읽는 토막을 자막으로 띄운다
      const shown = req.query.parts === "1" ? pieces.map((piece) => piece.replace(/\s+/g, " ")).join("\n") : result.reply;
      res.setHeader("X-Reply-Text", encodeURIComponent(shown.slice(0, MAX_HEADER_CHARS)));
      if (pieces.length > 1) {
        const id = randomUUID();
        const now = Date.now();
        for (const [key, value] of replySounds) if (now - value.at > REPLY_KEEP_MS) replySounds.delete(key);
        replySounds.set(id, { at: now, sounds });
        res.setHeader("X-Reply-Id", id);
        res.setHeader("X-Reply-Parts", String(pieces.length));
      }
      res.send(audio);
      if (!res.destroyed) manager.markDelivered();
    } catch (err) {
      console.error("[voice] ask failed:", err);
      res.status(500).json({ error: "처리하지 못했습니다" });
    }
  }

  // 현황판 화면의 늘 듣기. 주소에 남는 현황판 열쇠가 아니라 기기에만 넣어 둔 명령 열쇠로 받는다 (본문보다 열쇠를 먼저 본다)
  const talkKey = boardTalkKey(token);
  app.post(
    "/voice/board/ask",
    (req, res, next) => {
      if (isValidToken(req.header("authorization"), talkKey)) return next();
      res.status(401).json({ error: "unauthorized" });
    },
    express.json({ limit: "20kb" }),
    answer,
  );
  const requireTalkKey: express.RequestHandler = (req, res, next) => {
    if (isValidToken(req.header("authorization"), talkKey)) return next();
    res.status(401).json({ error: "unauthorized" });
  };
  app.post("/voice/board/cancel", requireTalkKey, (_req, res) => {
    manager.cancel(false);
    res.json({ ok: true });
  });
  app.get("/voice/board/reply.mp3", requireTalkKey, (req, res) => {
    const sound = replySounds.get(String(req.query.id))?.sounds[Number(req.query.part)];
    if (!sound) {
      res.status(404).json({ error: "not found" });
      return;
    }
    sound.then((audio) => {
      if (!audio) {
        res.status(404).json({ error: "not found" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.type("audio/mpeg").send(audio);
    });
  });
  app.get("/voice/board/away", requireTalkKey, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ away: homeCam.isAway(), quietMs: homeCam.quietMs() });
  });
  app.post("/voice/board/away", requireTalkKey, express.json({ limit: "1kb" }), (req, res) => {
    if (req.body?.on !== false) {
      res.status(400).json({ error: "끄기만 할 수 있습니다" });
      return;
    }
    homeCam
      .setAway(false, "아이패드 화면")
      .then(() => res.json({ away: homeCam.isAway() }))
      .catch((err) => {
        console.error("[homecam] away failed:", err);
        res.status(500).json({ error: "처리하지 못했습니다" });
      });
  });
  app.post(
    "/voice/board/cam",
    requireTalkKey,
    express.raw({ type: () => true, limit: MAX_CAM_UPLOAD }),
    (req, res) => {
      const kind = CAM_EVENTS.find((event) => event === req.query.kind);
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!kind || body.length === 0) {
        res.status(400).json({ error: "잘못된 요청입니다" });
        return;
      }
      homeCam
        .receive(kind, body, req.header("content-type") ?? "")
        .then((accepted) => res.json({ ok: accepted, away: homeCam.isAway(), watched: homeCam.isWatched() }))
        .catch((err) => {
          console.error("[homecam] upload failed:", err);
          res.status(500).json({ error: "처리하지 못했습니다" });
        });
    },
  );

  const downloadKey = shortcutKey(token);
  app.get("/voice/shortcut/:file", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const file = String(req.params.file);
    const path = resolve(SHORTCUT_DIR, file);
    if (!isValidToken(String(req.query.k ?? ""), downloadKey)) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    if (!Object.hasOwn(SHORTCUTS, file) || !existsSync(path)) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(`${SHORTCUTS[file]}.shortcut`)}`);
    res.type("application/octet-stream").send(readFileSync(path));
  });

  // 집 카메라 보기. 껍데기에는 데이터가 없다
  const viewKey = camViewKey(token);
  const requireViewKey: express.RequestHandler = (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (!isPrivatePath(req.secure, req.socket.remoteAddress)) {
      res.status(403).json({ error: "https 주소나 Tailscale 로 열어 주세요" });
      return;
    }
    if (isValidToken(req.header("authorization"), viewKey)) return next();
    res.status(401).json({ error: "unauthorized" });
  };
  app.get("/voice/cam", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    // 화면부터 막아야 보기 열쇠가 암호화 안 된 길로 나가지 않는다
    if (!isPrivatePath(req.secure, req.socket.remoteAddress)) {
      res.status(403).type("text").send("https 주소나 Tailscale로 열어 주세요");
      return;
    }
    res.setHeader("Referrer-Policy", "no-referrer");
    res.type("html").send(HOME_CAM_HTML);
  });
  app.get("/voice/cam/state", requireViewKey, (_req, res) => {
    res.json({ ...homeCam.status(), now: Date.now(), clips: homeCam.clips() });
  });
  app.get("/voice/cam/live.jpg", requireViewKey, (_req, res) => {
    const frame = homeCam.view();
    if (!frame) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.type("image/jpeg").send(frame);
  });
  app.get("/voice/cam/file/:name", requireViewKey, (req, res) => {
    const path = homeCam.clipPath(String(req.params.name));
    if (!path) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.sendFile(path, { cacheControl: false });
  });

  const hearing = new Hearing(() => options.board?.() ?? {});
  let testSound: { id: number; parts: Buffer[]; volume: number; force: boolean; record?: boolean } | null = null;
  // 점검을 시켰을 때만 받는 소리. 디스크에 남기지 않는다
  let echoRecord: Buffer | null = null;
  let recordUntil = 0;
  const playableTest = () => (testSound && Date.now() - testSound.id < TEST_SOUND_MS && (testSound.force || !night.status().on) ? testSound : null);
  app.post(
    "/voice/board/hear",
    requireTalkKey,
    express.raw({ type: () => true, limit: MAX_HEAR_UPLOAD }),
    (req, res) => {
      const wav = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!isUsableWav(wav)) {
        res.status(400).json({ error: "말소리 조각이 아닙니다" });
        return;
      }
      hearing
        .hear(wav, req.query.follow === "1" ? "yes" : req.query.follow === "2" ? "joined" : req.query.follow === "3" ? "called" : "no")
        .then((heard) => {
          if (!heard) {
            res.status(429).json({ error: "받아 적기가 밀려 있습니다" });
            return;
          }
          if (heard.wake && !homeCam.isAway()) manager.warmUp();
          res.json({
            heard: heard.text,
            wake: heard.wake,
            command: heard.command,
            mine: heard.mine === true,
            quiet: parseNightCommand(heard.command) === true,
            // 이어 듣는 중의 「끝」 한 글자는 너무 짧아 명령으로 잡히지 않으므로 들은 말 전체로 본다
            end: isEndCommand(heard.command || (heard.follow ? heard.text : "")),
            view: parseViewCommand(heard.command),
            night: night.status(),
          });
        })
        .catch((err) => {
          console.error("[voice] hear failed:", err instanceof Error ? err.message : err);
          res.status(503).json({ error: "받아 적지 못했습니다" });
        });
    },
  );
  app.post("/voice/board/status", requireTalkKey, express.json({ limit: "5kb" }), (req, res) => {
    if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) hearing.report(req.body);
    const test = playableTest();
    const base = { build: BOARD_BUILD, night: night.status() };
    res.json(test ? { ...base, test: test.id, parts: test.parts.length, volume: test.volume, record: test.record === true } : { ...base, test: 0 });
  });
  app.post("/voice/board/echo-record", requireTalkKey, express.raw({ type: () => true, limit: MAX_ECHO_RECORD }), (req, res) => {
    if (Date.now() > recordUntil || !Buffer.isBuffer(req.body)) {
      res.status(409).json({ error: "점검 중이 아닙니다" });
      return;
    }
    recordUntil = 0;
    const got: Buffer = req.body;
    echoRecord = got;
    setTimeout(() => {
      if (echoRecord === got) echoRecord = null;
    }, RECORD_WINDOW_MS).unref();
    res.json({ ok: true });
  });
  app.get("/voice/board/test.mp3", requireTalkKey, (req, res) => {
    const part = playableTest()?.parts[Number(req.query.part) || 0];
    if (!part) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.type("audio/mpeg").send(part);
  });

  // 본문을 읽기 전에 토큰부터 본다
  app.use((req, res, next) => {
    if (isValidToken(req.header("authorization"), token)) return next();
    res.status(401).json({ error: "unauthorized" });
  });
  app.use(express.json({ limit: "20kb" }));

  // 점검 소리는 스피커로 크게 나가므로 야간 모드에서는 ?force=1 을 붙여야 튼다
  app.use(["/voice/hearing/test", "/voice/hearing/test-audio"], (req, res, next) => {
    if (!night.status().on || req.query.force === "1") return next();
    res.status(409).json({ error: "야간 모드라 점검 소리를 틀지 않습니다 (?force=1)" });
  });
  app.post("/voice/ask", answer);
  app.get("/voice/hearing", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ build: BOARD_BUILD, night: night.status(), ...hearing.snapshot() });
  });
  app.post("/voice/hearing/test", (req, res) => {
    // "클로드 | 지금 몇 시야" 처럼 | 로 나누면 토막 사이를 띄워 튼다
    const texts = (typeof req.body?.text === "string" ? req.body.text : "")
      .split("|")
      .map((part: string) => part.trim())
      .filter(Boolean);
    if (texts.length === 0 || texts.length > MAX_TEST_PARTS || texts.some((part: string) => part.length > MAX_TEST_CHARS)) {
      res.status(400).json({ error: "text 가 비었거나 너무 깁니다" });
      return;
    }
    // volume 을 낮추면 멀리서 부르는 것처럼 작게 튼다
    const volume = typeof req.body?.volume === "number" ? Math.min(Math.max(req.body.volume, 0.01), 2) : 1;
    Promise.all(texts.map((part: string) => generateAudio(part)))
      .then((parts) => {
        if (parts.some((part) => !part)) {
          res.status(503).json({ error: "소리를 만들지 못했습니다" });
          return;
        }
        testSound = { id: Date.now(), parts: parts as Buffer[], volume, force: req.query.force === "1" };
        res.json({ test: testSound.id });
      })
      .catch((err) => {
        console.error("[voice] test sound failed:", err instanceof Error ? err.message : err);
        res.status(500).json({ error: "처리하지 못했습니다" });
      });
  });

  // 잡음을 섞은 점검 소리처럼 미리 만든 소리 파일을 그대로 틀게 한다
  app.post("/voice/hearing/test-audio", express.raw({ type: "audio/*", limit: MAX_TEST_UPLOAD }), (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(400).json({ error: "소리 파일이 없습니다" });
      return;
    }
    const volume = Math.min(Math.max(Number(req.query.volume) || 1, 0.01), 2);
    const record = req.query.record === "1";
    recordUntil = record ? Date.now() + RECORD_WINDOW_MS : 0;
    echoRecord = null;
    testSound = { id: Date.now(), parts: [req.body], volume, force: req.query.force === "1", record };
    res.json({ test: testSound.id });
  });
  app.get("/voice/hearing/echo-record", (_req, res) => {
    if (!echoRecord) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.type("application/octet-stream").send(echoRecord);
    echoRecord = null;
  });
  app.post("/voice/away", (req, res) => {
    if (typeof req.body?.on !== "boolean") {
      res.status(400).json({ error: "on 은 true 나 false 여야 합니다" });
      return;
    }
    homeCam
      .setAway(req.body.on, "단축어")
      .then(() => res.json({ away: homeCam.isAway() }))
      .catch((err) => {
        console.error("[homecam] away failed:", err);
        res.status(500).json({ error: "처리하지 못했습니다" });
      });
  });

  // 잘못된 JSON 등 — 내부 경로가 담긴 기본 오류 화면 대신 짧게 답한다
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error("[voice] HTTP error:", err instanceof Error ? err.message : err);
    res.status(400).json({ error: "잘못된 요청입니다" });
  });

  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const server = app.listen(port, host, () => console.log(`[voice] HTTP listening on ${host}:${port}`));
  server.on("error", (err) => console.error("[voice] HTTP server error:", err));
  // 답을 기다리는 동안 연결이 끊기지 않게 (기본 응답 대기보다 길게)
  server.requestTimeout = 120_000;
  const secure = startHttps(app, host, options.httpsPort ?? DEFAULT_HTTPS_PORT);
  return secure ? [server, secure] : [server];
}

/** 카메라는 https 에서만 켜진다. 인증서(scripts/homecam-cert.sh 로 만든 것)가 있을 때만 연다 */
function startHttps(app: express.Express, host: string, port: number): Server | null {
  const keyPath = resolve(CERT_DIR, "server.key");
  const certPath = resolve(CERT_DIR, "server.crt");
  if (!existsSync(keyPath) || !existsSync(certPath)) return null;
  const server = createHttpsServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, app);
  server.listen(port, host, () => console.log(`[voice] HTTPS listening on ${host}:${port}`));
  server.on("error", (err) => console.error("[voice] HTTPS server error:", err));
  server.requestTimeout = 120_000;
  return server;
}
