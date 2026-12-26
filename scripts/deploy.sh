#!/bin/bash
# 빌드한 뒤 안전 재시작을 예약한다. 돌던 세션은 끊지 않는다 (재시작 규칙은 scripts/safe-restart.sh).
#   scripts/deploy.sh [safe-restart.sh 옵션...]   예: scripts/deploy.sh --wait
set -e

cd /Volumes/T7/projects/claude-with-discord

# 여러 세션이 같은 폴더를 동시에 빌드하지 않게 잠근다
LOCK=/tmp/claude-discord-restart.lock
GOT=""
for _ in $(seq 1 120); do
  if mkdir "$LOCK" 2>/dev/null; then echo $$ > "$LOCK/pid"; GOT=1; break; fi
  # 잠근 프로세스가 죽었으면(강제 종료 등) 잠금을 가져온다
  owner=$(cat "$LOCK/pid" 2>/dev/null || true)
  # mv 는 한 프로세스만 성공하므로 둘이 동시에 가져가지 않는다
  if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null && mv "$LOCK" "$LOCK.stale.$$" 2>/dev/null; then rm -rf "$LOCK.stale.$$"; continue; fi
  sleep 5
done
[ -n "$GOT" ] || { echo "다른 빌드가 10분 넘게 잠금을 쥐고 있습니다 ($LOCK)." >&2; exit 1; }
trap 'rm -rf "$LOCK"' EXIT

echo "Installing dependencies..."
npm install

echo "Building..."
if npm run build; then
  echo "Build successful, requesting safe restart..."
  rm -rf "$LOCK"; trap - EXIT
  exec scripts/safe-restart.sh "$@"
else
  echo "Build failed, keeping existing process running."
  exit 1
fi
