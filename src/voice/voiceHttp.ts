/**
 * 아이패드 시리 단축어가 부르는 HTTP 입구.
 * POST /voice/ask {"text": "..."}  (Authorization: Bearer <VOICE_API_TOKEN>)
 *   ?format=mp3 (기본) → audio/mpeg, 답 글자는 X-Reply-Text 헤더(URL 인코딩)
 *   ?format=json       → {"reply", "timedOut", "elapsedMs", "contextTokens"}
 */
import express from "express";
import type { Server } from "http";
import { timingSafeEqual } from "crypto";
import { generateAudio, extractTextForTTS } from "../utils/audioGenerator.js";
import type { VoiceManager } from "./voiceManager.js";

const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 3858;
const MAX_TEXT_CHARS = 2000;
const MIN_TOKEN_LENGTH = 24;

function isValidToken(header: string | undefined, expected: string): boolean {
  const given = Buffer.from((header ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

export function startVoiceHttp(manager: VoiceManager, options: { host?: string; port?: number }): Server | null {
  const token = process.env.VOICE_API_TOKEN?.trim();
  if (!token || token.length < MIN_TOKEN_LENGTH) {
    console.warn("[voice] VOICE_API_TOKEN 이 없거나 너무 짧아 음성 HTTP 를 켜지 않습니다.");
    return null;
  }

  const app = express();
  app.use(express.json({ limit: "20kb" }));

  app.get("/voice/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.post("/voice/ask", async (req, res) => {
    if (!isValidToken(req.header("authorization"), token)) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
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
      res.setHeader("X-Reply-Text", encodeURIComponent(result.reply));
      res.send(audio);
    } catch (err) {
      console.error("[voice] ask failed:", err);
      res.status(500).json({ error: "처리하지 못했습니다" });
    }
  });

  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const server = app.listen(port, host, () => console.log(`[voice] HTTP listening on ${host}:${port}`));
  server.on("error", (err) => console.error("[voice] HTTP server error:", err));
  // 답을 기다리는 동안 연결이 끊기지 않게 (기본 응답 대기보다 길게)
  server.requestTimeout = 120_000;
  return server;
}
