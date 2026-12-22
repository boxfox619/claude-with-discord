/**
 * 음성 화면 점검용 서버. 봇을 다시 띄우지 않고 아이패드 듣기·받아 적기만 따로 확인할 때 쓴다.
 *   npx tsx scripts/voice-dev.ts   → http 3861, https 3862 (/voice/board), 이 Mac 안에서만 열린다
 *   VOICE_DEV_HOST=0.0.0.0 npx tsx scripts/voice-dev.ts   → 아이패드에서 열어 볼 때 (끝나면 꼭 끈다)
 * 답은 실제 음성 비서가 아니라 들은 말을 되읽는 흉내다. 열쇠는 봇과 같은 VOICE_API_TOKEN 에서 나온다.
 */
import "../src/env.js";
import { startVoiceHttp } from "../src/voice/voiceHttp.js";
import { HomeCam } from "../src/voice/homeCam.js";
import { NightMode } from "../src/voice/nightMode.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const REPLY_DELAY_MS = Number(process.env.REPLY_DELAY_MS) || 0; // 생각하는 동안의 화면과 끼어들기를 볼 때 늘린다
let turn = 0;
let cut: string[] = [];
let current: string | null = null;
const manager = {
  ask: async (text: string, options: { cutOff?: boolean } = {}) => {
    const id = ++turn;
    const said = [...cut, text].join(" / ");
    cut = [];
    current = said;
    console.log("[dev] ask", said, options);
    await sleep(REPLY_DELAY_MS);
    if (id !== turn) return { reply: "", timedOut: false, cancelled: true, elapsedMs: 0 };
    current = null;
    return {
      reply: `점검용 답이에요. ${said} 라고 들었어요. 긴 답을 토막으로 나눠 읽는지 보려고 문장을 더 붙였어요. 이 문장이 끊기지 않고 이어서 들리면 정상이에요.`,
      timedOut: false,
      elapsedMs: REPLY_DELAY_MS,
    };
  },
  cancel: (keep: boolean) => {
    console.log("[dev] cancel", keep);
    cut = keep && current ? [current] : [];
    current = null;
    turn++;
  },
  warmUp: () => console.log("[dev] warm-up"),
  markDelivered: () => {},
};
// 디스코드 없이 돈다. 외출 상태와 움직임 영상은 이 폴더의 data/ 에 따로 남는다
const homeCam = new HomeCam({ channels: { fetch: async () => null } } as never, "0");
// NIGHT_START=22:40 NIGHT_END=22:45 처럼 주면 저절로 켜지고 꺼지는 것을 바로 볼 수 있다
const nightMode = new NightMode(() => ({ night_start: process.env.NIGHT_START, night_end: process.env.NIGHT_END }));
const port = Number(process.env.VOICE_DEV_PORT) || 3861; // 다른 작업과 동시에 점검할 때 바꾼다
startVoiceHttp(manager, homeCam, nightMode, { host: process.env.VOICE_DEV_HOST ?? "127.0.0.1", port, httpsPort: port + 1 });
