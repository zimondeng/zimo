# @zimo/runner

Pi-like 1-on-1 Superagent CLI and streaming TUI for Zimo.

Requires Node.js `>= 24.0.0`.

## Usage

```bash
npm install -g @zimo/runner
zimo init   # Auto-detects CC Switch or guides manual provider setup
zimo        # Launches the streaming @earendil-works/pi-tui interface
```

Non-interactive setup and diagnostics:

```bash
zimo init --list-ccswitch
zimo init --from-ccswitch --ccswitch-app pi --workspace /path/to/repo --overwrite
zimo doctor
zimo usage
```

Use `zimo --plain` for line-oriented REPL fallback or `zimo --help` for all commands.
