/**
 * 아이패드 시리 단축어가 부르는 HTTP 입구.
 * POST /voice/ask {"text": "..."}  (Authorization: Bearer <VOICE_API_TOKEN>)
 *   ?format=mp3 (기본) → audio/mpeg, 답 글자는 X-Reply-Text 헤더(URL 인코딩)
 *   ?format=json       → {"reply", "timedOut", "elapsedMs", "contextTokens"}
 * GET /voice/board       아이패드 작업 현황판 화면(빈 껍데기, 열쇠는 ?k= 로 한 번 받아 기기에 저장)
 * GET /voice/board.json  작업 보드 상태 (Bearer <현황판 열쇠>. boardKey() 참고)
 * POST /voice/board/ask  현황판 화면이 「클로드」 뒤 말을 보내는 곳 (Bearer <명령 열쇠>, 형식은 /voice/ask 와 같다)
 */
import express from "express";
import type { Server } from "http";
import { timingSafeEqual } from "crypto";
import { generateAudio, extractTextForTTS } from "../utils/audioGenerator.js";
import type { VoiceManager } from "./voiceManager.js";
import { boardKey, boardTalkKey, readWorkBoard } from "./workBoard.js";
import { WORK_BOARD_HTML } from "./workBoardPage.js";

const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 3858;
const MAX_TEXT_CHARS = 2000;
const MIN_TOKEN_LENGTH = 24;
const MAX_HEADER_CHARS = 800; // 한글은 URL 인코딩하면 9배로 커진다

function isValidToken(header: string | undefined, expected: string): boolean {
  const given = Buffer.from((header ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

export function startVoiceHttp(manager: VoiceManager, options: { host?: string; port?: number; guildId?: string }): Server | null {
  const token = process.env.VOICE_API_TOKEN?.trim();
  if (!token || token.length < MIN_TOKEN_LENGTH) {
    console.warn("[voice] VOICE_API_TOKEN 이 없거나 너무 짧아 음성 HTTP 를 켜지 않습니다.");
    return null;
  }

  const app = express();
  app.get("/voice/health", (_req, res) => {
    res.json({ ok: true });
  });
  // 화면 껍데기에는 데이터가 없다. 데이터는 아래 토큰 검사를 거친 board.json 으로만 나간다
  app.get("/voice/board", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.type("html").send(WORK_BOARD_HTML);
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
    res.json(board);
  });

  async function answer(req: express.Request, res: express.Response): Promise<void> {
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!text || text.length > MAX_TEXT_CHARS) {
      res.status(400).json({ error: "text 가 비었거나 너무 깁니다" });
      return;
    }
    try {
      const result = await manager.ask(text);
      if (req.query.format === "json") {
        res.json(result);
        return;
      }
      const audio = await generateAudio(extractTextForTTS(result.reply));
      if (!audio) {
        res.json(result);
        return;
      }
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("X-Reply-Text", encodeURIComponent(result.reply.slice(0, MAX_HEADER_CHARS)));
      res.send(audio);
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

  // 본문을 읽기 전에 토큰부터 본다
  app.use((req, res, next) => {
    if (isValidToken(req.header("authorization"), token)) return next();
    res.status(401).json({ error: "unauthorized" });
  });
  app.use(express.json({ limit: "20kb" }));

  app.post("/voice/ask", answer);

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
  return server;
}
