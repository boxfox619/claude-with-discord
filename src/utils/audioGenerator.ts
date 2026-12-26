import { getConfig } from "../config.js";
import { execFile } from "child_process";
import { existsSync } from "fs";
import { readFile, rm } from "fs/promises";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { promisify } from "util";
import { randomUUID } from "crypto";
import { ttsViaWorker, warmTtsWorker } from "./ttsWorker.js";

const execFileAsync = promisify(execFile);
const CLI_TIMEOUT_MS = 30_000;

// npm edge-tts 는 마이크로소프트 인증 방식이 바뀐 뒤 403 으로 막혔다(2026-12).
// 갱신이 잘 되는 파이썬 edge-tts CLI(`uv tool install edge-tts`)가 있으면 그것을 먼저 쓴다.
function edgeTtsCliPath(): string | null {
  const candidates = [process.env.EDGE_TTS_PATH, join(homedir(), ".local", "bin", "edge-tts")];
  return candidates.find((p): p is string => Boolean(p && existsSync(p))) ?? null;
}

async function ttsViaCli(cli: string, text: string, voice: string): Promise<Buffer> {
  const out = join(tmpdir(), `tts-${randomUUID()}.mp3`);
  try {
    await execFileAsync(cli, ["--voice", voice, `--text=${text}`, "--write-media", out], { timeout: CLI_TIMEOUT_MS });
    return await readFile(out);
  } finally {
    await rm(out, { force: true });
  }
}

/** 첫 답도 기다리지 않게 합성기를 미리 띄운다 */
export function warmUpTTS(): void {
  const cli = edgeTtsCliPath();
  if (!cli) return;
  try {
    warmTtsWorker(cli);
  } catch (error) {
    console.error("TTS warm-up failed:", error instanceof Error ? error.message : error);
  }
}

// edge-tts ships uncompiled .ts as main entry, so we lazy-import the compiled output
let _tts: ((text: string, options: { voice: string }) => Promise<Buffer>) | null = null;
async function getTTS() {
  if (!_tts) {
    try {
      const mod = await import("edge-tts/out/index.js");
      _tts = mod.tts ?? (mod as Record<string, unknown>).default as typeof _tts;
    } catch {
      console.warn("edge-tts not available, TTS disabled");
      _tts = null;
    }
  }
  return _tts;
}

export interface TTSConfig {
  tts_enabled?: boolean;
  tts_voice?: string;  // Korean voices: ko-KR-SunHiNeural (female), ko-KR-InJoonNeural (male)
}

// Korean voice options
export const KOREAN_VOICES = {
  "ko-KR-SunHiNeural": "Korean Female (SunHi)",
  "ko-KR-InJoonNeural": "Korean Male (InJoon)",
};

// English voice options (for reference)
export const ENGLISH_VOICES = {
  "en-US-JennyNeural": "English Female (Jenny)",
  "en-US-GuyNeural": "English Male (Guy)",
};

/**
 * Generate audio from text using Microsoft Edge TTS (free).
 * Returns a Buffer containing the MP3 audio data.
 */
export async function generateAudio(
  text: string,
  voice?: string
): Promise<Buffer | null> {
  const config = getConfig() as TTSConfig;

  // Use configured voice or default to Korean female
  const selectedVoice = voice ?? config.tts_voice ?? "ko-KR-SunHiNeural";

  // Skip if text is too short or empty
  const cleanText = text.trim();
  if (!cleanText || cleanText.length < 2) {
    return null;
  }

  // Limit text length to avoid very long audio files
  const maxLength = 4000;
  const truncatedText = cleanText.length > maxLength
    ? cleanText.slice(0, maxLength) + "... (truncated)"
    : cleanText;

  const cli = edgeTtsCliPath();
  if (cli) {
    try {
      return await ttsViaWorker(cli, truncatedText, selectedVoice);
    } catch (error) {
      console.error("TTS (worker) error:", error instanceof Error ? error.message : error);
    }
    try {
      return await ttsViaCli(cli, truncatedText, selectedVoice);
    } catch (error) {
      console.error("TTS (edge-tts CLI) error:", error instanceof Error ? error.message : error);
    }
  }

  try {
    const ttsFn = await getTTS();
    if (!ttsFn) return null;

    const audioBuffer = await ttsFn(truncatedText, { voice: selectedVoice });
    return audioBuffer;
  } catch (error) {
    console.error("TTS generation error:", error);
    return null;
  }
}

/**
 * Extract plain text from markdown for TTS.
 * Removes code blocks, URLs, and other markdown syntax.
 */
export function extractTextForTTS(markdown: string): string {
  let text = markdown;

  // Remove code blocks (```...```)
  text = text.replace(/```[\s\S]*?```/g, " (code block omitted) ");

  // Remove inline code (`...`)
  text = text.replace(/`[^`]+`/g, "");

  // Remove URLs
  text = text.replace(/https?:\/\/[^\s]+/g, "");

  // Remove markdown links but keep text [text](url)
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");

  // Remove markdown emphasis but keep text
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");  // bold
  text = text.replace(/\*([^*]+)\*/g, "$1");      // italic
  text = text.replace(/__([^_]+)__/g, "$1");      // bold
  text = text.replace(/_([^_]+)_/g, "$1");        // italic

  // Remove headers
  text = text.replace(/^#{1,6}\s+/gm, "");

  // Remove list markers
  text = text.replace(/^[\s]*[-*+]\s+/gm, "");
  text = text.replace(/^[\s]*\d+\.\s+/gm, "");

  // Remove blockquotes
  text = text.replace(/^>\s+/gm, "");

  // Remove horizontal rules
  text = text.replace(/^[-*_]{3,}$/gm, "");

  // Clean up whitespace
  text = text.replace(/\n{3,}/g, "\n\n");
  text = text.replace(/\s{2,}/g, " ");

  return text.trim();
}
