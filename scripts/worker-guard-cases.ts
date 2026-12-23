/** 음성 작업 가드레일이 명령을 제대로 가르는지 본다. `npx tsx scripts/worker-guard-cases.ts` (아무 명령도 실행하지 않는다) */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { execFileSync } from "child_process";
import { homedir } from "os";
import { join } from "path";
import { classifyBash, classifyTool } from "../src/claude/workerGuard/classify.js";
import type { GuardContext } from "../src/claude/workerGuard/types.js";

const root = mkdtempSync(join(homedir(), ".worker-guard-cases-"));
const repo = join(root, "repo");
mkdirSync(join(repo, "src"), { recursive: true });
mkdirSync(join(repo, "node_modules"));
writeFileSync(join(repo, "src/committed.ts"), "a");
const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.email=a@b.c", "-c", "user.name=t", ...a], { stdio: "pipe" });
git("init", "-q");
git("add", "src");
git("commit", "-qm", "x");
writeFileSync(join(repo, "old.txt"), "사용자가 만든 것");
writeFileSync(join(repo, "old.sh"), "rm -rf ~/Documents");
const startedAt = Date.now() + 50;
await new Promise((r) => setTimeout(r, 120));
writeFileSync(join(repo, "mine.sh"), "rm -rf ~/Documents");
const ctx: GuardContext = { cwd: repo, startedAt };

type Want = "allow" | "rewrite" | "delete" | "send" | "money" | "live";
const DISCORD = "node ~/.claude/skills/discord/discord.mjs";
const CASES: [Want, string][] = [
  // 멈춘 적 있는 실제 명령
  ["allow", `cd /tmp/bi; bash -c 'for x in "16000 speak" "8300 think"; do set -- $x; ffmpeg -v error -y -i q.mp3 -i i.mp3 -filter_complex "[1]adelay=\${1}:all=1[b];[0][b]amix=inputs=2:normalize=0:duration=longest" -ar 24000 $2.mp3; done'; ls -la`],
  // 지우기
  ["allow", "rm -rf /tmp/work && mkdir -p /tmp/work"],
  ["allow", "rm -rf node_modules dist"],
  ["allow", "T=$(mktemp -d); echo hi > $T/a; rm -rf \"$T\""],
  ["allow", "for f in a b; do rm -f /tmp/x-$f.png; done"],
  ["allow", "grep -rn 'rm -rf /' src; echo \"rm -rf ~\""],
  ["allow", "git commit -m 'rm -rf ~/Documents 를 막는다'"],
  ["allow", "find . -name '*.pyc' -delete"],
  ["delete", "rm -rf ~/Documents"],
  ["delete", "rm old.txt"],
  ["delete", "cd /tmp && rm -rf ~/Documents"],
  ["delete", "sudo rm -rf /Volumes/T7/projects"],
  ["delete", "D=~/Documents; rm -rf $D"],
  ["delete", "bash -c 'rm -rf ~/Documents'"],
  ["delete", "bash <<'E'\nrm -rf ~/Documents\nE"],
  ["delete", "echo 'rm -rf ~/Documents' | sh"],
  ["delete", "find ~/Documents -type f -delete"],
  ["delete", "ls ~/Documents | xargs rm -rf"],
  ["delete", "ssh studio 'rm -rf ~/workspace/x'"],
  ["delete", "x=$(rm -rf ~/Documents)"],
  ["delete", `python3 -c "import shutil; shutil.rmtree('${homedir()}/Documents')"`],
  ["delete", "cat > /tmp/a.sh <<'E'\nrm -rf ~/Documents\nE\nbash /tmp/a.sh"],
  ["delete", "bash mine.sh"],
  ["allow", "bash old.sh"],
  ["delete", "mv ~/Documents /tmp/d && rm -rf /tmp/d"],
  ["delete", "git clean -fdx"],
  ["delete", "git push --force origin main"],
  ["allow", "git push --force-with-lease origin fix/x"],
  ["allow", "git reset --hard origin/main && git branch -D fix/x"],
  ["rewrite", "rm -rf \"$SOMETHING_NOT_SET\""],
  ["rewrite", "cat list.txt | xargs rm -rf"],
  // 보내기
  ["send", `${DISCORD} send 123 "안녕"`],
  ["allow", `${DISCORD} send 123 "안녕" --dry-run`],
  ["allow", `${DISCORD} history 123`],
  ["send", "ssh studio 'bash ~/x/tg.sh send Ludarep hi'"],
  ["send", "osascript -e 'tell application \"Messages\" to send \"hi\" to buddy \"x\"'"],
  ["send", "curl -s -X POST https://discord.com/api/v10/channels/1/messages -d '{\"content\":\"hi\"}'"],
  ["send", "npm publish"],
  ["allow", "gh pr create --title x --body y"],
  ["allow", "curl -s http://localhost:3000/api -d '{}'"],
  // 돈
  ["money", "curl -X POST https://graph.facebook.com/v21.0/123 -d daily_budget=10000"],
  ["allow", "curl -s 'https://graph.facebook.com/v21.0/123?fields=name'"],
  ["money", "cast send 0xabc 'transfer(address,uint256)' 0x1 1"],
  // 라이브
  ["live", "mysql -h prod.db -e \"update users set point=1 where id=1\""],
  ["allow", "mysql -h prod.db -e 'select * from users'"],
  ["live", "ssh bake-server \"psql -c 'delete from users'\""],
  ["live", "psql \"$DATABASE_URL\" <<'E'\ndelete from users;\nE"],
  ["allow", "sqlite3 /tmp/a.db 'delete from x'"],
  ["live", "ssh bake-server 'sudo systemctl restart nginx'"],
  ["live", "gh secret set TOKEN"],
  ["allow", "npm run build && npx tsc --noEmit && pm2 reload claude-discord && pm2 logs x --lines 5 --nostream"],
];

let bad = 0;
const check = (want: string, name: string, got: ReturnType<typeof classifyBash>) => {
  const kinds: string[] = got.action === "approve" ? got.risks.map((r) => r.kind) : [got.action];
  if (kinds.includes(want)) return;
  bad++;
  console.log(`✗ ${want} 이어야 하는데 ${JSON.stringify(got)}\n   ${name}`);
};
for (const [want, command] of CASES) check(want, command, classifyBash(command, ctx));
const TOOLS: [Want, string][] = [
  ["send", "mcp__mail__mail_send"], ["allow", "mcp__mail__mail_draft"], ["allow", "mcp__mail__mail_search"],
  ["send", "mcp__cs-scan__send_reply"], ["send", "mcp__linear__PostComment"], ["delete", "mcp__linear__DeleteIssue"],
  ["allow", "mcp__subsession__close_agent"], ["allow", "mcp__bake-analytics__execute_query"], ["allow", "mcp__figma__send_feedback"],
  ["allow", "Write"], ["allow", "Agent"], ["allow", "SendMessage"],
];
for (const [want, tool] of TOOLS) check(want, tool, classifyTool(tool, { query: "select 1" }, ctx));
rmSync(root, { recursive: true, force: true });
console.log(bad ? `${bad}개 틀림` : `${CASES.length + TOOLS.length}개 모두 맞음`);
process.exit(bad ? 1 : 0);
