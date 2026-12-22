/**
 * 현황판 화면의 「말이 끝났는지」 판단을 아이패드 없이 확인한다. 화면 코드를 그대로 돌리고 소리 파일을 마이크 대신 넣는다.
 *   npx tsx scripts/voice-endpoint-sim.ts <16kHz 모노 WAV>...
 * 파일마다 보낸 명령과, 마지막 말소리(끝 무음 TAIL 초 앞)부터 보내기까지 걸린 시간을 JSON 한 줄로 찍는다.
 */
import { readFileSync } from "fs";
import { basename } from "path";
import { RATE, runBoard } from "./lib/board-sim.js";

const TAIL_MS = (Number(process.env.TAIL) || 6) * 1000;
const SCALE = Number(process.env.SCALE) || 0.03; // 아이패드 마이크는 소리가 아주 작게 들어온다

for (const file of process.argv.slice(2)) {
  const raw = readFileSync(file);
  const mic = Float32Array.from({ length: (raw.length - 44) >> 1 }, (_, i) => (raw.readInt16LE(44 + i * 2) / 32768) * SCALE);
  const { events, heard } = await runBoard({ mic });
  const asks = events.filter((e) => e.type.startsWith("ask"));
  const last = asks[asks.length - 1];
  console.log(JSON.stringify({
    file: basename(file), asks: asks.map((a) => a.text),
    delay: last ? Math.round(last.at - ((mic.length / RATE) * 1000 - TAIL_MS)) : null, heard: process.env.HEARD ? heard : undefined,
  }));
}
process.exit(0);
