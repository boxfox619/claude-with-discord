import "./env.js";
import { loadConfig, getConfig, destroyConfigManager } from "./config.js";
import { createDiscordClient } from "./discord/client.js";
import {
  setupGlobalErrorHandlers,
  setupDiscordErrorHandlers,
  setErrorNotifierClient,
} from "./errorNotifier.js";
import { VisualizationServer } from "./web/server.js";
import { startGithubAutofix, stopGithubAutofix } from "./services/githubAutofix.js";
import { closeMessageStore } from "./db/messageStore.js";
import { VoiceManager } from "./voice/voiceManager.js";
import { startVoiceHttp } from "./voice/voiceHttp.js";
import { HomeCam } from "./voice/homeCam.js";
import { NightMode } from "./voice/nightMode.js";
import { BoardSound } from "./voice/boardSound.js";
import { ShortTitles } from "./voice/shortTitles.js";
import type { Server } from "http";
import { join } from "node:path";
import { takeRestartRequest } from "./claude/restartDrain.js";
import { loadApiKeys, startTokenAutoRefresh, stopTokenAutoRefresh, startBotTokenManager, stopBotTokenManager, startApiKeyMonitor, stopApiKeyMonitor } from "./services/claudeAuth.js";

// Setup global error handlers early (before Discord client is ready)
setupGlobalErrorHandlers();

// Load initial config (also starts file watcher)
loadConfig();

const token = process.env.DISCORD_TOKEN;
if (!token) {
  console.error("DISCORD_TOKEN is not set in .env");
  process.exit(1);
}

const { client, sessionManager } = createDiscordClient();

// Setup Discord-specific error handlers and notifier
setErrorNotifierClient(client);
setupDiscordErrorHandlers(client);

// Initialize visualization server if enabled
let visualizationServer: VisualizationServer | null = null;

// 인증 전략:
// (A) CLAUDE_CODE_OAUTH_TOKEN 이 설정된 경우 — 권장/안정 경로.
//     SDK가 띄우는 cli.js가 이 환경변수의 장수명 토큰을 직접 사용하고,
//     공유 파일 ~/.claude/.credentials.json 을 읽지도 쓰지도 갱신하지도 않는다.
//     → 인터랙티브 Claude Code 세션 등 다른 소비자와의 토큰 회전 충돌이 원천 차단됨.
//     이 경우 봇이 공유 파일을 회전시키면 오히려 다른 세션을 깨뜨리므로 자동갱신을 끈다.
// (B) 토큰이 없는 경우 — 폴백. 봇을 "유일한 갱신자"로 만들어 공유 파일을 만료
//     2시간 전(>> cli.js의 5분 임계값)에 미리 갱신, on-disk 토큰을 항상 신선하게
//     유지해 cli.js들끼리의 회전 경쟁을 줄인다. (단, 인터랙티브 세션과는 여전히
//     같은 파일을 공유하므로 (A) 만큼 완전하지는 않다.)
// 봇 전용 격리 토큰 매니저를 우선 사용한다.
// 봇은 자신만의 ~/.claude-discord/oauth.json 을 갱신하고, 그 access token 을
// CLAUDE_CODE_OAUTH_TOKEN 으로 cli.js 에 주입한다. → cli.js 는 공유 파일
// ~/.claude/.credentials.json 을 건드리지 않으므로 인터랙티브 세션과의 회전 충돌 0.
// 시드(공유 파일 복사)에 실패한 경우에만 기존 공유 파일 선제 갱신으로 폴백한다.
// (0) ANTHROPIC_API_KEY 가 설정된 경우 — API 키 과금 모드.
//     OAuth 토큰 관리를 전부 끄고, cli.js 가 API 키만 쓰도록 OAuth env 를 제거한다.
const apiKeys = loadApiKeys();
if (apiKeys.length > 0) {
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  console.log(`[auth] ANTHROPIC_API_KEY mode (${apiKeys.length} key(s), falls back in order, then this machine's Claude Code subscription login) — OAuth token management disabled.`);
  startApiKeyMonitor().catch((err) => console.error("[auth] Key monitor failed to start:", err));
} else if (startBotTokenManager()) {
  console.log("[auth] Bot-isolated token auth active (shared credential file untouched).");
} else {
  console.warn("[auth] Bot token seed failed — falling back to shared-file proactive refresh.");
  startTokenAutoRefresh();
}

client.once("ready", () => {
  const config = getConfig();
  startGithubAutofix(client, sessionManager);
  if (config.visualization_enabled && config.visualization_password) {
    visualizationServer = new VisualizationServer(sessionManager, client);

    // Connect message events to visualization
    sessionManager.onMessage((threadId, role, content, cost) => {
      visualizationServer?.getWsHandler().addToConversation(threadId, {
        id: Date.now().toString(),
        timestamp: Date.now(),
        role,
        content,
        cost,
      });
    });

    visualizationServer.start();
  } else if (config.visualization_enabled && !config.visualization_password) {
    console.warn("Visualization is enabled but no password is set. Skipping visualization server.");
  }
});

// 음성 비서 (아이패드 시리 단축어 → HTTP)
let voiceServers: Server[] = [];
client.once("ready", () => {
  const voice = getConfig().voice;
  if (!voice?.enabled) return;
  const nightMode = new NightMode(() => getConfig().voice ?? {});
  const sound = new BoardSound(nightMode);
  const homeCam = new HomeCam(client, voice.dispatch_channel_id);
  const manager = new VoiceManager(client, sessionManager, nightMode, homeCam, sound);
  manager
    .start()
    .then(() => {
      const dispatch = client.channels.cache.get(voice.dispatch_channel_id);
      const guildId = dispatch && "guildId" in dispatch ? dispatch.guildId : undefined;
      homeCam.listen();
      voiceServers = startVoiceHttp(manager, homeCam, nightMode, {
        host: voice.http_host,
        port: voice.http_port,
        httpsPort: voice.https_port,
        guildId,
        board: () => getConfig().voice ?? {},
        titles: new ShortTitles(),
        sound,
      });
    })
    .catch((err) => console.error("[voice] Failed to start:", err));
});

// Graceful shutdown
let isShuttingDown = false;

async function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log("\nShutting down gracefully...");

  // Shutdown visualization server
  if (visualizationServer) {
    visualizationServer.destroy();
  }

  try {
    await sessionManager.gracefulShutdown();
  } catch (err) {
    console.error("Error during graceful shutdown:", err);
  }

  for (const server of voiceServers) server.close();
  stopGithubAutofix();
  stopTokenAutoRefresh();
  stopBotTokenManager();
  stopApiKeyMonitor();
  destroyConfigManager();
  closeMessageStore();
  client.destroy();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// 안전 재시작 (scripts/safe-restart.sh): 돌던 턴이 모두 끝나면 스스로 내려가고 pm2 가 다시 띄운다
sessionManager.setupSafeRestart(() => void shutdown());
process.on("SIGUSR2", () => {
  if (isShuttingDown) return;
  const req = takeRestartRequest(join(process.cwd(), "data"));
  if (req.cancel) sessionManager.cancelSafeRestart();
  else sessionManager.requestSafeRestart(req);
});

client.login(token);
