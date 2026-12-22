/**
 * 음성 화면 점검용 서버. 봇을 다시 띄우지 않고 아이패드 듣기·받아 적기만 따로 확인할 때 쓴다.
 *   npx tsx scripts/voice-dev.ts   → http 3861, https 3862 (/voice/board)
 * 답은 실제 음성 비서가 아니라 들은 말을 되읽는 흉내다. 열쇠는 봇과 같은 VOICE_API_TOKEN 에서 나온다.
 */
import "../src/env.js";
import { startVoiceHttp } from "../src/voice/voiceHttp.js";

const manager = {
  ask: async (text: string) => ({ reply: `점검용 답이에요. ${text} 라고 들었어요.`, timedOut: false, elapsedMs: 0 }),
};
const homeCam = { isAway: () => false, receive: async () => false, setAway: async () => {} };
startVoiceHttp(manager, homeCam, { port: 3861, httpsPort: 3862 });
