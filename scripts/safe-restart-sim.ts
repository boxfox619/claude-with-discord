/**
 * 안전 재시작(RestartDrain)이 돌던 턴을 기다리는지 라이브 봇 없이 확인한다.
 *   npx tsx scripts/safe-restart-sim.ts
 * 임시 폴더에 상태 파일을 쓰고 지운다. 봇·디스코드는 건드리지 않는다.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RestartDrain, takeRestartRequest, saveHeldRoutes, takeHeldRoutes } from "../src/claude/restartDrain.js";

const dir = mkdtempSync(join(tmpdir(), "safe-restart-sim-"));
let failed = 0;
const expect = (name: string, ok: boolean) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) failed++;
};

function scenario() {
  let now = 0;
  const busy = new Set<string>();
  const events: string[] = [];
  const drain = new RestartDrain({
    busyThreads: () => [...busy],
    heldCount: () => 0,
    onReady: () => events.push("ready"),
    onHoldEnded: () => events.push("released"),
    now: () => now,
  }, dir);
  return { drain, busy, events, tick: (ms: number) => { now += ms; drain.check(); } };
}

// 1. 한가할 때는 바로 내린다
{
  const s = scenario();
  s.drain.request({ holdMs: 600_000, by: "test" });
  expect("idle: restarts immediately", s.events.join() === "ready");
  expect("idle: status says restarting", JSON.parse(readFileSync(join(dir, "restart-status.json"), "utf8")).state === "restarting");
}

// 2. 돌던 턴이 끝날 때까지 기다리고, 그 사이에는 모아 둔다
{
  const s = scenario();
  s.busy.add("thread-a");
  s.drain.request({ holdMs: 600_000, by: "test" });
  expect("busy: does not restart while a turn runs", s.events.length === 0);
  expect("busy: holds new turns", s.drain.isHolding);
  s.tick(60_000);
  expect("busy: still waiting after 1 min", s.events.length === 0);
  s.busy.delete("thread-a");
  s.tick(1_000);
  expect("busy: restarts right after the turn ends", s.events.join() === "ready");
  s.drain.request({ holdMs: 1, by: "again" });
  expect("fired: later requests are ignored", s.events.join() === "ready");
}

// 3. 모아 두기 시간이 지나면 모은 것을 풀고, 쉬는 순간 내린다
{
  const s = scenario();
  s.busy.add("thread-a");
  s.drain.request({ holdMs: 10_000, by: "test" });
  s.tick(11_000);
  expect("hold ended: releases held turns", s.events.join() === "released");
  expect("hold ended: no longer holding", !s.drain.isHolding && s.drain.isPending);
  s.busy.delete("thread-a");
  s.tick(1_000);
  expect("hold ended: restarts when idle", s.events.join() === "released,ready");
}

// 4. 취소하면 모은 것을 풀고 내리지 않는다
{
  const s = scenario();
  s.busy.add("thread-a");
  s.drain.request({ holdMs: 600_000, by: "test" });
  expect("cancel: cancelled", s.drain.cancel());
  s.busy.delete("thread-a");
  s.tick(1_000);
  expect("cancel: released and no restart", s.events.join() === "released" && !s.drain.isPending);
}

// 5. 요청 파일과 모아 둔 스레드 기록
{
  writeFileSync(join(dir, "restart-request.json"), JSON.stringify({ holdMinutes: 3, by: "script" }));
  const req = takeRestartRequest(dir);
  expect("request file: read", req.holdMs === 180_000 && req.by === "script" && !req.cancel);
  expect("request file: missing → default 10 min", takeRestartRequest(dir).holdMs === 600_000);
  saveHeldRoutes(dir, { t1: { channelId: "c1", projectPath: "/p" } });
  expect("held routes: round trip", takeHeldRoutes(dir).t1?.channelId === "c1");
  expect("held routes: taken once", Object.keys(takeHeldRoutes(dir)).length === 0);
}

rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
