# K3 機能別同期・ワンコマンド復旧運用ガイド (`scripts/k3`)

公式 T3 Code の更新後も、K3 独自機能を**機能単位で漏れなく検証・再構築し、安全にワンコマンド復旧・ロールバック**できるようにするための手動管理ツールです。
自動常駐プロセスやバックグラウンド監視は一切ありません。必要なときに手動で実行します。

## 対応ターゲット (`scripts/k3/targets.json`)

| ターゲット | 公式コミット SHA                           | 同期方式 (`syncMode`) | マニフェスト                              | 必須機能数 |
| ---------- | ------------------------------------------ | --------------------- | ----------------------------------------- | ---------- |
| `v0.1.18`  | `54edf6af83e72fefa86c2977afdd762b9075101c` | `compat-patches`      | `scripts/k3/compat/v0.1.18/manifest.json` | 14 機能    |
| `v0.1.16`  | `64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff` | `git-commits`         | `scripts/k3/features.json`                | 14 機能    |

- `./scripts/k3/k3 sync --base v0.1.18` のように公式起点を指定すると、`targets.json` に一致するターゲットの同期方式が自動選択されます（`v0.1.18` では各パッチの SHA-256 と許可ファイル境界を検証する `compat-patches` モードを使用）。
- `--manifest <path>` を明示指定した場合は自動切替を抑制し、指定したマニフェストを直接使用します。

## 管理対象の全 14 機能 (`features.json` / `compat/v0.1.18/manifest.json`)

各機能は固定参照（コミット SHA または SHA-256 固定互換パッチ）・許可差分範囲 (`allowedPaths`)・動作テスト (`tests`)・修正先 (`fixHint`) をマニフェストで固定管理します。

| #   | 機能 ID                           | 内容                                                     | 参照 (`v0.1.16` / `v0.1.18`)                                                   | 依存機能                                                                                              |
| --- | --------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| 1   | `command-spotlight`               | コマンド検索 (Command Spotlight)                         | `k3/command-spotlight` / `command-spotlight.patch`                             | なし                                                                                                  |
| 2   | `project-scope-follow`            | スコープ追従 (Project Scope Follow)                      | `k3/project-scope-follow` / `project-scope-follow.patch`                       | なし                                                                                                  |
| 3   | `command-detail-panel`            | 右詳細パネル (Command Detail Panel)                      | `k3/command-detail-panel` / `command-detail-panel.patch`                       | `command-spotlight`                                                                                   |
| 4   | `sidebar-inbox`                   | サイドバー受信箱 (Sidebar Inbox)                         | `k3/sidebar-inbox` / `sidebar-inbox.patch`                                     | なし                                                                                                  |
| 5   | `sidebar-inbox-default-collapsed` | 受信箱の初期折りたたみ (Default Collapsed)               | `k3/sidebar-inbox-default-collapsed` / `sidebar-inbox-default-collapsed.patch` | `sidebar-inbox`                                                                                       |
| 6   | `skill-content-panel`             | スキル SKILL.md 右パネル表示と j/k 移動                  | `k3/skill-content-panel-sync` / `skill-content-panel.patch`                    | `command-spotlight`, `command-detail-panel`                                                           |
| 7   | `sidebar-unified-shelves`         | Inbox / Working / Settled 統合シェルフ                   | `k3/v0.1.16` (#10) / `sidebar-unified-shelves.patch`                           | `sidebar-inbox`, `sidebar-inbox-default-collapsed`                                                    |
| 8   | `strict-section-collapse`         | 折りたたみセクションの厳格非表示                         | `k3/strict-section-collapse` (#8) / `strict-section-collapse.patch`            | `sidebar-inbox`, `sidebar-inbox-default-collapsed`, `sidebar-unified-shelves`                         |
| 9   | `project-last-thread`             | 単一プロジェクト切替の前回チャット復帰                   | `k3/project-last-thread` (#6) / `project-last-thread.patch`                    | なし                                                                                                  |
| 10  | `sidebar-scope-header`            | サイドバープロジェクトスコープヘッダーと枠線クリップ修正 | `k3/v0.1.16` (#11) / `sidebar-scope-header.patch`                              | `sidebar-inbox`, `sidebar-inbox-default-collapsed`, `sidebar-unified-shelves`                         |
| 11  | `sidebar-scoped-empty-state`      | 受信箱シェルフ有効時の冗長な空状態非表示                 | `k3/v0.1.16` (#12) / `sidebar-scoped-empty-state.patch`                        | `sidebar-inbox`, `sidebar-inbox-default-collapsed`, `sidebar-unified-shelves`, `sidebar-scope-header` |
| 12  | `sidebar-empty-inbox-align`       | 空の受信箱ラベルとシェルフ見出しの左揃え                 | `k3/v0.1.16` (#13) / `sidebar-empty-inbox-align.patch`                         | `sidebar-inbox`, `sidebar-inbox-default-collapsed`, `sidebar-unified-shelves`, `sidebar-scope-header` |
| 13  | `spotlight-jk-window-nav`         | スポットライト j/k ウィンドウレベル移動継続              | `k3/v0.1.16` (#9) / `spotlight-jk-window-nav.patch`                            | `command-spotlight`, `command-detail-panel`, `skill-content-panel`                                    |
| 14  | `thread-link-panel`               | 子セッションリンクの右パネルタブ展開                     | `k3/thread-link-panel` (#14) / `thread-link-panel.patch`                       | なし                                                                                                  |

- 既存ブランチや公式履歴の書き換えは一切行いません。検証はすべて OS 一時領域の分離ワークツリー (`git worktree add --detach`) で行い、終了時に自動削除します。
- `packages/client-runtime/**` を変更する機能（`strict-section-collapse` 等）が含まれる場合、組合せ検証の `effect-tsgo vp check` に `packages/client-runtime` も自動で含めます。

## `k3 sync` の使い方（既定で厳格モード `--strict`）

### 1. 管理機能一覧の確認

```sh
# 既定 (features.json / v0.1.16) の 14 機能一覧
./scripts/k3/k3 features

# v0.1.18 互換パッチ構成の一覧
./scripts/k3/k3 features --base v0.1.18
```

### 2. 事前確認 (`--dry-run`)

一時ワークツリーや成果物を作らず、公式起点の解決・固定 SHA / パッチ SHA-256・対象差分境界のみ確認します。

```sh
./scripts/k3/k3 sync --base v0.1.18 --dry-run
./scripts/k3/k3 sync --base v0.1.16 --dry-run
```

### 3. 手動同期（既定は厳格モード: 1 機能でも失敗・保留なら即失敗・成果物未変更）

公式タグ／コミット SHA、またはインストール済みアプリの `app.asar` から正確な起点 (`t3codeCommitHash`) を読み取って同期します（`--from-app` / `--from-asar` は読取専用で、インストール済みアプリ・署名・自動更新を一切変更しません）。

```sh
# v0.1.18 向け（targets.json から compat/v0.1.18/manifest.json を自動選択）
./scripts/k3/k3 sync --base v0.1.18

# v0.1.16 向け（features.json の 14 機能を git-commits で同期）
./scripts/k3/k3 sync --base v0.1.16

# インストール済みアプリから正確な起点を読み取る場合（macOS）
./scripts/k3/k3 sync --from-app "/Applications/T3 Code (Beta).app"

# 壊れた機能だけを保留し健全な部分構成の成果物反映を許可する場合（明示オプトイン）
./scripts/k3/k3 sync --base v0.1.18 --allow-partial

# 機能ごとの個別着脱（復旧・撤去）
# 依存元のない末端機能を外す場合（既定の厳格モードのまま実行可能）
./scripts/k3/k3 sync --base v0.1.18 --disable project-last-thread
# 依存機能を持つ機能を外して残りの健全構成だけ残す場合は --allow-partial を併用
./scripts/k3/k3 sync --base v0.1.18 --disable sidebar-inbox --allow-partial
./scripts/k3/k3 sync --base v0.1.18 --features project-last-thread
```

## 結果の見方と厳格ゲート

`k3 sync` は次の状態を明確に区別します。

- **成功 (`passed`, 終了コード 0)**: 全選択機能の適用・混入検査・機能別テスト・組合せテスト・型チェック・本番ビルドがすべて合格し、成果物を原子的に反映済み。
- **全体不合格 (`failed`, 終了コード 1)**: 既定の厳格モード (`--strict`) で 1 機能でも失敗・保留がある、生存機能が 0 件、または組合せテスト・型チェック・ビルドが不合格。**既存の成果物は一切上書きしません。**
- **部分成功 (`partial_success`, 終了コード 0)**: `--allow-partial` を明示指定したときのみ有効。壊れた機能だけを保留 (`failed` / `dependency_held`) にして理由と修正先を表示し、残りの健全な機能組合せが全検証に合格した場合のみ成果物を反映します（なお `k3 recover` は全必須機能が揃った `passed` バンドルのみ受け付けます）。
- **検証不能 (`unverifiable`, 終了コード 2)**: Playwright ブラウザ未導入、`node_modules` 欠如、`--skip-tests` / `--skip-browser-tests` 指定、テスト 0 件実行などにより動作を検証できない状態。**検証不能な構成は成果物へ反映しません。**

## 出力成果物バンドル

成功すると、既定では `<git-common-dir>/k3-sync/latest`（`--out-dir` で変更可）に以下が原子的に出力されます。

- `dist/`: 検証済み `apps/web/dist` 本番ビルド
- `sync-report.json`: 採用機能・保留機能・同期方式・検証結果・適用コマンド一覧
- `combined.patch`: 採用構成の統合パッチ
- `MANIFEST.sha256`: `dist/**`・`sync-report.json`・`combined.patch` の全ファイル SHA-256 マニフェスト
- `proof.json`: ターゲット・公式起点コミット・ツールコミット・`MANIFEST.sha256` の SHA-256・必須機能一覧・ファイル数の整合性証跡

## 署名維持の Custom Frontend 適用 (`./scripts/k3/k3 frontend`)

公式 T3 Code の `app.asar` や macOS コード署名を一切書き換えず、公式の Custom Frontend 機能（`~/.t3/userdata/desktop-settings.json` の `customFrontend.directory`）だけを使って検証済み K3 14 機能入り Web 画面を安全に適用・状態確認・前値ロールバックできます。

### コマンド一覧

```sh
# 1. 事前確認（ファイル変更なし: プロセス確認・公式アプリ版一致・厳格バンドル/proof検証・空き容量確認）
./scripts/k3/k3 frontend --bundle /path/to/verified-bundle --dry-run

# 2. ワンコマンド適用（ユーザー専用永続領域へ版別配置し、desktop-settings.json を原子的に更新）
./scripts/k3/k3 frontend --bundle /path/to/verified-bundle

# 3. 読取専用の状態確認（T3 起動中・版ズレ・設定ドリフト・配置ファイル破損も安全に検知）
./scripts/k3/k3 frontend --status

# 4. 前値へロールバック（適用前の customFrontend 値／未設定状態へ原子的に戻し、他キーは保持）
./scripts/k3/k3 frontend --restore --dry-run
./scripts/k3/k3 frontend --restore
```

- **変更する対象**: `~/.t3/userdata/desktop-settings.json` の `customFrontend` キー、およびユーザー専用永続ストア（既定 `~/.local/share/t3code-k3-frontend/`、`0700`/`0600`・版別 `releases/<id>/dist` と `state.json`）のみ。`customFrontend.directory` には公式 `DesktopCustomFrontend` の契約に合わせてシンボリックリンクではない正規パス（`realpath`）を書き込みます。
- **一切触れない対象**: インストール済み `T3 Code (Beta).app` の `app.asar`・macOS コード署名・公式自動更新・実 DB（`~/.t3` の他データ）・`K3 Code.app` およびその設定・常駐監視。
- **主な安全ゲート（fail-closed）**: T3 Desktop 起動中の適用／戻し拒否、公式 `app.asar` / `Info.plist` と `targets.json` の厳密一致、`strict: true` / `overallStatus: "passed"` / 必須 14 機能網羅 / `proof.json`・`MANIFEST.sha256`・`dist/index.html` の検証、シンボリックリンク・パストラバーサル・ユーザー専用（`0700`）以外のストアの拒否、外部変更検知（`external_modification`）、同時編集（TOCTOU）検知、`state.json` 書込失敗時の `desktop-settings.json` 自動ロールバック検証。

### 次版公式 T3 Code 向けの短い運用手順

1. **クラウド同期 (`k3 sync`)**: 次版公式タグ・コミットに対して `targets.json`／互換パッチを整備し、クラウド上で `./scripts/k3/k3 sync --base vX.Y.Z` を実行して `strict` 合格の配布バンドル（展開済みディレクトリ、または `cloud-inbox` 分割アーカイブ `SHA256SUMS` + `*.tar.gz.part-*`）を生成する。
2. **配布物検証 (`--dry-run`)**: T3 Code を終了した状態で `./scripts/k3/k3 frontend --bundle <配布ディレクトリ> --dry-run` を実行し、インストール済み公式アプリ版との一致・14 機能証跡・整合性ゲートがすべて通ることを確認する。
3. **CLI 適用・状態確認・戻し**:
   - 適用: `./scripts/k3/k3 frontend --bundle <配布ディレクトリ>`（適用後に T3 Code を起動して確認）
   - 状態確認: `./scripts/k3/k3 frontend --status`
   - 戻し: T3 Code を終了して `./scripts/k3/k3 frontend --restore`（公式アプリがさらに新バージョンへ更新された後でも戻せます）

## ワンコマンド復旧 (`./scripts/k3/k3 recover`)

`k3 recover` は検証済みバンドル（展開済みディレクトリ、または `cloud-inbox` の `SHA256SUMS` + 分割 `tar.gz.part-*`）に対して、プリフライト・改ざん検証・初回バックアップ保護・原子的適用・適用後検証・自動ロールバック・K3 Code 連携を一貫実行します。

### 事前確認 (`--dry-run`) と適用

```sh
# 1. 事前確認（ファイル変更なし: プロセス確認・コミット一致・SHA-256/proof検証・署名影響・K3 Code状態を表示）
./scripts/k3/k3 recover \
  --bundle "$(git rev-parse --git-common-dir)/k3-sync/latest" \
  --dry-run

# 2. ワンコマンド適用（T3 Code 終了確認・全プリフライト通過後に適用・適用後検証）
./scripts/k3/k3 recover \
  --bundle "$(git rev-parse --git-common-dir)/k3-sync/latest"

# 3. K3 Code.app も必要に応じて公式 checkout から導入・再導入する場合
./scripts/k3/k3 recover \
  --bundle "$(git rev-parse --git-common-dir)/k3-sync/latest" \
  --k3-code-checkout /path/to/k3-code
```

### 安全なロールバック (`--restore`)

インストール済み `T3 Code (Beta).app` の `app.asar` を初回保存済みの公式バックアップへ安全に復元します。

```sh
./scripts/k3/k3 recover --restore --dry-run
./scripts/k3/k3 recover --restore
```

### プリフライト・macOS 署名影響・K3 Code 連携

- **プリフライト検証（すべて fail-closed）**:
  - 対象 `T3 Code (Beta).app` の実行中プロセス検知（起動中は拒否し安全停止）
  - インストール済み `app.asar` の `t3codeCommitHash` と `targets.json`・バンドルの厳密一致確認
  - `MANIFEST.sha256`（全ファイル一致＋未登録ファイル混入拒否）・`sync-report.json`（`overallStatus: "passed"`, `heldFeatures: []`, 必須 14 機能網羅）・`proof.json` の整合性検証
  - バックアップ先・適用先の空き容量・書き込み権限チェック、および異常時の適用前 SHA-256 への自動ロールバック検証
- **macOS コード署名影響の明示**:
  - `app.asar` を書き換えると公式アプリのコード署名シールが無効化されます（自動更新や一部 OS 権限プロンプトに影響する可能性があります）。`k3 recover` は `--dry-run` / 適用時に現在の署名状態と影響・`--restore` による復元手順・DB 互換性ノートを常に明示出力します。
- **K3 Code (`K3 Code.app`) 連携**:
  - 既定では `/Applications/K3 Code.app` を読取専用で点検します。未導入または `--k3-code-reinstall` 指定時は、`--k3-code-checkout <path>` が信頼済み `Keita-0025/k3-code` リモートであることを検証したうえで `./install.sh` を実行します（`K3 Code` 実行中は再導入を拒否。不要なら `--skip-k3-code`）。

### 低レベルパッチツール (`apply-web-patch.mjs`) での直接操作

従来通り `apply-web-patch.mjs` を直接使うことも可能です。

```sh
node scripts/k3/apply-web-patch.mjs \
  --dist "$(git rev-parse --git-common-dir)/k3-sync/latest/dist" \
  --base-commit <公式起点SHA> \
  --dry-run

node scripts/k3/apply-web-patch.mjs \
  --dist "$(git rev-parse --git-common-dir)/k3-sync/latest/dist" \
  --base-commit <公式起点SHA>

node scripts/k3/apply-web-patch.mjs --restore
```

## 壊れた機能の修正と再実行フロー

1. `k3 sync` の出力または `sync-report.json` の `heldFeatures` で **理由 (`reason`)・対象ファイル (`conflictFiles`)・修正先 (`fixHint`)** を確認する。
2. `git-commits` ターゲット (`v0.1.16`) は該当機能の専用ブランチを新規作業ブランチとして修正・テストし `features.json` の `pinnedSha`（必要なら `baseSha`）を更新する。`compat-patches` ターゲット (`v0.1.18`) は `scripts/k3/compat/v0.1.18/patches/<id>.patch` と `manifest.json` の `patchSha256` を更新する。
3. 同じコマンドで `k3 sync` を再実行し、`overallStatus: passed` を確認してから `./scripts/k3/k3 recover --bundle <outDir>` で反映する。
