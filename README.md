# Audio AI-DLC: Nova Sonic 驱动 AIDLC 可行性 Demo

一个可行性验证 Demo，展示 Amazon Nova 2 Sonic 能够通过语音交互驱动完整的 AI-DLC (AI-Driven Development Life Cycle) 工作流。

## 项目概述

本项目验证了使用 Amazon Nova 2 Sonic 的双向语音流能力，通过自然语言对话驱动 AI-DLC 的 Inception Phase 全流程。用户可以通过语音与 AI 助手对话，完成从需求分析到应用设计的完整规划过程。

## 功能特性

- **Push-to-Talk 语音输入** - 键盘快捷键 A/B 切换发言人
- **实时语音转文字** - Nova Sonic 实时转录用户语音
- **AI 语音 + 文字响应** - AI facilitator 同时返回语音和文字
- **Tool Use (10 个 AIDLC 工具)** - workspace_detection, ask_questions, record_answers, analyze_answers, generate_requirements, generate_user_stories, generate_application_design, request_approval, advance_stage, update_state
- **多阶段工作流** - Workspace Detection → Requirements → User Stories → Workflow Planning → Application Design
- **多发言人支持** - Person A / Person B 角色切换
- **阶段审批门控** - 每个阶段完成后需要用户审批才能推进

## 技术栈

| 组件 | 技术 |
|------|------|
| AI Model | Amazon Nova 2 Sonic (`amazon.nova-2-sonic-v1:0`) |
| Language | TypeScript |
| Frontend | React 19, Vite, Tailwind CSS v4 |
| Backend | Node.js, WebSocket (ws) |
| Communication | WebSocket 双向流 |
| Testing | Vitest |
| Monorepo | npm workspaces |

## 本地运行

### 前置条件

- Node.js >= 18
- 配置 AWS credentials，需要 Bedrock 访问权限（us-east-1 region）

### 启动步骤

```bash
# 1. 安装依赖
npm install

# 2. 配置环境变量（可选，默认使用 us-east-1）
export AWS_REGION=us-east-1

# 3. 启动开发服务器（同时启动 server 和 frontend）
npm run dev
```

Server 默认运行在 `ws://localhost:3001`，Frontend 默认运行在 `http://localhost:5173`。

## 项目结构

```
audio-aidlc/
├── packages/
│   ├── shared/          # 共享类型定义和协议
│   │   └── src/
│   │       ├── protocol.ts    # WebSocket 消息协议
│   │       ├── workflow.ts    # AIDLC 工作流类型
│   │       └── audio.ts      # 音频相关类型
│   ├── server/          # Node.js WebSocket 后端
│   │   └── src/
│   │       ├── index.ts              # 入口
│   │       ├── ws-handler.ts         # WebSocket 处理
│   │       ├── nova-sonic-session.ts # Nova Sonic 会话管理
│   │       ├── aidlc-tools.ts        # AIDLC 工具定义和执行
│   │       └── event-queue.ts        # 事件队列
│   └── web/             # React 前端
│       └── src/
│           ├── App.tsx               # 主应用
│           ├── components/           # UI 组件
│           └── hooks/                # 自定义 hooks (WebSocket, 音频录制/播放)
├── demo/                # Nova Sonic 原始验证脚本（参考）
│   └── src/
│       ├── step1-*.ts   # 单轮对话验证
│       ├── step2-*.ts   # 多轮对话验证
│       ├── step3-*.ts   # 多角色验证
│       ├── step4-*.ts   # Tool Use 验证
│       └── step5-*.ts   # 完整 AIDLC 工作流验证
├── docs/research/       # 研究文档
│   ├── 2025-07-25-research-summary.md   # 初始调研
│   └── 2025-07-26-progress-summary.md   # 进度总结
├── package.json         # 根 package.json (workspaces)
├── tsconfig.base.json   # 共享 TypeScript 配置
└── vitest.config.ts     # 测试配置
```

## 研究参考

- `docs/research/2025-07-25-research-summary.md` - Nova Sonic API 初始调研和架构决策
- `docs/research/2025-07-26-progress-summary.md` - 从 demo 验证到 Web 应用的开发进度
- `demo/` - 包含 5 个递进式验证脚本，从基础对话到完整 AIDLC 工作流

## License

Private - Internal feasibility demo.
