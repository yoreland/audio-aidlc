# Audio AI-DLC

**语音 war room 与 spec dashboard 异步交互的可行性 demo。**

一屋子人开会讨论需求，AI 语音代理充当主持人引导讨论；讨论产出的规格文档由另一个模型在后台异步生成，实时投到墙上的看板上；人在看板上批准或驳回，主持人据此决定下一步。整套流程遵循 AI-DLC（AI-Driven Development Life Cycle）的 Inception 阶段。

这个仓库回答的是**这件事能不能成**，不是一个可用的产品。八轮验证脚本 + 一个可运行的子代理服务 + 一份实测结论，用来支撑架构决策。

## 结论先说

能成，但必须是三层分工，缺一层就垮：

```
                 人类讨论（war room）
                         │
                         ▼
     ┌──────────────────────────────────────┐
     │  Nova 2 Sonic                        │  对话引导 / 阶段推进 / 工具编排
     │  amazon.nova-2-sonic-v1:0            │  ← 强项在这里
     └──────────────────┬───────────────────┘
                        │ Tool Use，下单即返回 task_id
                        ▼
     ┌──────────────────────────────────────┐
     │  spec-writer 子代理 (FastAPI)         │  异步接单，后台线程生成
     │      └─► Claude Sonnet 4.6           │  深度分析 / 结构化文档
     └──────────────────┬───────────────────┘
                        │ WebSocket 推送
                        ▼
     ┌──────────────────────────────────────┐
     │  spec dashboard                      │  实时进度 / 文档预览 / 人类审批
     └──────────────────┬───────────────────┘
                        │ approval_status
                        └──────────► 回到编排器
```

三个关键实测结论：

1. **语音模型产不出合格文档。** 同一场景下纯 Nova Sonic 生成的应用设计文档是 3 行空白，换 Claude 生成是 326 行完整设计。语音模型擅长对话编排，不擅长结构化写作。
2. **同步调用会让对话僵住。** 一份需求规格要 60 秒以上，主持人不能说完"我整理一下"就沉默一分钟。所以必须异步分发 + 看板回传进度。
3. **中文只有 Nova 2 Sonic 支持。** v1 完全无法识别中文。

完整数据和逐步结论见 [`docs/research/findings.md`](docs/research/findings.md)。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| `demo/` | step1–step8 验证脚本，Nova Sonic 双向流客户端 |
| `sub-agents/spec-writer/` | 文档生成子代理：FastAPI 服务 + 实时看板 |
| `docs/research/findings.md` | 八轮验证的汇总结论 |
| `docs/research/step*-results/` | 各步骤的原始产出（会话日志、生成的文档、审计轨迹） |
| `docs/research/step7-architecture.md` | 异步分发的架构与时序设计 |
| `docs/research/step8-dashboard.md` | 看板的 WebSocket 事件协议 |

## 前置条件

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| AWS 凭证 | IAM 角色或 access key（SigV4） | Nova Sonic 的 `invoke-with-bidirectional-stream` **不支持** Bedrock API Key |
| Bedrock 模型 | `amazon.nova-2-sonic-v1:0`、`us.anthropic.claude-sonnet-4-6` | 均需在 `us-east-1` 开通 |
| Node.js | 18+ | 跑 `demo/` |
| Python | 3.10 | 跑 `sub-agents/spec-writer/` |
| AWS CLI | 已配置 | step1–3 用 Polly 合成测试音频 |

## 跑起来

### 1. 看板和子代理

```bash
cd sub-agents/spec-writer
./start.sh                       # 选 Python 3.10、装依赖、监听 127.0.0.1:8080
```

打开 <http://localhost:8080/dashboard/>。不用起编排器也能单独试一个文档生成任务：

```bash
curl -X POST http://localhost:8080/tasks \
  -H "Content-Type: application/json" \
  -d '{"doc_type":"requirements_spec","context":"给一个 3 人客服团队做的回访记录小工具"}'
```

`doc_type` 可选 `requirements_spec` / `user_stories` / `app_design`。任务卡片立刻出现在看板上，约 60 秒后可点「查看文档」。

### 2. 完整的异步闭环（step8）

这是最接近目标形态的一步：并发分发多个文档任务 + 人类审批闭环。

```bash
# 终端 1
cd sub-agents/spec-writer && ./start.sh

# 终端 2
cd demo && npm install && npm run step8
```

**把看板开着。** 编排器推进到阶段边界时会停下来轮询 `approval_status`，你需要在任务卡片上点「批准」它才会继续。

注意语音输入这一环是模拟的：step4 之后的脚本用 `interactive:true` 文本输入 + 静音音频背景驱动 Nova Sonic，对话内容是脚本里预设的中小企业 CRM 场景，不是真实麦克风。

### 3. 逐步验证脚本

| 命令 | 验证什么 | 依赖 |
| --- | --- | --- |
| `npm run generate-audio` | 用 Polly 生成 PCM 测试音频 | step1–3 的前置 |
| `npm run step1` | 单轮音频输入，音频 + 文本双输出 | 需先 generate-audio |
| `npm run step1-cn` | 中文语音支持 | 同上 |
| `npm run step2` | 多轮对话 + 渐进式会议纪要 | 同上 |
| `npm run step3` | 多人会议的发言人归属 | 同上 |
| `npm run step4` | 文本输入 + Tool Use | — |
| `npm run step5` | 独立跑完 AI-DLC 五阶段 | — |
| `npm run step6` | 混合架构（同步调 Claude） | — |
| `npm run step7` | 异步分发给子代理 | 需先起子代理 |
| `npm run step8` | 并发分发 + 人类审批 | 需先起子代理 + 开看板 |

产出写到 `demo/output/`（已 gitignore），重要结论归档进 `docs/research/`。

## spec-writer 端点速查

完整 API 文档、环境变量和排障见 [`sub-agents/spec-writer/README.md`](sub-agents/spec-writer/README.md)。

| 端点 | 用途 |
| --- | --- |
| `GET /health` | 健康检查，不需认证 |
| `POST /tasks` | 下单生成文档，立即返回 `task_id` |
| `GET /tasks/{id}` | 查状态和完整文档 |
| `GET /tasks` | 看板用的任务摘要列表 |
| `POST /tasks/{id}/approve` `reject` | 人类审批 |
| `POST /tasks/{id}/regenerate` | 带驳回意见重新生成 |
| `POST /events` | 编排器上报阶段变更等工作流事件 |
| `WebSocket /ws` | 连上先收 `snapshot`，之后收增量事件 |
| `GET /dashboard/` | 静态看板 |

默认只监听 `127.0.0.1`。要暴露到非 loopback 地址，必须同时设 `SPEC_WRITER_DASHBOARD_TOKEN`，浏览器访问还要把来源加进 `SPEC_WRITER_ALLOWED_ORIGINS`——WebSocket 握手不受同源策略保护，服务端自己校验 `Origin`。

## 测试

```bash
# 子代理单元测试（Claude 被 stub，不会真的调 Bedrock）
cd sub-agents/spec-writer
export PYENV_VERSION=3.10.20
pip install -r requirements-dev.txt
python -m pytest tests/ -v

# 编排器类型检查
cd demo && npx tsc --noEmit
```

## 这个 demo 没做的事

- **Push-to-Talk Web UI**：浏览器麦克风采集、重采样到 16kHz PCM、音频回放，全都没做。这是从 demo 到可用产品最大的一块。因为 Nova Sonic 的双向流必须 SigV4 签名，浏览器不能直连，服务端必须做代理。
- **真实多人抢话**：发言人归属只用预录音频验证过。
- **状态持久化**：`task_store` 写本地文件系统，进程重启丢历史，也无法多实例部署。
- **延迟预算**：语音往返 + 工具调用 + 文档生成的端到端延迟没有系统测量。
- **生产部署**：本仓库只面向本地验证。看板令牌是共享 bearer secret，传输是明文 HTTP。
