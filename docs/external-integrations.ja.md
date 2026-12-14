# 外部連携

[English](./external-integrations.md) | [日本語](./external-integrations.ja.md) | [简体中文](./external-integrations.zh-CN.md)

コミュニティが公開する TAKT 連携を紹介します。GitHub・GitLab 連携の設定は[設定ガイド](./configuration.ja.md)と[CI/CD 連携](./ci-cd.ja.md)を参照してください。

各連携はコミュニティが管理しています。利用前に各プロジェクトのライセンス、依存関係、セキュリティを確認してください。

連携を追加する場合は、1行の説明と公開リポジトリへのリンクを添えて PR を提出してください。

## 開発手法のキット

特定の開発手法を TAKT で使うためのワークフロー、ファセット、実行スクリプトです。

| 統合 | 説明 |
|-----|------|
| [j5ik2o/takt-sdd](https://github.com/j5ik2o/takt-sdd) | 要件定義から実装・検証までの workflow と facet を提供する SDD キット。Claude と Codex に対応し、`npm install -g takt-sdd` で導入できます。 |

## 監査ログ / レシート署名

| 統合 | 説明 |
|-----|------|
| [ScopeBlind/examples/takt-workflow-receipts](https://github.com/ScopeBlind/examples/tree/main/takt-workflow-receipts) | Ed25519 署名レシートと Cedar によるポリシー検証を追加します。config の `workflow_mcp_servers` でトランスポートを許可したうえで、step の `mcp_servers` に MCP サーバーを宣言して使います。レシートは TAKT の NDJSON ログとともに生成され、オフラインで検証できます。TAKT コアの変更は不要です。 |

## ナレッジサーバー（AI_Knowledge）

| 連携 | 説明 |
|------|------|
| AI_Knowledge 共有サーバー | MCP で提供する共有ナレッジ（`search_knowledge`、`propose_knowledge`、`review_knowledge`、`deprecate_knowledge`）。`KNOWLEDGE_TOKEN` を設定した共有モードで起動し、TAKT 側で `takt knowledge setup --url <url> --token-env <ENV>` を実行して有効化します。認証なしのローカル単独サーバー（`git-knowledge serve`）でも使えます。ループバックの URL なら `--token-env` を省略します。共有モードへは `serve --shared` と、利用者ごとに `token issue` で発行したトークンで移ります。トークンは各利用者が自分の環境変数に入れます（変数を export したシェルからデーモンを起動し、トークンを会話やログに貼らない）。TAKT は run 開始時に自動検索し（fail-open、結果は `knowledge-search.json` に記録）、`.takt/runtime.yaml` に http 型 MCP サーバーとして登録するため、agent が保存や deprecated 化を直接行えます。TAKT は `search_knowledge`、`propose_knowledge`、`deprecate_knowledge` を agent に自動で許可します（`edit: false` の step も含みます。`strict-readonly` の agent と report / status フェーズでは `search_knowledge` のみ。`review_knowledge` は許可しません）。そのため `.claude/settings.json` の許可ルールは不要です。provider ごとの対応は[設定 > ツールの自動許可](./configuration.ja.md#ツールの自動許可)の表を参照してください。`knowledge.capture.enabled: true`（既定は無効。成功した run ごとに AI 呼び出しが 1 回増える）にすると、完了後に run のレポートを読み、新しい知見を最大 3 件 `propose_knowledge` で保存します（fail-open、結果は `knowledge-capture.json` に記録）。まず小さな repo で試してください（[設定 > Knowledge capture](./configuration.ja.md#knowledge-captureknowledgecapture)）。詳細は[設定 > Knowledge 自動検索](./configuration.ja.md#knowledge-自動検索knowledge)を参照してください。 |

## run の監視

| 統合 | 説明 |
|-----|------|
| [kanae-chaika/takt-dashboard](https://github.com/kanae-chaika/takt-dashboard) | CLI で起動した run を、複数のリポジトリと worktree にまたがって見張る、読み取り専用のローカル Web ダッシュボード。タイムライン、judge の結果、provider の切替、レポートを表示します。依存パッケージはなく、`npm install -g takt-dashboard` で導入できます。 |

## Runtime MCP と legacy workflow `mcp_servers` の関係

TAKT には2つの MCP 設定モードがあります。

- **legacy workflow モード**: step ごとに `mcp_servers` で MCP サーバーを宣言し、config の `workflow_mcp_servers` ポリシーで許可します。上記のコミュニティ連携が使う方式です。
- **runtime MCP モード**: MCP サーバーを `runtime.yaml` の `mcp` セクション（`servers`, `defaults`, `targets`）で定義し、割り当てます。`mcp` セクションだけが有効な場合、provider と model は引き続き `config.yaml` の設定に従います。

2つのモードは混在できません。`runtime.yaml` の有効な `mcp` セクションと、workflow の `mcp_servers` 宣言または `workflow_mcp_servers` ポリシーを併用すると、TAKT はエージェントの実行前にエラーで停止します。エラーには該当する workflow・step と移行先が表示されます。

- config の `workflow_mcp_servers` はトランスポートの許可ポリシーです。その値を runtime の割り当てに直接コピーすることはできません。移行時に旧ポリシーを取り除きます。
- step の `mcp_servers` にあるサーバー定義を `mcp.servers` へ移し、サーバー名を `mcp.targets.steps` へ手動で割り当てます。

runtime MCP モードでは、MCP サーバーの command、URL、header、env を `runtime.yaml` の `mcp` セクションで定義します。workflow からは指定できません。スキーマ、使用するサーバーの決まり方、provider ごとに対応するトランスポート、移行の詳細は [Configuration > Runtime MCP 設定](./configuration.ja.md#runtimeyaml-の-runtime-mcp-設定) を参照してください。
