module.exports = {
  apps: [
    {
      name: "claude-discord",
      script: "dist/index.js",
      cwd: "/Volumes/T7/projects/claude-with-discord",
      instances: 1,
      // fork 모드: cluster 모드는 T7 이 순간 분리됐다 붙으면 워커가 수십 분~몇 시간
      // "disconnected → SIGINT" 재시작 루프에 빠졌다 (2026-12-14 확인). 인스턴스 1개라 cluster 이점도 없다.
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "500M",
      // wait_ready 제거: 앱이 ready 신호를 보내지 않아 매 기동마다 10초씩 기다리기만 했다
      // 재시작 관련 설정 - 무한 자동 재시작
      min_uptime: "5s",            // 5초 이상 실행되어야 정상 시작으로 간주
      max_restarts: 999999,        // 사실상 무한 자동 재시작
      restart_delay: 5000,         // 재시작 사이 5초 대기
      exp_backoff_restart_delay: 100, // 연속 실패 시 지수적으로 대기 시간 증가 (100ms -> 200ms -> 400ms ...)
      kill_timeout: 10000,         // 종료 시 10초 대기 후 강제 종료
      // 크래시 후에도 계속 재시작
      autorestart: true,           // 프로세스 종료 시 자동 재시작
      stop_exit_codes: [],         // 모든 exit code에서 재시작 (빈 배열 = 항상 재시작)
      env: {
        NODE_ENV: "production",
        PATH: "/Users/boxfox/.local/bin:/Users/boxfox/.nvm/versions/node/v20.10.0/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      },
    },
    {
      // 아이패드 음성 비서가 보낸 말소리를 받아 적는 위스퍼 서버 (src/voice/hear.ts 가 부른다). 이 Mac 안에서만 연다
      // --vad: 말소리가 없는 조각은 받아 적지 않는다 (잡음에서 「클로드」를 지어내는 것을 막는다).
      // 문턱 0.25·앞뒤 여유 600ms 는 소음 속 문장 첫머리 「클로드」가 잘리지 않는 값이다 (기본값은 16개 중 7개가 잘렸다)
      name: "whisper-stt",
      script: "/opt/homebrew/bin/whisper-server",
      interpreter: "none",
      args: "-m /Users/boxfox/models/whisper/ggml-large-v3-turbo-q5_0.bin -l ko --host 127.0.0.1 --port 3860 -t 6 --vad -vm /Users/boxfox/models/whisper/ggml-silero-v5.1.2.bin --vad-threshold 0.25 --vad-speech-pad-ms 600 --vad-min-silence-duration-ms 500",
      cwd: "/Users/boxfox/models/whisper",
      autorestart: true,
      watch: false,
      min_uptime: "5s",
      restart_delay: 5000,
    },
    {
      // 받아 적은 말이 사용자 목소리인지 보려고 목소리 특징을 뽑는 서버 (src/voice/voicePrint.ts 가 부른다). 이 Mac 안에서만 연다
      // 목소리 등록은 scripts/voice-enroll.ts. 이 서버가 꺼져 있거나 등록이 없으면 목소리를 보지 않고 받는다
      name: "voice-print",
      script: "dist/voice/voicePrintServer.js",
      cwd: "/Volumes/T7/projects/claude-with-discord",
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "800M",
      min_uptime: "5s",
      restart_delay: 5000,
    },
  ],
  deploy: {
    production: {
      "pre-deploy-local": "npm run build || exit 1",
    },
  },
};
