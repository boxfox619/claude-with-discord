# Claude Code Discord Bot

A Discord bot that enables interaction with [Claude Code](https://docs.anthropic.com/en/docs/claude-code) through Discord channels. Each channel can be mapped to a different project, allowing you to manage multiple codebases through Discord.

## Features

- **Multi-Project Support**: Map different Discord channels to different project directories
- **Session Management**: Create, manage, and end Claude Code sessions per thread
- **Mode Switching**: Switch between Action, Plan, and Ask modes
- **Permission Handling**: Interactive permission prompts for tool executions
- **Image Support**: Send images for Claude to analyze
- **Voice Messages**: Text-to-speech responses and voice message transcription
- **Subsession Delegation**: Spawn parallel sub-agents for complex tasks
- **Hot-Reload Configuration**: Update settings without restarting the bot

## Requirements

- Node.js 20+
- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) authenticated
- Discord Bot with **Manage Channels** permission

## Quick Start

### Let Claude Set It Up For You

Clone the repo and ask Claude Code to set it up:

```bash
git clone https://github.com/anthropics/claude-with-discord.git
cd claude-with-discord
claude
```

Then paste this prompt:

```
Set up this Discord bot for me:
1. Run ./scripts/setup.sh and follow the prompts
2. I'll provide the Discord bot token when asked
3. Help me configure my first project channel
```

### Other Setup Options

- **[Setup Script](scripts/setup.sh)** - Run `./scripts/setup.sh` directly
- **[Setup Guide](docs/SETUP.md)** - Step-by-step manual instructions

## Usage

### Starting a Session

1. Send a message in a configured channel
2. A new thread will be created with your session
3. Claude Code will respond in the thread

### Session Controls

- **New Session**: Start a fresh session
- **End Session**: Close the current session
- **Mode Switch**: Toggle between Action/Plan/Ask modes

### Modes

| Mode | Description |
|------|-------------|
| **Action** | Claude executes tasks directly |
| **Plan** | Claude creates plans for approval before execution |
| **Ask** | Claude only answers questions, no code changes |

### Subsessions

The bot supports spawning parallel sub-agents for complex tasks:
- Sub-agents run in their own Discord threads
- Results are automatically delivered back to the parent session
- Useful for parallelizing independent tasks

## Configuration

See [config.example.json](config.example.json) for all available options.

Key settings:

| Option | Description |
|--------|-------------|
| `channel_project_map` | Maps Discord channel IDs to project directories |
| `channel_system_prompts` | Custom system prompts per channel |
| `permission_mode` | `"bypassPermissions"` or `"default"` |
| `max_concurrent_sessions` | Maximum active sessions |
| `allowed_users` | Restrict access to specific Discord user IDs |

## Development

```bash
# Development mode with hot reload
npm run dev

# Build TypeScript
npm run build

# Lint and format
npm run lint
npm run format
```

## Architecture

```
src/
├── index.ts              # Entry point
├── config.ts             # Configuration management
├── types.ts              # TypeScript types
├── discord/              # Discord.js integration
│   ├── client.ts         # Discord client setup
│   ├── events/           # Event handlers
│   └── components/       # Interactive components
├── claude/               # Claude Agent SDK integration
│   ├── sessionManager.ts # Core session logic
│   └── messageFormatter.ts
├── mcp/                  # Model Context Protocol
│   └── tools/            # MCP tools for subsessions
├── services/             # Business logic services
└── utils/                # Utilities
```

## Documentation

- [Setup Guide](docs/SETUP.md) - Detailed installation instructions
- [Contributing](CONTRIBUTING.md) - Contribution guidelines
- [Security](SECURITY.md) - Security policy

## License

MIT License - see [LICENSE](LICENSE) for details.

## Acknowledgments

- Built with [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk)
- Powered by [discord.js](https://discord.js.org/)

## GitHub 이슈 자동 수정 (`github_autofix`)

이슈에 `claude-fix` 라벨을 붙이면 봇이 2분 안에 집어 가서 고치고 PR 을 올린다.

1. 토큰(`~/.claude/secrets/github-tokens.env` 의 `GITHUB_TOKEN_BOXFOX`, 0xShardPartners 토큰은 쓰지 않음)이 접근할 수 있는 모든 계정·조직에서 `label:claude-fix` 열린 이슈를 검색한다.
2. **라벨을 붙인 사람이 허용 계정(기본: 토큰 주인)일 때만** 실행한다. 남이 쓴 이슈라도 내가 라벨을 붙이면 돈다.
3. 기준 브랜치는 `base_branches` 설정 → 없으면 `dev` 가 있으면 `dev`, 아니면 기본 브랜치.
4. `/Volumes/T7/projects` 아래 로컬 클론을 찾아(없으면 `~/.claude-discord/autofix/repos` 에 클론) `/Volumes/T7/projects/_autofix/<repo>-<번호>` 에 worktree(`claude/issue-<번호>`)를 만든다.
5. `channel_id` 채널에 `🔧 repo#번호 제목` 스레드를 열고 그 폴더에서 Claude 세션을 돌린다. 스레드에 말하면 이어서 고친다.
6. 끝나면 `scripts/autofix-push.mjs` 가 push 하고 PR 을 만든다(`Closes #번호`). 스레드에서 추가로 고친 뒤 같은 스크립트를 다시 돌리면 PR 이 갱신된다.

이슈 라벨이 상태다: `claude-working` → `claude-pr` 또는 `claude-blocked`(못 고침·중단, 이유는 이슈 코멘트). **다시 시키려면 `claude-blocked` 를 떼면 된다.**

```jsonc
"github_autofix": {
  "enabled": true,
  "channel_id": "<디스코드 채널 ID>",
  "label": "claude-fix",          // 선택
  "poll_seconds": 120,             // 선택
  "max_parallel": 2,               // 선택
  "allowed_logins": ["boxfox619"], // 선택, 기본 = 토큰 주인
  "owners": ["boxfox-lab"],        // 선택, 기본 = 접근 가능한 전부
  "base_branches": { "boxfox-lab/foo": "main" },
  "repo_paths": { "boxfox-lab/foo": "/Volumes/T7/projects/foo" }
}
```

작업 폴더가 `_autofix/` 아래라 자동으로 안 붙는 맥락은 프롬프트에 경로로 넘겨 먼저 읽게 한다: 원본 클론과 상위 폴더의 `CLAUDE.md`·`AGENTS.md`, `prompts/projects/<경로__이름>.md`, 사용자 메모리 인덱스(`~/.claude/projects/-Volumes-T7-projects/memory/MEMORY.md`).
