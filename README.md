# AgentWarp

**TurboWarp with the real T3 Code inside, and agents that edit the project you have open.**

Your code area keeps its full width: T3 Code sits under the stage, one tab away from the sprites. Its
agents read and change blocks and costumes while the project stays open, next to you.

[日本語](#日本語) | [English](#english)

---

## 日本語

AgentWarp は、TurboWarp のエディタの中で [T3 Code](https://github.com/pingdotgg/t3code) をそのまま使えるデスクトップアプリです。

- **コード欄は狭くなりません**：ステージの下（スプライト情報・一覧・背景）を「スプライト / T3」のタブで切り替えます。
  切り替えても、T3 の会話・書きかけの文章・進行中の作業はそのまま残ります。
- **いつもの T3 です**：パソコンで動いている T3 Code の画面を表示するので、会話もモデル選択も画像添付も同じものです。
- **開いたまま編集されます**：エージェントの変更は、`.sb3` を開き直さずにその場でブロックやコスチュームに反映されます。
  スクロール位置やタイマーは変わらず、実行中のスクリプトも止まりません（変更は次にそのスクリプトが始まるときから有効）。
- **エージェントが自分で試せます**：キー操作、クリック、ドラッグ、質問への回答をしながら、変数や位置の変化を記録し、
  ステージの画像も見ます。一時停止して中の値を調べることもできます。音（WAV / MP3）、画像、スプライトの追加もできます。
- **コスチュームと音をまとめて整理します**：フォルダごとの追加、名前の一括変更、削除ができます。名前を変えると、それを使っているブロックも直ります。
  使用中のものは、うっかり消しません。まとめて1回で元に戻せます。
- **保存と版の管理が1か所でできます**：ステージの下の「履歴」から、ファイルへの保存、名前を付けて残す、前の版に戻す、ができます。
  保存したときと、エージェントが編集を始める前の版は自動で残ります。戻す前の状態も残るので、行き来しても失われません。
  エージェントにも「保存して」「昨日の版に戻して」のように頼めます。
- **作品まわりの操作もできます**：スクリプトの位置、コメント（ブロック付き・独立）、変数やリストのモニター（表示・スタイル・位置）、
  FPS・ターボモード・ユーザー名などの設定、デバッガー（ログ・ブレークポイント・1ブロックずつ実行）、拡張機能の追加と更新。
  公式ギャラリー以外の拡張機能は、TurboWarp の確認画面で許可したときだけ読み込まれます。
- **作品全体を見渡します**：変数・メッセージ・自作ブロックなどを使っている場所を、全スプライトからまとめて検索できます。
  編集のたびに作品全体を確認し、受け取る相手のいないメッセージや、どこからも呼ばれないブロックができたらエージェントに知らせます。
- **コード欄の場所でも使えます**：「コード / コスチューム / 音」の並びの「T3 Code」タブを選ぶと、ステージとスプライトを残したまま、
  コード欄の場所に T3 が入ります。
- **ブロックパレットの場所でも使えます**：カテゴリー一覧の下の「T3 Code」を押すと、左のブロックパレットが T3 に替わります。
  境界線をドラッグすると幅が変わり、「ブロックパレット」を押すと元に戻ります。
- **T3 を大きく表示できます**：タブの右の「⤢」で、メニューバーより下の全体に広がります。「⤡」で元に戻ります。
- **自分の編集が優先されます**：エージェントが読んだ後に自分が変えたスクリプトは上書きされません。
  「↶ AIの編集」ボタンは、エージェントの変更だけを元に戻します。

### 使い始める

1. [T3 Code](https://github.com/pingdotgg/t3code) を入れて起動しておきます。
2. [Releases](https://github.com/rbstxt/AgentWarp/releases) から AgentWarp を入れます。macOS（Apple シリコン）、
   Windows（x64）、Linux（x64）版があります。
   署名と公証はまだありません。macOS は初回だけ「システム設定 > プライバシーとセキュリティ」から開く許可が必要です。
   Windows で SmartScreen が出たら「詳細情報 > 実行」を選びます。
3. ステージの下の「T3」タブで「接続する」を押します。自動でつながらないときは、T3 Code の設定で作った
   ペアリングコードを入力します。
4. エージェントにプロジェクトを触らせるには、タブの右の「⋯ > T3 用の MCP 設定をコピー」を選び、
   T3 Code の設定に MCP サーバーとして追加します。一度だけで済みます。

あとは「選んでいるブロックを直して」「この背景を夜にして」のように頼むだけです。

### 制限

- 拡張機能の追加と更新は「↶ AIの編集」では戻せません。
- T3 Code の自動接続は、`t3` コマンドと起動中の T3 Code のバージョンが同じときだけ使えます。
- Linux の AppImage は起動のたびに場所が変わるため、コピーした MCP 設定が次回使えません。`.tar.gz` 版を使うか、
  このリポジトリの `bin/agentwarp mcp` を登録してください。
- 描き直せるコスチュームは SVG だけです。PNG と JPEG は、新しいコスチュームとして追加できます。

### CLI

アプリとは別に、`.sb3` をテキストに展開して編集・テストする CLI も入っています。

- **テキストで編集**：`.sb3` を 1 スクリプト = 1 文の TypeScript 風テキストに展開（`scratchblocks`、`sbpy` 形式も可）。
  型定義を生成するので、変数名やコスチューム名の打ち間違いは `tsc` で見つかります。
- **元のプロジェクトを壊さない往復変換**：ブロック ID・コメント・配置・モニターを保持し、変更がなければバイト単位で一致。
  新しく足したスクリプトだけを、TurboWarp の「ブロックを整理する」相当の規則で空いた場所に並べます。
- **チェックと実行**：`check`（構文・検証・Scratch のはまりどころの lint・型チェック、`file:line` 付き）、
  `run`/`test`（固定フレーム・乱数固定の決定的なヘッドレス実行と、JSON のテストシナリオ）、
  `shot`（本物の Scratch レンダラでステージを PNG/GIF に）。
- **TurboWarp とライブ同期**：`serve` でテキストとエディタを双方向に同期。人とエージェントが同時に編集しても合流します。
- **エージェント向けの手順書**：`skill/agentwarp/SKILL.md`。`new`/`unpack` はプロジェクトに `AGENTS.md` / `CLAUDE.md` を書き出します。

#### セットアップ

Node.js 26 以上（`.ts` を直接実行します）。依存は各パッケージで `npm ci`：

```sh
for d in packages/core packages/bridge packages/bridge/client packages/acp packages/panel formats/ts tools/vmrun tools/render; do
  (cd "$d" && npm ci)
done
```

#### 使い方

```sh
bin/agentwarp unpack game.sb3 game/     # sb3 → テキスト（新規なら: bin/agentwarp new game/）
bin/agentwarp check game/               # 構文・検証・lint・型チェック
bin/agentwarp test game/                # tests/*.test.json を実行
bin/agentwarp shot game/ --frames 90 --at 0,89 --gif
bin/agentwarp pack game/ -o game.sb3    # テキスト → sb3
bin/agentwarp serve game/               # TurboWarp とライブ同期 + 旧エージェントパネル（ポート 8765）
```

**別に入れた TurboWarp Desktop で旧パネルを使う**：`packages/bridge/client/userscript.js` を
`~/Library/Application Support/turbowarp-desktop/userscript.js`（macOS）に置いて Desktop を再起動。
初回だけ bridge の URL とトークン（`serve` が表示、`~/.config/agentwarp/token` に保存）を入力します。
ローダーは小さく固定で、パネル本体は bridge から読み込むため、更新時に入れ直す必要はありません。
Web 版（turbowarp.org）では開発者ツールに `packages/bridge/client/agentwarp-client.js` を貼り付けます。
詳しくは `packages/bridge/client/README.md`。

### 構成

| 場所 | 中身 |
|---|---|
| `apps/desktop` | AgentWarp アプリ（GPL-3.0、[詳細](apps/desktop/README.md)） |
| `packages/live` | 開いているプロジェクトを編集する MCP サーバー |
| `packages/core` | IR、展開・パック（往復変換）、配置、lint、検証、ブロック一覧 |
| `formats/ts`, `formats/scratchblocks`, `formats/sbpy` | テキスト形式（パーサとプリンタ） |
| `packages/cli` | `agentwarp` コマンド |
| `packages/bridge` | ライブ同期サーバ、チェックポイント、変更サマリ |
| `packages/acp` | ACP ホスト（パネルとエージェントの接続） |
| `packages/panel` | エージェントパネル（React 19 + shadcn/ui、Shadow DOM 内） |
| `tools/vmrun`, `tools/render` | ヘッドレス実行（TurboWarp scratch-vm）と描画（scratch-render） |
| `skill/agentwarp` | エージェント向けの手順書 |
| `docs/`, `eval/` | 設計メモ、評価の記録 |

---

## English

AgentWarp is a desktop app: TurboWarp's editor with [T3 Code](https://github.com/pingdotgg/t3code) in it.

- **The code area keeps its width.** The space under the stage (sprite info, sprite list, backdrops) switches
  between "Sprites" and "T3". Threads, unsent drafts and running tasks stay when you switch.
- **It is your own T3 Code.** The app shows the T3 Code running on your computer, with the same threads,
  models and image attachments.
- **Edits land in the open project.** An agent's changes to blocks and costumes appear without reopening the
  `.sb3`. Your scroll position and the timer stay, and running scripts keep running; a changed script uses its
  new blocks from its next start.
- **Agents try out their work.** They press keys, click, drag and answer questions while recording variables and
  positions, and look at the stage. They can pause the project to inspect it, and add sounds (WAV, MP3), images and
  sprites.
- **They tidy up costumes and sounds in bulk.** Add a whole folder, rename many at once or delete them. Blocks that use
  a renamed one follow, what scripts use is not deleted by accident, and one undo takes all of it back.
- **Saving and earlier versions are in one place.** "History" under the stage saves to the file, keeps versions with a
  name and goes back to one. Versions from every save and from before an agent starts editing are kept for you, and so
  is what you had before going back. Agents can do the same when you ask.
- **They handle the rest of the project too.** Script positions, comments (on blocks or on their own), variable and
  list monitors (visibility, style, position), settings such as FPS, turbo mode and the username, the debugger (logs,
  breakpoints, single steps), and adding or updating extensions. An extension from outside the official gallery loads
  only if you allow it in TurboWarp's own dialog.
- **They see the whole project.** One search shows where a variable, message, custom block or other name is used in
  all sprites. After every edit the project is checked, and the agent hears about messages nobody receives or blocks
  nobody calls because of it.
- **T3 fits where the code is, too.** The "T3 Code" tab next to Code, Costumes and Sounds puts T3 in place of the
  code area, with the stage and the sprites still next to it.
- **Or where the block palette is.** "T3 Code" below the block categories swaps the palette for T3. Drag the border to
  change its width; "Block palette" brings the palette back.
- **T3 can fill the window.** "⤢" next to the tabs spreads it over everything below the menu bar; "⤡" puts it back.
- **Your edits win.** A script you changed after the agent read it is never overwritten. The "↶ AI edits"
  button undoes the agent's changes only.

### Getting started

1. Install [T3 Code](https://github.com/pingdotgg/t3code) and start it.
2. Install AgentWarp from [Releases](https://github.com/rbstxt/AgentWarp/releases), for macOS (Apple silicon),
   Windows (x64) or Linux (x64). The app
   is not signed or notarized: on macOS, allow it once in System Settings > Privacy & Security; if Windows
   SmartScreen warns, choose More info > Run anyway.
3. In the "T3" tab under the stage, press Connect. If that does not work by itself, enter a pairing code made
   in T3 Code's settings.
4. To let agents work on the project, choose "⋯ > Copy MCP settings for T3" next to the tabs and add it as an
   MCP server in T3 Code's settings. Once is enough.

Then ask for things like "fix the block I selected" or "make this backdrop a night scene".

### Limits

- "↶ AI edits" cannot undo adding or updating an extension.
- Automatic connection needs the `t3` command and the running T3 Code to be the same version.
- A Linux AppImage runs from a different place each time, so copied MCP settings stop working. Use the
  `.tar.gz`, or register `bin/agentwarp mcp` from this repository.
- Only SVG costumes can be redrawn. PNG and JPEG files can be added as new costumes.

### CLI

The repository also has a CLI that unpacks an `.sb3` into text to edit and test it without the app.

- **Edit as text**: unpack an `.sb3` into one-TypeScript-statement-per-script text (`scratchblocks` and
  `sbpy` formats too). Generated type definitions let `tsc` catch typos in variable/costume names.
- **Lossless round trip**: block ids, comments, positions and monitors survive; an unchanged project packs
  byte-identical. Only newly added scripts are placed, using TurboWarp's "Clean up" rules.
- **Check and run**: `check` (parse, validation, Scratch-gotcha lint, type check, with `file:line`),
  `run`/`test` (deterministic headless runs: fixed frames, seeded RNG, JSON test scenarios), `shot`
  (PNG/GIF of the stage with the real Scratch renderer).
- **Live sync with TurboWarp**: `serve` keeps the text directory and the editor in sync both ways; human
  and agent edits merge.
- **Agent playbook**: `skill/agentwarp/SKILL.md`; `new`/`unpack` write `AGENTS.md` / `CLAUDE.md` into
  the project.

#### Setup

Node.js 26+ (runs `.ts` directly). Install dependencies per package with `npm ci` (see the loop above).

#### Usage

```sh
bin/agentwarp unpack game.sb3 game/     # sb3 -> text (new project: bin/agentwarp new game/)
bin/agentwarp check game/
bin/agentwarp test game/
bin/agentwarp shot game/ --frames 90 --at 0,89 --gif
bin/agentwarp pack game/ -o game.sb3
bin/agentwarp serve game/               # live sync + the older agent panel (port 8765)
```

**The older agent panel in a separate TurboWarp Desktop**: copy `packages/bridge/client/userscript.js` to
`~/Library/Application Support/turbowarp-desktop/userscript.js` (macOS) and restart Desktop. Enter the
bridge URL and token once (printed by `serve`, stored in `~/.config/agentwarp/token`). The loader is tiny
and stable; the panel itself is served by the bridge, so updates need no reinstall. On turbowarp.org,
paste `packages/bridge/client/agentwarp-client.js` into devtools. See `packages/bridge/client/README.md`.

---

## License

The app in `apps/desktop` is GPL-3.0 ([LICENSE](apps/desktop/LICENSE)), like the TurboWarp code it is built
on. Everything else is MIT ([LICENSE](LICENSE)). Third-party Scratch projects under `eval/fixtures/` keep their own
CC BY-SA 2.0 licence and attribution (`eval/fixtures/SOURCES.md`).
