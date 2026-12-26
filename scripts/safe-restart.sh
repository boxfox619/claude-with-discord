#!/bin/bash
# 봇(pm2 claude-discord) 재시작은 이 스크립트로만 한다. 돌던 세션을 끊지 않는다.
# (pm2 restart/reload claude-discord 를 직접 부르면 돌던 세션이 모두 끊긴다. ~/.claude 훅이 막는다)
#
#   scripts/safe-restart.sh                 진행 중인 턴이 모두 끝나면 재시작하도록 예약하고 바로 돌아온다
#   scripts/safe-restart.sh --wait          재시작이 끝날 때까지 기다린다 (봇 세션 안에서는 안 기다린다: 내 턴이 끝나야 재시작된다)
#   scripts/safe-restart.sh --hold-minutes N  예약 뒤 새 턴을 모아 두는 최대 시간 (기본 10분, 0 이면 모으지 않고 쉬는 순간만 기다린다)
#   scripts/safe-restart.sh --status        예약 상태와 진행 중인 세션
#   scripts/safe-restart.sh --cancel        예약 취소 (모아 둔 메시지는 바로 처리된다)
#   scripts/safe-restart.sh --now           돌던 세션을 끊고 바로 재시작 (봇이 멈춰 응답이 없을 때만. 끊긴 세션은 자동으로 이어진다)
#
# 봇은 예약을 받으면 새 턴을 모아 두고, 돌던 턴이 모두 끝나면 스스로 내려간다 → pm2 가 다시 띄운다 → 모아 둔 메시지를 이어서 처리한다.
# 빌드까지 하려면 scripts/deploy.sh (빌드 → 이 스크립트).

set -uo pipefail

APP_NAME="claude-discord"
ROOT="/Volumes/T7/projects/claude-with-discord"
ECOSYSTEM_FILE="$ROOT/ecosystem.config.cjs"
DATA="$ROOT/data"
STATUS="$DATA/restart-status.json"
REQUEST="$DATA/restart-request.json"
# pm2 만 찾는다. node 는 바꾸지 않는다 (봇과 다른 node 로 빌드·재시작하지 않게)
command -v pm2 >/dev/null 2>&1 || export PATH="$PATH:$HOME/.nvm/versions/node/v22.22.2/bin"

MODE="request"
HOLD=10
WAIT_TIMEOUT=$((6 * 3600))
while [ $# -gt 0 ]; do
  case "$1" in
    --wait) MODE="wait" ;;
    --status) MODE="status" ;;
    --cancel) MODE="cancel" ;;
    --now) MODE="now" ;;
    --hold-minutes) shift; HOLD="${1:-10}" ;;
    --timeout) shift; WAIT_TIMEOUT="${1:-21600}" ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "알 수 없는 옵션: $1" >&2; exit 2 ;;
  esac
  shift
done

# "<상태> <pid>" 를 낸다. 앱이 없으면 "missing 0", pm2 출력을 못 읽으면 "error 0"
pm2_state() {
  pm2 jlist 2>/dev/null | python3 -c '
import json, sys
import re
raw = sys.stdin.read()
m = re.search(r"^\[\s*(\{|\])", raw, re.M)  # pm2 가 JSON 앞에 [PM2] 경고 줄을 붙이는 때가 있다
try:
    apps = json.loads(raw[m.start():]) if m else None
except Exception:
    apps = None
if not isinstance(apps, list):
    print("error 0"); sys.exit(0)
for p in apps:
    if p.get("name") == sys.argv[1]:
        print(p.get("pm2_env", {}).get("status", "unknown").replace(" ", "-"), p.get("pid") or 0); break
else:
    print("missing 0")' "$APP_NAME" 2>/dev/null || echo "error 0"
}

# 떠 있는 봇의 pid. 다시 뜨는 중이면 최대 2분 기다린다. 꺼져 있으면 0, pm2 를 못 읽으면 실패로 끝낸다
pm2_pid() {
  local state pid
  for _ in $(seq 1 40); do
    read -r state pid <<<"$(pm2_state)"
    case "$state" in
      online) echo "$pid"; return 0 ;;
      stopped|errored|missing) echo 0; return 0 ;;
      error) echo "pm2 상태를 읽지 못했습니다. 재시작하지 않고 끝냅니다." >&2; return 1 ;;
      *) sleep 3 ;;  # launching, waiting-restart, stopping
    esac
  done
  echo "[$APP_NAME] 2분이 지나도 상태가 $state 입니다. 재시작하지 않고 끝냅니다." >&2
  return 1
}

status_field() {
  python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)
v = d.get(sys.argv[2])
print(" ".join(map(str, v)) if isinstance(v, list) else ("" if v is None else v))' "$STATUS" "$1" 2>/dev/null
}

show_status() {
  local pid; pid=$(pm2_pid) || return 1
  if [ "$pid" = "0" ]; then echo "[$APP_NAME] 꺼져 있음"; return; fi
  if [ "$(status_field pid)" != "$pid" ]; then echo "[$APP_NAME] pid $pid (안전 재시작을 모르는 옛 버전이거나 상태 파일 없음)"; return; fi
  echo "[$APP_NAME] pid $pid, 상태: $(status_field state)"
  local busy; busy=$(status_field busy)
  echo "  진행 중인 턴: $( [ -n "$busy" ] && echo "$busy" | wc -w | tr -d ' ' || echo 0)개 ${busy:+(스레드 $busy)}"
  echo "  모아 둔 메시지: $(status_field held)개"
  [ -n "$(status_field requestedAt)" ] && echo "  예약: $(status_field requestedAt) / 모아 두기 끝: $(status_field holdUntil) / 요청: $(status_field requestedBy)"
  return 0
}

if [ "$MODE" = "status" ]; then show_status; exit 0; fi

PID=$(pm2_pid) || exit 1

if [ "$MODE" = "now" ]; then
  echo "[$APP_NAME] 돌던 세션을 끊고 바로 재시작합니다 (끊긴 세션은 재시작 뒤 자동으로 이어집니다)."
  if pm2 describe "$APP_NAME" > /dev/null 2>&1; then pm2 restart "$APP_NAME" --update-env; else pm2 start "$ECOSYSTEM_FILE" --only "$APP_NAME"; fi
  exit $?
fi

if [ "$PID" = "0" ]; then
  if [ "$MODE" = "cancel" ]; then echo "[$APP_NAME] 꺼져 있어 취소할 예약이 없습니다."; exit 0; fi
  echo "[$APP_NAME] 꺼져 있어 바로 시작합니다."
  if pm2 describe "$APP_NAME" > /dev/null 2>&1; then pm2 restart "$APP_NAME" --update-env; else pm2 start "$ECOSYSTEM_FILE" --only "$APP_NAME"; fi
  exit $?
fi

if [ "$(status_field pid)" != "$PID" ] || [ "$(status_field drain)" != "1" ]; then
  echo "[$APP_NAME] 지금 도는 봇(pid $PID)은 안전 재시작을 모르는 버전입니다. 신호를 보내면 바로 죽으므로 보내지 않았습니다." >&2
  echo "  진행 중인 세션이 없는지 확인한 뒤 사용자 승인을 받아 ALLOW_BOT_RESTART=1 scripts/safe-restart.sh --now 로 한 번만 재시작하세요." >&2
  exit 3
fi

BY="${CLAUDE_DISCORD_THREAD_ID:+thread $CLAUDE_DISCORD_THREAD_ID}"
BY="${BY:-$(whoami)@$(hostname -s) pid $$}"
python3 - "$REQUEST" "$HOLD" "$BY" "$MODE" <<'PY'
import json, os, sys
path, hold, by, mode = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
try:
    hold = float(hold)
except ValueError:
    hold = 10.0
req = {"cancel": True, "by": by} if mode == "cancel" else {"holdMinutes": hold, "by": by}
tmp = path + ".tmp"
with open(tmp, "w") as f:
    json.dump(req, f)
os.replace(tmp, path)
PY
kill -USR2 "$PID" || { echo "신호를 보내지 못했습니다 (pid $PID)" >&2; exit 1; }
sleep 1.5

if [ "$MODE" = "cancel" ]; then echo "[$APP_NAME] 재시작 예약을 취소했습니다."; show_status; exit 0; fi

STATE=$(status_field state)
if [ "$STATE" = "restarting" ] || [ "$(pm2_pid 2>/dev/null || echo 0)" != "$PID" ]; then
  echo "[$APP_NAME] 진행 중인 턴이 없어 바로 재시작합니다."
else
  echo "[$APP_NAME] 재시작을 예약했습니다. 진행 중인 턴이 모두 끝나면 재시작합니다."
  echo "  이 사이 새로 온 메시지는 최대 ${HOLD}분 모아 두었다가 재시작 직후 처리합니다."
  show_status
fi

if [ "$MODE" != "wait" ]; then exit 0; fi
if [ -n "${CLAUDE_DISCORD_THREAD_ID:-}" ]; then
  echo "  봇 세션 안이라 기다리지 않습니다. 이 턴이 끝나야 재시작되므로, 결과는 다음 턴에 scripts/safe-restart.sh --status 로 확인하세요."
  exit 0
fi

START=$(date +%s)
while :; do
  NEW=$(pm2_pid 2>/dev/null || echo 0)
  if [ "$NEW" != "0" ] && [ "$NEW" != "$PID" ] && [ "$(status_field pid)" = "$NEW" ]; then
    echo "[$APP_NAME] 재시작 완료 (pid $PID → $NEW)"
    exit 0
  fi
  if [ $(( $(date +%s) - START )) -ge "$WAIT_TIMEOUT" ]; then
    echo "[$APP_NAME] ${WAIT_TIMEOUT}초 안에 재시작되지 않았습니다. 예약은 그대로 남아 있습니다." >&2
    show_status
    exit 4
  fi
  sleep 3
done
