# 简体、繁体与英文接入

本说明对应本次简繁体适配源码，不能用 npm 上的旧版本号代替实际合并后的提交。支持 `en`、`zh-Hans`、`zh-Hant`，并保留旧 `zh`。语言代码大小写必须与页面目录、导航文件及 PageDoc.lang 一致；本功能不会翻译正文或自动迁移旧目录。

## 内容和请求契约

产品手册需要 `pages/en`、`pages/zh-Hans`、`pages/zh-Hant` 及对应 `navigation/<lang>.json`；API 文档可只配置 `en`、`zh-Hans`。新语言目录会被读取、索引及监测更新，仅索引配置中已启用语言的 `published` 页面；页面要求审批时，还必须有非空 `review.approvedAt`（与 Reader 相同，不额外要求 reviewedBy）。关闭语言后即使磁盘仍保留旧目录，也不会继续暴露内容。运行中修改语言配置会触发索引重建；配置损坏时不扩大到全部语言；同一运行实例曾读取到配置后，配置文件被删除会清空公开索引；曾读取到显式语言列表后，该字段丢失也会清空索引，后续页面事件不能恢复已关闭的语言，直到配置恢复再按启用语言重建。始终无配置或从未声明语言列表的旧项目仍保留兼容行为；部署时必须保留正确的项目配置文件。相同页面 ID 可以分别存在于各语言，引用 URL 保留来源页的语言及 slug。

Reader 应在 `/v1/ask` 或 `/v1/ask/stream` 的请求中提供当前页面语言：

```json
{
  "question": "錢包的每日轉帳限額如何設定？",
  "context": { "current_page_id": "wallet", "lang": "zh-Hant" }
}
```

`context.lang` 是可选字段。旧调用未传时，仍按已选范围与问题文本识别旧 `zh` / `en`，不会擅自改写原行为。新页面必须传明确语言，避免简繁体共用 pageId 时依赖文本猜测。`scope_id` 为 `nav:zh-Hant.json:0` 等形式时，范围可直接决定语言；若同时提供的 `context.lang` 与范围语言不同，返回 `invalid_language`，不扩大检索范围。选择澄清选项后可只传该选项的 scope_id。

JSON 接口对非法语言返回 HTTP 400。流式接口沿用既有 SSE 协议，通过 result 事件返回错误（HTTP 200），调用方必须检查 result.type，不能只看 HTTP 状态。

MCP `search` / `ask` 新增可选 `lang`；`search` 在结果数量截断前优先返回明确指定语言的命中，其他语言保留为回退，未传语言时保留原排序。`fetch_page` 应传搜索结果返回的 `lang`，以获取对应译文。Agent 模式也保留该语言提示。同语言材料不足时仍允许跨语言来源回退，引用保留真实来源语言及 URL，不能把原文伪装成已翻译页面。

## 发布与接入

1. 本次推荐采用包含修复的固定 Ask 源码 SHA，使用仓库约定的 pnpm 9 执行 `corepack pnpm install --frozen-lockfile`，再 `corepack pnpm build` 生成构建产物，并按现有容器构建与部署流程制作镜像；同时接入已补传 context.lang 的 AnyDocs Reader。这样使用本次验证的锁文件与安全依赖 overrides。旧部署不会因为仓库合并自动更新，不能仅修改 Reader 中的语言列表就认为 Ask 已升级。

   本次没有发布 Ask npm 包，也没有进行 Ask npm 消费方安装与审计。消费方不会继承此仓库的 pnpm overrides，因此仓库依赖审计为 0 不能用来证明未来 npm 安装依赖图也为 0；如团队选择 npm 分发，需另行准备新版本、全新目录安装及消费方审计后交付。
2. Reader 与 Ask 使用同一份已验收文档源码提交。分别记录文档、AnyDocs、AnyDocs Ask 的完整 SHA 以及部署镜像 digest。备份既有 Ask 状态目录，沿用团队现有凭据和模型配置。
3. Ask 启动时会执行 fullReindex；部署新服务后等 `/v1/health` 返回就绪，并在 Console 核对三语页面及 chunk 数量。数据库语言字段已经是 TEXT，本次不需要表结构迁移；索引内容必须重建。
4. 如需手动重建，先停止指向同一状态目录的 Ask 实例，使用同一工作区执行 `corepack pnpm dev reindex /absolute/path/to/docs --workspace /absolute/path/to/existing-workspace`，完成后按原部署流程启动。不要另建错误的工作区后误以为线上索引已更新，也不要把源文档目录当成运行状态目录。
5. 在实际环境分别从简体、繁体、英文页面提问，核对回答书写形式、引用语言与可打开的引用链接；再检查英文问题配繁体页面、跨语言澄清选项、缺译文回退、流式响应及 MCP fetch_page。测试和生产均需确认实际文档源已更新。

## 验证边界

本地自动化使用真实文件、SQLite、索引和 HTTP/MCP 接口，以及 mock embedding / mock LLM；它能验证语言选择、数据隔离、协议与引用地址，但不能代替真实模型输出质量、生产部署、模型资源或鉴权联调。真实问答需要团队现有 LLM 配置和模型缓存；不需要向代码仓库提交凭据。


## 本次本地验证记录

2026-12-07，基于主分支 `644f68f2b6dd8bb862efc272a48807eb7bbd9710` 的本次源码与最终锁文件；Node 24.14.1、pnpm 9.0.0。以下均为本地结果，不表示 GitHub 合并、npm 发布或业务部署已经完成。

| 检查 | 结果 |
| --- | --- |
| `corepack pnpm test` | 1,072 项：1,026 通过、46 项既有跳过、0 失败 |
| 新增三语与公开范围回归 | 16 / 16 通过，包含同 pageId 译文、英文问题配繁体页面、JSON/SSE/MCP、Agent 引用、跨语言回退、审批门槛、禁用语言与配置删除/恢复 |
| `corepack pnpm typecheck` | 通过 |
| `corepack pnpm typecheck:eval` | 通过，与 CI 评测脚本类型检查相同 |
| `corepack pnpm build` | 通过，保留第三方模块的非阻断 use-client 打包提示 |
| 全量依赖与生产依赖审计 | 两次均为 0 项已知告警，所有严重级别为 0 |
| `git diff --check` | 通过 |

依赖安全收尾包含 Zod 3 → 4、`@hono/node-server` 1 → 2；完整测试覆盖了 HTTP、Console、MCP、Agent schema 使用，类型检查和构建均通过。另验证 sharp PNG 生成/读取、ONNX Tensor 创建及 transformers 模块导入；这不代表已运行真实 BGE 模型或生产 LLM。本地问答测试使用 mock embedding / mock LLM，真实模型的三语回答质量、鉴权、部署与生产引用跳转仍按上方接入步骤验收。

详细日志位于本地 `.tmp/multilang-20261207/`：`test.log`、`multilang-test.log`、`typecheck.log`、`typecheck-eval.log`、`build.log`、`audit-after-full.json`、`audit-after-production.json`。新增索引隔离缺陷的修复前失败证据为 `boundary-before.log` 和 `config-unlink-before.log`。


## 2026-12-09 合并前补充修复与验证

在 12 月 7 日版本上补齐两项边界：同一运行实例观察到显式 `languages` 后，字段缺失、非法值或空列表不会退回全语言公开；MCP `search` 在截断前优先明确指定的语言，保留其他语言回退、组内排序、范围校验及未传语言的原排序。README 的 `context.lang` 请求/响应示例与 SSE 事件说明已对齐实现，并区分源码构建产物和容器镜像构建。

新增 12 项回归：5 项配置隔离、7 项真实 MCP 请求。修复前已复现 4 项配置隔离失败和简/繁体搜索 2 项失败，修复后均通过。最终完整测试 1,084 项：1,038 通过、46 项既有跳过、0 失败；类型检查、评测脚本类型检查、构建及差异检查通过。工具链为 Node 24.14.1、pnpm 9.0.0。

本日全量/生产依赖审计均为 0 已知告警，本次补丁未改变依赖及锁文件。配置保护仍限定当前运行实例，真实模型和生产环境仍需按接入步骤验收；这些本地结果不代表 GitHub CI 已运行、PR 已合并或服务已部署。
