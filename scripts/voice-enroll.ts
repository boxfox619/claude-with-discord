/**
 * 사용자 목소리를 등록한다. 아이패드 마이크로 들은 2초 이상 말 조각(16kHz 모노 WAV)을 5개 이상 준다. 다시 하면 덮어쓴다.
 *   npx tsx scripts/voice-enroll.ts data/voice-heard/04.wav data/voice-heard/09.wav …
 * 봇 폴더에서 돌린다. 조각마다 나머지와 얼마나 닮았는지 보여 주니, 혼자 낮은 것은 다른 사람 말이 섞인 것이라 빼고 다시 한다.
 */
import { chmodSync, readFileSync, writeFileSync } from "fs";
import { embedVoice, normalize, PRINT_PATH, similarity } from "../src/voice/voicePrint.js";

const MIN_CLIPS = 5;
const MIN_LIKENESS = 0.5;
const files = process.argv.slice(2);
if (files.length < MIN_CLIPS) {
  console.error(`말 조각을 ${MIN_CLIPS}개 이상 주세요`);
  process.exit(1);
}

const prints: number[][] = [];
for (const file of files) {
  const wav = readFileSync(file);
  prints.push((await embedVoice(wav, [[0, (wav.length - 44) / 32_000]]))[0]);
}
const mean = (all: number[][]) => normalize(all[0].map((_, i) => all.reduce((sum, v) => sum + v[i], 0)));
const likeness = prints.map((v, i) => similarity(v, mean(prints.filter((_, k) => k !== i))));
files.forEach((file, i) => console.log(likeness[i].toFixed(2), file));
if (likeness.some((v) => v < MIN_LIKENESS)) {
  console.error(`${MIN_LIKENESS} 보다 낮은 조각이 있어 등록하지 않았습니다. 빼고 다시 해 주세요`);
  process.exit(1);
}
writeFileSync(PRINT_PATH, JSON.stringify({ at: new Date().toISOString(), clips: files.length, print: mean(prints) }), { mode: 0o600 });
chmodSync(PRINT_PATH, 0o600);
console.log(`등록했습니다: ${PRINT_PATH}`);
