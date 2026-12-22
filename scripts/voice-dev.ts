/**
 * 음성 화면 점검용 서버. 봇을 다시 띄우지 않고 아이패드 듣기·받아 적기만 따로 확인할 때 쓴다.
 *   npx tsx scripts/voice-dev.ts   → http 3861, https 3862 (/voice/board), 이 Mac 안에서만 열린다
 *   VOICE_DEV_HOST=0.0.0.0 npx tsx scripts/voice-dev.ts   → 아이패드에서 열어 볼 때 (끝나면 꼭 끈다)
 * 답은 실제 음성 비서가 아니라 들은 말을 되읽는 흉내다. 열쇠는 봇과 같은 VOICE_API_TOKEN 에서 나온다.
 */
import "../src/env.js";
import { startVoiceHttp } from "../src/voice/voiceHttp.js";
import { NightMode } from "../src/voice/nightMode.js";

const manager = {
  ask: async (text: string) => ({
    reply: `점검용 답이에요. ${text} 라고 들었어요. 긴 답을 토막으로 나눠 읽는지 보려고 문장을 더 붙였어요. 이 문장이 끊기지 않고 이어서 들리면 정상이에요.`,
    timedOut: false,
    elapsedMs: 0,
  }),
};
const homeCam = { isAway: () => false, receive: async () => false, setAway: async () => {} };
// NIGHT_START=22:40 NIGHT_END=22:45 처럼 주면 저절로 켜지고 꺼지는 것을 바로 볼 수 있다
const nightMode = new NightMode(() => ({ night_start: process.env.NIGHT_START, night_end: process.env.NIGHT_END }));
startVoiceHttp(manager, homeCam, nightMode, { host: process.env.VOICE_DEV_HOST ?? "127.0.0.1", port: 3861, httpsPort: 3862 });
