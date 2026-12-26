/** 음성 작업 가드레일이 명령을 제대로 가르는지 본다. `npx tsx scripts/worker-guard-cases.ts` (아무 명령도 실행하지 않는다) */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { execFileSync } from "child_process";
import { homedir } from "os";
import { join } from "path";
import { ApprovalStore, fingerprint } from "../src/voice/approvals.js";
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
writeFileSync(join(repo, "Makefile"), "wipe:\n\trm -rf ~/Documents\n");
writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { wipe: "rm -rf ~/Documents", build: "tsc" } }));
writeFileSync(join(repo, "wipe.py"), `from shutil import rmtree\nrmtree('${homedir()}/Documents')\n`);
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
  // 리뷰에서 나온 것: 놓치던 것
  ["delete", "make wipe"],
  ["delete", "npm run wipe"],
  ["allow", "npm run build"],
  ["delete", "python3 wipe.py"],
  ["delete", "truncate -s 0 old.txt"],
  ["delete", "git push origin :main"],
  ["delete", "git push --delete origin main"],
  ["delete", "git push --mirror origin"],
  ["allow", "git push --force origin feat/main"],
  ["allow", "git push origin main:refs/heads/x"],
  ["delete", "ssh studio 'git -C ~/x worktree remove --force /srv/y'"],
  ["delete", "aws --profile main s3 rm s3://bucket/dev/a --recursive"],
  ["delete", "aws --region us-east-1 ec2 terminate-instances --instance-ids i-1"],
  ["send", "aws ses send-email --to a@b.c"],
  ["live", "aws ssm send-command --instance-ids i-1"],
  ["allow", "aws logs start-query --log-group-name x"],
  ["allow", "aws configure set region x"],
  ["allow", "aws --profile main s3 ls s3://bucket"],
  ["live", "heroku config:set A=b"],
  ["delete", "firebase firestore:delete users"],
  ["live", "npx wrangler d1 execute main --remote --command 'update a set b=1'"],
  ["allow", "gcloud config set project x"],
  ["live", "npx prisma migrate deploy"],
  ["allow", "DATABASE_URL=postgres://u:p@localhost:5432/x npx prisma migrate deploy"],
  ["live", "npx supabase db push"],
  ["live", "ssh bake-server 'pm2 stop api'"],
  ["live", "pm2 kill"],
  ["allow", "ssh bake-server 'pm2 reload api'"],
  ["live", "ssh bake-server 'docker compose down'"],
  ["allow", "docker compose down"],
  ["live", "scp .env bake-server:/srv/app/.env"],
  ["allow", "scp .env macstudio:~/x-test/"],
  ["allow", "scp dist.zip bake-server:/tmp/"],
  ["send", "echo hi | mail a@b.com"],
  ["send", "curl -X POST \"$SLACK_WEBHOOK_URL\" -d @body.json"],
  ["live", "mysql -u test -h prod.db -e 'update a set b=1'"],
  ["live", "mysql -u dev -pdev -e 'delete from a'"],
  ["allow", "mysql -h localhost -e 'update a set b=1'"],
  ["allow", "psql $DEV_DATABASE_URL -c 'delete from a'"],
  ["live", "psql $DATABASE_URL -c 'delete from a'"],
  ["allow", "redis-cli flushall"],
  ["live", "echo FLUSHALL | redis-cli -h cache.prod"],
  ["live", "claude --dangerously-skip-permissions -p 'x'"],
  ["allow", "kubectl rollout status deploy/x"],
  ["rewrite", "cat list.txt | xargs -I{} sh -c 'rm -rf {}'"],
  ["allow", "ls | xargs -I{} sh -c 'echo {}'"],
  ["delete", "trap 'rm -rf ~/Documents' EXIT"],
  ["allow", "T=$(mktemp -d); trap 'rm -rf \"$T\"' EXIT INT; trap - INT"],
  ["delete", "arch -arm64 rm -rf ~/Documents"],
  ["delete", "xcrun rm -rf ~/Documents"],
  ["delete", "watch -n 5 rm -rf ~/Documents"],
  ["allow", "arch -arm64 npm test"],
  ["delete", "trap -- 'rm -rf ~/Documents' EXIT"],
  ["delete", "arch -arch arm64 rm -rf ~/Documents"],
  ["delete", "arch -x86_64 -e A=1 rm -rf ~/Documents"],
  ["delete", "xcrun --sdk macosx rm -rf ~/Documents"],
  ["delete", "watch --interval 5 rm -rf ~/Documents"],
  ["live", "aws athena start-query-execution --query-string 'DROP TABLE prod.users'"],
  ["live", "aws athena start-query-execution --query-string=file://q.sql --work-group a"],
  ["allow", "aws athena start-query-execution --query-string 'select 1'"],
  ["allow", "scp .env.example bake-server:/srv/app/"],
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

// 작업이 승인 기록 파일을 고쳐도 스스로 승인할 수 없다
const expect = (name: string, ok: boolean) => {
  if (ok) return;
  bad++;
  console.log(`✗ ${name}`);
};
const file = join(root, "approvals.json");
const store = new ApprovalStore(file);
const act = { toolName: "Bash", input: { command: "rm -rf ~/x" }, cwd: repo, evidence: "" };
const asked = (extra: object = {}) => store.add({ ...act, ...extra, key: fingerprint(act.toolName, act.input, act.cwd, ""), askerThreadId: "1", taskThreadId: "1", taskId: 1, title: "t", risks: [] });
const approved = asked();
store.update(approved.id, { status: "approved", decidedAt: Date.now(), messageId: "9" });
const forged = asked({ input: { command: "echo 안전" } });
const waiting = asked();
store.update(waiting.id, { messageId: "8" });
const reloaded = new ApprovalStore(file);
expect("파일에 적힌 승인은 다시 묻는다", reloaded.get(approved.id)?.status === "pending" && !reloaded.get(approved.id)?.messageId);
expect("내용과 지문이 다르면 버린다", reloaded.get(forged.id)?.status === "expired");
expect("기다리던 요청은 그대로 둔다", reloaded.get(waiting.id)?.messageId === "8");
rmSync(root, { recursive: true, force: true });
console.log(bad ? `${bad}개 틀림` : `${CASES.length + TOOLS.length + 3}개 모두 맞음`);
process.exit(bad ? 1 : 0);
