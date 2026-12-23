# K3 機能別同期・パッチ運用ガイド (`scripts/k3`)

公式 T3 Code の更新後も、K3 独自機能を**機能単位で個別に復旧・撤去**できるようにするための手動管理ツールです。
自動常駐プロセスやバックグラウンド監視は一切ありません。必要なときに手動で実行します。

## 管理対象の機能 (`scripts/k3/features.json`)

各機能は専用ブランチ・固定 SHA・許可差分範囲 (`allowedPaths`)・動作テスト (`tests`)・修正先 (`fixHint`) をマニフェストで固定管理します。

| 機能 ID                           | 内容                                       | 参照ブランチ                         | 依存機能                                                                      |
| --------------------------------- | ------------------------------------------ | ------------------------------------ | ----------------------------------------------------------------------------- |
| `command-spotlight`               | コマンド検索 (Command Spotlight)           | `k3/command-spotlight`               | なし                                                                          |
| `project-scope-follow`            | スコープ追従 (Project Scope Follow)        | `k3/project-scope-follow`            | なし                                                                          |
| `command-detail-panel`            | 右詳細パネル (Command Detail Panel)        | `k3/command-detail-panel`            | `command-spotlight`                                                           |
| `sidebar-inbox`                   | サイドバー受信箱 (Sidebar Inbox)           | `k3/sidebar-inbox`                   | なし                                                                          |
| `sidebar-inbox-default-collapsed` | 受信箱の初期折りたたみ (Default Collapsed) | `k3/sidebar-inbox-default-collapsed` | `sidebar-inbox`                                                               |
| `skill-content-panel`             | スキル SKILL.md 右パネル表示と j/k 移動    | `k3/skill-content-panel-sync`        | `command-spotlight`, `command-detail-panel`                                   |
| `sidebar-unified-shelves`         | Inbox / Working / Settled 統合シェルフ     | `k3/v0.1.16`                         | `sidebar-inbox`, `sidebar-inbox-default-collapsed`                            |
| `strict-section-collapse`         | 折りたたみセクションの厳格非表示           | `k3/strict-section-collapse`         | `sidebar-inbox`, `sidebar-inbox-default-collapsed`, `sidebar-unified-shelves` |
| `project-last-thread`             | 単一プロジェクト切替の前回チャット復帰     | `k3/project-last-thread`             | なし                                                                          |
| `thread-link-panel`               | 子セッションリンクの右パネルタブ展開       | `k3/thread-link-panel`               | なし                                                                          |

- 履歴が積み上がった既存ブランチ (`k3/command-detail-panel`, `k3/sidebar-inbox`, 後続の統合コミット群) は `baseSha..pinnedSha` の対象範囲だけを切り出し、さらに未選択機能の混入検査と分離適用（de-stack）を行うことで、不要機能の混入を防ぎます。
- 既存ブランチや公式履歴の書き換えは一切行いません。検証はすべて OS 一時領域の分離ワークツリー (`git worktree add --detach`) で行い、終了時に自動削除します。

## 基本の使い方

### 1. 管理機能一覧の確認

```sh
./scripts/k3/k3 features
```

### 2. 事前確認 (`--dry-run`)

一時ワークツリーや成果物を作らず、公式起点の解決・固定 SHA・対象差分境界のみ確認します。

```sh
./scripts/k3/k3 sync --base v0.1.16 --dry-run
```

### 3. 手動同期（全機能・公式起点指定）

公式タグ／コミット SHA、またはインストール済みアプリの `app.asar` から正確な起点 (`t3codeCommitHash`) を読み取って同期します（`--from-app` / `--from-asar` は読取専用で、インストール済みアプリ・署名・自動更新を一切変更しません）。

```sh
# タグやコミットSHAを直接指定
./scripts/k3/k3 sync --base v0.1.16

# インストール済みアプリから正確な起点を読み取る場合（macOS）
./scripts/k3/k3 sync --from-app "/Applications/T3 Code (Beta).app"

# リモートの最新タグを取得してから実行する場合
./scripts/k3/k3 sync --fetch --base v0.1.17
```

### 4. 機能ごとの個別着脱（復旧・撤去）

```sh
# 特定の機能だけ外してビルド（例: sidebar-inbox を撤去）
./scripts/k3/k3 sync --base v0.1.16 --disable sidebar-inbox

# 特定の機能だけを有効にしてビルド（例: project-last-thread 単体）
./scripts/k3/k3 sync --base v0.1.16 --features project-last-thread

# 1機能でも失敗・保留があれば全体を不合格にする厳格モード
./scripts/k3/k3 sync --base v0.1.16 --strict
```

## 結果の見方と保留・検証不能の扱い

`k3 sync` は次の状態を明確に区別します。

- **成功 (`passed`, 終了コード 0)**: 全選択機能の適用・混入検査・機能別テスト・組合せテスト・型チェック・本番ビルドがすべて合格し、成果物を反映済み。
- **部分成功 (`partial_success`, 終了コード 0)**: 壊れた機能だけを**保留 (`failed` / `dependency_held`)** にして理由と修正先を表示し、残りの健全な機能組合せが全テスト・型チェック・ビルドに合格したため、その検証済み構成を成果物へ反映済み（`--strict` 指定時は反映せず終了コード 1）。
- **全体不合格 (`failed`, 終了コード 1)**: 生存機能が 0 件、または組合せテスト・型チェック・ビルドが不合格。**既存の成果物は一切上書きしません。**
- **検証不能 (`unverifiable`, 終了コード 2)**: Playwright ブラウザ未導入、`node_modules` 欠如、`--skip-tests` / `--skip-browser-tests` 指定、テスト 0 件実行などにより動作を検証できない状態。失敗とは明確に区別し、**検証不能な構成は成果物へ反映しません。**

## 成果物を既存パッチツールで適用・復旧する

成功すると、既定では `<git-common-dir>/k3-sync/latest`（`--out-dir` で変更可）に以下が原子的に出力されます。

- `dist/`: 検証済み `apps/web/dist` 本番ビルド
- `sync-report.json`: 採用機能・保留機能・理由・修正先・検証結果・適用コマンド一覧
- `combined.patch`: 採用構成の統合パッチ

### 既存パッチ手順での適用（事前確認 → 適用）

```sh
# 1. まず dry-run で適用計画とコミット一致を確認
node scripts/k3/apply-web-patch.mjs \
  --dist "$(git rev-parse --git-common-dir)/k3-sync/latest/dist" \
  --base-commit <公式起点SHA> \
  --dry-run

# 2. 問題なければ適用（元 app.asar は初回バックアップ保護）
node scripts/k3/apply-web-patch.mjs \
  --dist "$(git rev-parse --git-common-dir)/k3-sync/latest/dist" \
  --base-commit <公式起点SHA>
```

### 復旧（ロールバック）

インストール済みアプリを元の公式 `app.asar` に戻す場合:

```sh
node scripts/k3/apply-web-patch.mjs --restore --dry-run
node scripts/k3/apply-web-patch.mjs --restore
```

## 壊れた機能の修正と再実行フロー

1. `k3 sync` の出力または `sync-report.json` の `heldFeatures` で **理由 (`reason`)・対象ファイル (`conflictFiles`)・修正先 (`fixHint`)** を確認する。
2. 該当機能の専用ブランチ（例: `k3/sidebar-inbox`）を新しい作業ブランチとして切って修正・テストし、新しいコミット SHA を確定させる（既存の公式・公開履歴は書き換えない）。
3. `scripts/k3/features.json` の該当機能の `pinnedSha`（必要なら `baseSha`）を更新する（一時確認なら `--use-branch-head <feature-id>` も利用可能）。
4. 同じコマンドで `k3 sync` を再実行し、`overallStatus: passed` を確認してから `apply-web-patch.mjs` で反映する。
