# AgentMesh Desktop

A desktop application for AgentMesh: install it, double-click it, open a project folder, and steer the agents, all without a terminal.

Decided by the Human on 2026-12-20:

| Question | Decision |
|---|---|
| App shell | **Electron**: the same Node/TypeScript stack as the daemon, with a Windows installer |
| Projects | **A window per project**: a start screen with "Open folder" and recent projects, like VS Code. Each project keeps its own daemon, so the design of "one daemon, one project" stays. |
| MCPs, skills and plugins of each tool | **View only, first.** List everything for Claude Code and Antigravity, with secrets hidden. Managing them comes later. |
| Files | **Built-in editor**: a file tree plus Monaco (the editor component of VS Code). This reverses "not a code editor" in `ROADMAP.md`, which must be updated. |

Model choice per agent already exists (`packages/daemon/src/platforms/models.ts`, cockpit Agent settings). The desktop app only has to make it easy to reach.

## Architecture

```
AgentMesh.exe (Electron main process: packages/desktop)
 ├─ Start window ─────────── local page (start/), no network; Open folder, recent projects, set up a project
 └─ Project window (one per project)
       loads http://127.0.0.1:<port>/ (the existing cockpit), signed in with a one-time login link
       ▲
       │  HTTP + WebSocket, same as the browser today
       │
     agentmesh daemon (a separate process per project, started with `agentmesh start --background`)
```

**The daemon stays a separate process.** The app starts it exactly as `agentmesh start --background --no-open` does, then reads the daemon record (`~/.agentmesh/daemons/<key>.json`: pid, port, token), asks `POST /api/login-link` with that token, and loads the returned link in the window. If a daemon is already running for that project (started from a terminal, or by an earlier window), the app attaches to it instead of starting a second one.

Why a separate process: a crash in the daemon never takes the window down (and the supervisor restarts it), agents keep running when the window closes, and the Electron main process never loads the native `better-sqlite3` module.

**Which Node runs the daemon**
- From the repository (development): the system `node` (22 or newer), running `packages/cli/dist/index.js`.
- Installed app: its own Node (`resources/agentmesh/node.exe`, a copy of the Node that built the installer) runs the packed AgentMesh (`resources/agentmesh/bin/agentmesh.mjs`, the same package as `scripts/pack.mjs` makes). Users need no separate Node installation. **Changed while building Phase 4:** the first plan was Electron-as-Node (`ELECTRON_RUN_AS_NODE=1`), but every program the daemon starts (git, the agent tools, the supervisor) would inherit that variable, and an agent tool that is itself an Electron program would then start as plain Node. A real Node avoids it, and `better-sqlite3` 13 ships ready-made Node-API builds, so nothing is rebuilt. Cost: about 35 MB more in the installer. **Verified:** installed with the installer, the daemon and its supervisor run on the bundled `node.exe`.

**Closing a project window** asks whether to keep AgentMesh running for that project in the background (agents keep working) or to stop it. Running agents are the reason the default is "keep running".

## Security

The cockpit's existing model is unchanged: the daemon binds to 127.0.0.1, checks Host (DNS rebinding) and Origin (CSRF), and the Human signs in with a one-time link that sets the session cookie.

In the app:
- Every window: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, and `webSecurity` stays on.
- A project window may only show `http://127.0.0.1:<its port>`. Any other navigation is blocked. Links to other sites open in the default browser, and only `https:` links do. New windows are denied.
- The start window is a local file with a strict Content-Security-Policy. Its preload exposes only a few named functions (list recent projects, choose a folder, open a project, set one up). It never exposes `ipcRenderer` itself.
- The project window gets no preload at all. The cockpit is an ordinary web page talking to its daemon.

## Phases

Each phase ends with `npm run check` green and is audited by Gemini or the Human (two-platform rule).

**Phase 1: desktop shell** (`packages/desktop`)
- Start window: Open folder (system dialog), recent projects, and "Set up AgentMesh here" for a git repository that isn't set up yet (runs `agentmesh init --yes`, with a free port so two projects don't collide). A folder that isn't a git repository is refused with an explanation.
- Project window: start or attach to the daemon, sign in, show the cockpit. Window title = project name.
- Single instance: opening a project that already has a window focuses it.
- Close: keep running or stop.
- `npm run app` starts it from the repository.

**Phase 2: tools inventory** (daemon `GET /api/inventory`, cockpit page "Tools")
- Claude Code: MCP servers (user and project scope from `~/.claude.json`, the project's `.mcp.json`, and those from plugins), plugins (`~/.claude/plugins/installed_plugins.json` plus `enabledPlugins` in `~/.claude/settings.json`), and skills (`~/.claude/skills`, the project's `.claude/skills`, and those from plugins).
- Antigravity: MCP servers (`~/.gemini/antigravity/mcp_config.json`, the project's `.agents/mcp_config.json`), skills (`~/.gemini/antigravity/skills`), and plugins (`~/.gemini/antigravity/plugin_data`, `builtin/plugins`). **The exact formats are to be read from the real files when this phase starts. Nothing here is verified yet.**
- Secrets: values of `env`, `headers` and anything that looks like a token or key, including inside command arguments (for example `--access-token sbp_…`), are replaced by `••••` in the daemon before anything is sent. The daemon never returns raw config files.
- Read-only: the daemon never writes these files.

**Phase 3: files and editor** (daemon file routes, cockpit page "Files" with Monaco)
- Tree and editor for the project (the main branch's working folder) and, read-only, each task's worktree.
- Routes are human-only, Origin-checked, confined to the chosen root (resolved real path, so a symlink or `..` can't escape), with no `.git/` and no `.agentmesh/`, a size limit, and binary files shown as "binary, not opened".
- Saving checks that the file hasn't changed since it was opened (hash), so an agent's merge isn't silently overwritten.
- Editing a task's worktree while an agent is working in it is refused.
- Monaco is loaded only when the Files page opens, so the cockpit's first load stays small.

**Phase 4: installer** (done)
- `npm run installer` makes `packages/desktop/release/AgentMesh-Setup-<version>.exe` (electron-builder, NSIS, per user, the folder can be changed), with a Start-menu entry and a desktop shortcut. About 150 MB, most of it Electron. The script starts the staged AgentMesh and opens a database with it before and after packaging, so a broken bundle never becomes an installer.
- Verified: a silent install into a test folder, the installed app opening a project (Tools, Files, the editor, no console errors), and a silent uninstall that removes the files, shortcuts and uninstall entry. Projects and their daemons are left alone by an uninstall.
- Not code-signed at first, so Windows SmartScreen will warn on the first run. Signing needs a certificate, which is the Human's decision.
- macOS and Linux builds come later and are untested at first.

## Open points

- `ROADMAP.md`: "not a code editor" is updated (Phase 3). "Choosing the model" still says not planned: the app shows each agent's model setting (Setup) but does not add a model picker yet. The Human decides whether to.
- An installed app does not update itself yet; installing a newer installer over it works like any Windows program.
- Whether the desktop app ships in the public repository and its releases (it would: nothing in it is private). The Human decides at release time.
