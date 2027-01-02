# AgentWarp Desktop

TurboWarp Desktop with the real T3 Code under the stage, and live editing for T3's agents.
How to use it: [the main README](../../README.md).

## Where it comes from

| Part | Source | Licence |
|---|---|---|
| App shell | [TurboWarp/desktop](https://github.com/TurboWarp/desktop) `e13c06d5196411228a4de9a139c44a6685f416b2` (its README: [README.turbowarp.md](README.turbowarp.md)) | GPL-3.0 |
| Changes for AgentWarp's own profile, branding and packaging (the first AgentWarp Desktop, now archived) | [rbstxt/AgentWarp-Desktop](https://github.com/rbstxt/AgentWarp-Desktop) `f12fb1bd913694ef63e285a7dcb743fca696d72a` | GPL-3.0 |
| Editor | [TurboTurboWarp/scratch-gui](https://github.com/TurboTurboWarp/scratch-gui) `6a18c191e518a0d4e042ffd635a9c7ad58bbe74c`: TurboWarp's editor. The app leaves out its ttw engine | GPL-3.0 |
| VM | [TurboWarp/scratch-vm](https://github.com/TurboWarp/scratch-vm/tree/slop-wasm-proof-of-viability-will-not-be-merged-anytime-soon) `9fde7fe6c8f9e0e387dd0507658bd61139e501ee`: the experimental branch that turns scripts into WebAssembly | MPL-2.0 |
| Renderer | [TurboWarp/scratch-render](https://github.com/TurboWarp/scratch-render/tree/slop-wasm-proof-of-viability-will-not-be-merged-anytime-soon) `4d6a435778b4ee627d88dd5b64acfbc810e6c1b7`: the branch that belongs to that VM | MPL-2.0 |

Everything in this folder is GPL-3.0 ([LICENSE](LICENSE)). The rest of the repository is MIT, and the
MCP server (`packages/live`) runs as a separate process. T3 Code is not included: the app shows the
T3 Code that is installed on the computer.

## How it works

- `src-main/t3-view.js`: a sandboxed native view with its own cookie storage shows T3 Code's web app.
  T3 forbids iframes, and its headers are left as they are. Switching to the sprites only hides the
  view, so drafts and running tasks stay.
- `src-renderer-webpack/editor/gui/live/pane.js`: the "Sprites / T3" tabs. They replace what is under
  the stage and nothing else.
- `src-renderer-webpack/editor/gui/live/live-core.mjs`: reads and patches the open project in place.
  Every script and costume has a revision, so an edit based on an old version is refused.
- `src-main/tester.js` and `src-renderer-webpack/editor/tester`: where agents test. A window that is never shown
  runs a copy of the project with the VM and the renderer only: no editor, no sound, and a clock that moves
  frame by frame (`virtual-time.mjs`). It starts with the first edit or test and closes after five minutes without one.
- `src-main/history-store.js`: the history of a project, a bare Git repository in `history/<id>.git` in the folder of the
  app, with one file for each script. `history.js` runs it in a worker and opens alternatives, which are branches.
- `src-main/live-server.js`: passes calls from the MCP server to the editor. It listens on 127.0.0.1
  with a new random token for each launch, kept in `~/.config/agentwarp/live.json` (mode 0600).

## Development

```sh
npm ci --allow-git=all      # npm 12 needs the flag: scratch-gui comes from GitHub, pinned in the lock file
npm run fetch
npm run webpack:compile
npm run electron:start
```

`npm test` runs the unit tests. CI (`.github/workflows/ci.yml`) also runs `e2e/run.mjs` against a real,
throwaway T3 Code, and starts the packaged app on macOS, Windows and Linux.

Environment variables for trying things without touching your own setup: `AGENTWARP_USER_DATA`
(profile folder), `AGENTWARP_T3_ORIGIN` (address of T3 Code), `AGENTWARP_LIVE_FILE` (where the MCP
server finds the app).
