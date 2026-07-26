# Audio AI-DLC

用语音驱动 AI-DLC（AI-Driven Development Life Cycle）Inception 阶段的探索性项目。AI 语音代理充当会议主持人，引导人类参与者完成需求分析、用户故事、工作流规划和应用设计，同时把产出实时投到大屏看板上。核心理念是 **AI 提议，人类决策**，但交互载体是语音而不是文本。

当前仓库处于**能力验证阶段**：`demo/` 里 8 个递进的脚本逐步验证了语音模型的边界，`sub-agents/spec-writer/` 是从验证中沉淀出的第一个可部署服务。设计取舍和实测数据都在 [`docs/research/`](docs/research/)。

## 架构现状

验证结论是纯语音模型能把对话和工具编排做好，但产不出符合 AI-DLC 质量要求的结构化文档，因此采用**混合架构**：

```
人类语音/文本
      │
      ▼
Nova 2 Sonic (amazon.nova-2-sonic-v1:0)     ← 对话引导 + 阶段推进 + 工具编排
      │  Tool Use
      ▼
spec-writer 子代理 (FastAPI, Python)          ← 异步接单，不阻塞语音流
      │
      ├──► Claude Sonnet 4.6 (Bedrock)        ← 深度分析 + 结构化文档生成
      │
      └──► WebSocket /ws ──► 实时看板         ← 大屏显示 + 人类审批
```

关键点是 spec-writer 用 HTTP 异步接单：语音编排器 `POST /tasks` 后立刻拿到 `task_id` 继续对话，文档在后台线程里生成，人类在看板上批准或驳回。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| `demo/` | TypeScript 验证脚本 step1–step8，Nova Sonic 双向流客户端 |
| `sub-agents/spec-writer/` | 文档生成子代理：FastAPI 服务 + 实时看板 + 部署脚本 |
| `docs/research/` | 研究总结、架构设计、各步骤实测产出 |
| `.agents/tasks/` | Kiro 自动化开发过程留下的任务与评审记录（非运行时代码） |

## 前置条件

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| AWS 凭证 | IAM 角色或 access key（SigV4） | Nova Sonic 的 `invoke-with-bidirectional-stream` **不支持** Bedrock API Key，必须用 SigV4 |
| Bedrock 模型 | `amazon.nova-2-sonic-v1:0`、`us.anthropic.claude-sonnet-4-6` | 都需在 `us-east-1` 开通 |
| Node.js | 18+（22 上验证过） | 跑 `demo/` |
| Python | 3.10（AgentCore 要求） | 跑 `sub-agents/spec-writer/` |
| AWS CLI | 已配置 | `npm run generate-audio` 用 Polly 合成测试音频 |

Nova Sonic v1 不支持中文，必须用 Nova 2 Sonic——这是 step1 的中文测试实测出来的。

## 快速开始

### 1. 起子代理和看板

```bash
cd sub-agents/spec-writer
./start.sh                       # 自动选 Python 3.10、装依赖、启动服务
```

打开 <http://localhost:8080/dashboard/>（根路径会重定向过去）。看板是零构建的静态页面，连上 `/ws` 后显示阶段时间线、任务卡片、文档预览和事件日志。

单独试一个文档生成任务，不用起语音编排器：

```bash
curl -X POST http://localhost:8080/tasks \
  -H "Content-Type: application/json" \
  -d '{"doc_type":"requirements_spec","context":"给一个 3 人客服团队做的回访记录小工具"}'
```

`doc_type` 可选 `requirements_spec` / `user_stories` / `app_design`。任务卡片会实时出现在看板上，约 60 秒后可以点「查看文档」。

### 2. 跑语音编排 demo

```bash
cd demo
npm install
npm run generate-audio           # 用 Polly 生成 PCM 16bit/16kHz/mono 测试音频
npm run step1                    # 或 step2 ... step8
```

step7 和 step8 需要子代理在 `localhost:8080` 上先跑起来（见上一节）。

## Demo 步骤总览

每一步都是独立可跑的脚本，验证一个具体问题。产出写到 `demo/output/`（已 gitignore），重要结论归档到 `docs/research/`。

| 命令 | 验证什么 | 结论 / 依赖 |
| --- | --- | --- |
| `npm run step1` | 单轮音频输入，能否同时输出音频 + 文本 transcript | 可以；需先 `generate-audio` |
| `npm run step1-cn` | 中文语音支持 | v1 不支持中文，Nova 2 Sonic 完美支持 |
| `npm run step2` | 多轮对话 + 渐进式生成会议纪要 | 可以；发现 v1 需约 2 秒静音才判定说话结束 |
| `npm run step3` | 多人会议的说话人归属 | 可以；Alice/Bob 归属正确 |
| `npm run step4` | 纯文本输入（`interactive:true` + 静音音频背景）+ Tool Use | 3 个工具全部正确触发 |
| `npm run step5` | 能否遵循完整 Inception Phase 五阶段流程 | 阶段推进和审批机制可用，但文档深度不达标 |
| `npm run step6` | 混合架构：工具处理器直接调 Claude 生成文档 | 文档质量达标，但生成期间阻塞语音流 |
| `npm run step7` | 异步架构：改为 HTTP 分发给 spec-writer 子代理 | 语音流不再被阻塞；**需先起子代理** |
| `npm run step8` | 并发分发多任务 + 看板上的人类审批闭环 | `Promise.all()` 并发下单，`request_human_approval` 轮询审批状态；**需先起子代理** |

step7 的架构设计见 [`docs/research/step7-architecture.md`](docs/research/step7-architecture.md)，看板与事件协议见 [`docs/research/step8-dashboard.md`](docs/research/step8-dashboard.md)。

跑 step8 时记得把看板开着：编排器会停下来等审批，你需要在任务卡片上点「批准」它才会继续。

## spec-writer 子代理

完整的 API 文档、环境变量、事件协议和排障表在 [`sub-agents/spec-writer/README.md`](sub-agents/spec-writer/README.md)。速查：

| 端点 | 用途 |
| --- | --- |
| `GET /health` | 健康检查，不需要认证 |
| `POST /tasks` | 下单生成文档，立即返回 `task_id` |
| `GET /tasks/{id}` | 查状态和完整文档 |
| `GET /tasks` | 看板用的任务摘要列表（不含完整文档） |
| `POST /tasks/{id}/approve` `reject` | 人类审批 |
| `POST /tasks/{id}/regenerate` | 带驳回意见重新生成 |
| `POST /events` | 编排器上报阶段变更等工作流事件 |
| `WebSocket /ws` | 连上先收 `snapshot`，之后流式收增量事件 |
| `GET /dashboard/` | 静态看板 |

默认只监听 `127.0.0.1`。要暴露到非 loopback 地址，必须同时设 `SPEC_WRITER_DASHBOARD_TOKEN`（否则认证端点会直接拒绝服务），浏览器访问还要把来源加进 `SPEC_WRITER_ALLOWED_ORIGINS`——WebSocket 握手不受同源策略保护，服务端自己校验 `Origin`。

## 部署到 AWS

`sub-agents/spec-writer/deploy/` 下有四个幂等脚本，把子代理和看板部署成 `CloudFront -> ALB -> ECS Fargate 单容器`。ALB 的安全组只放通 CloudFront 的托管前缀列表，所以唯一入口是 CloudFront 域名；看板令牌存在 SSM SecureString 里，通过任务定义的 `secrets` 注入。

```bash
cd sub-agents/spec-writer/deploy
./01-foundation.sh    # ECR、SSM 令牌、日志组、ECS 集群、IAM 角色、安全组
./02-alb.sh           # ALB、目标组、监听器
./03-cloudfront.sh    # CloudFront 分配
./04-deploy.sh        # 构建推镜像、注册任务定义、创建/滚动服务
```

之后每次发版只需要重跑 `./04-deploy.sh`。细节、运行时环境变量和已知限制见 [`deploy/DEPLOY.md`](sub-agents/spec-writer/deploy/DEPLOY.md)。

## 测试

```bash
# 子代理单元测试（Claude 被 stub，不会真的调 Bedrock）
cd sub-agents/spec-writer
export PYENV_VERSION=3.10.20
pip install -r requirements-dev.txt
python -m pytest tests/ -v

# demo 类型检查
cd demo && npx tsc --noEmit

# 部署后的验收测试（无头 Chromium 打真实 URL，含一次真实 Bedrock 生成）
cd sub-agents/spec-writer/tests/acceptance
npm install && npx playwright install chromium
BASE_URL="https://<cloudfront-domain>" DASHBOARD_TOKEN="<token>" npm run acceptance
```

验收测试覆盖页面加载、UI 渲染、WebSocket 连接、任务实时推送、`查看文档` 与 `批准` 按钮流程、未认证请求被拒，以及零 console error / 零未捕获异常。截图和 JSON 报告输出到 `artifacts/`。

## 已知限制

- **任务状态不持久化**：`task_store` 写容器本地文件系统，容器替换就丢历史，因此 ECS 服务固定单实例。横向扩容需要先做共享状态和 WebSocket 扇出。
- **看板令牌是共享 bearer secret**，首次加载走 query string。内部演示够用，不等于真正的认证。
- **语音输入还是文件驱动**：step1–step8 用的是 Polly 预生成的音频或文本输入，Push-to-Talk 的 Web UI 还没做。
- **Nova 2 Sonic 的文档深度不足**：这是选择混合架构的原因，量化数据见 [2025-07-26 进展总结](docs/research/2025-07-26-progress-summary.md)。
