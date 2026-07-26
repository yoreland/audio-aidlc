# Audio AI-DLC 研究进展总结 - 2025年7月26日

## 1. 项目概述

**Audio AI-DLC** 是一个 AI 驱动的开发生命周期工具，核心理念是让 AI 语音代理充当会议主持人（Facilitator），引导 2 位人类参与者完成产品需求分析、用户故事编写、工作流规划和应用设计等 Inception Phase 工作。

核心设计思路：
- AI 提议，人类决策
- 通过语音对话驱动，而非传统文本输入
- 实时大屏显示会议进展（需求文档、用户故事等）
- Push-to-Talk 界面区分不同说话人

## 2. 已完成的验证工作

### Step 1: 单轮音频输入验证 (demo/src/step1-3)

**目的**：验证 Nova Sonic 是否支持音频输入并同时输出音频 + 文本。

**结论**：
- 确认模型可以接收 PCM 音频输入
- 输出同时包含音频流和文本 transcript
- 建立了基础的 HTTP/2 双向流通信框架

### Step 2: 多轮对话验证 (demo/src/step1-3)

**目的**：验证多轮对话能力，以及在对话过程中逐步生成会议纪要的能力。

**结论**：
- 多轮对话正常工作，上下文保持完整
- 可以在对话推进中渐进式生成会议纪要
- 发现关键限制：Nova Sonic v1 需要约 2 秒静音才能检测到说话结束（end-of-speech detection）

### Step 3: 多角色对话验证 (demo/src/step1-3)

**目的**：验证多人对话场景下的说话人归属（speaker attribution）能力。

**结论**：
- 支持 Alice/Bob 等多角色标注
- 会议纪要中能正确归属发言人
- 验证了 MVP 的多人会议场景可行性

### Step 1 中文测试 (demo/src/step1-chinese-test.ts)

**目的**：验证中文语音支持能力。

**结论**：
- Nova Sonic v1（amazon.nova-sonic-v1:0）**不支持中文**
- Nova 2 Sonic（amazon.nova-2-sonic-v1:0）**完美支持中文**
- 中文语音转文字准确，中文回复流畅且结构化
- 最终确定使用 Nova 2 Sonic 作为基础模型

### Step 4: 文本输入 + Tool Use 验证 (demo/src/step4-aidlc-tool-use.ts)

**目的**：验证纯文本输入模式（interactive:true）以及 Tool Use（函数调用）能力。

**结论**：
- 文本输入模式工作正常：设置 `interactive:true` + 静音音频背景即可
- Tool Use 完全可用，三个工具全部正确触发：
  - `record_requirement`：记录需求
  - `generate_spec`：生成规格文档
  - `advance_stage`：推进阶段
- 中文对话 + Tool Use 组合正常工作
- 详细结果见 `docs/research/step4-results/`

### Step 5: 完整 AI-DLC 工作流仿真 (demo/src/step5-full-aidlc-workflow.ts)

**目的**：验证 Nova 2 Sonic 能否遵循完整的 AI-DLC Inception Phase 工作流。

**测试场景**：面向中小企业的 SaaS CRM 系统

**结论**：
- 8 轮对话，16 次工具调用，10 个工具中使用了 9 个
- 阶段正确推进：`workspace_detection` -> `requirements` -> `user_stories` -> `workflow_planning` -> `application_design`
- AI 通过 `ask_questions` 工具主动提问（4 批次，12 个问题）
- 在阶段边界正确请求审批（`request_approval`）
- 详细结果见 `docs/research/step5-results/`

## 3. 关键技术发现

### 3.1 中文支持

| 模型 | 中文支持 | 备注 |
|------|---------|------|
| Nova Sonic v1 (amazon.nova-sonic-v1:0) | 不支持 | 无法识别中文语音 |
| Nova 2 Sonic (amazon.nova-2-sonic-v1:0) | 完美支持 | 转写准确，回复流畅 |

**结论**：必须使用 Nova 2 Sonic。

### 3.2 Text Input 模式

Nova Sonic 本质是音频模型，但支持"文本输入"模式：
- 设置 `interactive: true`
- 同时发送静音音频流作为背景
- 模型正常处理文本输入并生成音频+文本输出
- 这为调试和自动化测试提供了便利

### 3.3 Tool Use 能力

Nova 2 Sonic 的 Tool Use 表现：
- 工具定义通过 system prompt 中的 JSON Schema 注入
- 模型能正确识别何时需要调用工具
- 支持单次调用多个工具（批量调用）
- 工具参数生成准确，中文内容无乱码
- 工具结果可以注入回对话流

### 3.4 语音检测限制

- Nova Sonic v1 需要约 2 秒静音才能判定说话结束
- 这意味着如果用 VAD（Voice Activity Detection），响应延迟较高
- **解决方案**：MVP 使用 Push-to-Talk 模式，用户主动标记说话结束

## 4. AI-DLC Workflow 遵循能力评估

### 4.1 定量数据（Step 5 测试）

| 指标 | 数值 |
|------|------|
| 总对话轮数 | 8 |
| 总工具调用次数 | 16 |
| 设计工具总数 | 10 |
| 实际使用工具数 | 9 (90%) |
| 阶段推进次数 | 3 |
| 审批请求次数 | 2 |
| 提问批次 | 4 |
| 提问总数 | 12 |
| 完成的阶段 | 5 (workspace_detection, requirements, user_stories, workflow_planning, application_design) |

### 4.2 定性评估

**优势（模型能做到的）：**
- 正确理解并遵循阶段顺序
- 在正确的时机调用正确的工具
- 主动通过 `ask_questions` 收集信息
- 在阶段边界请求人类审批
- 中文对话自然流畅

**不足（需要改进的）：**

| 问题 | 严重程度 | 说明 |
|------|---------|------|
| 规格深度不足 | 高 | 生成的需求是简单列表，缺乏 AI-DLC 要求的详细结构化描述 |
| 过于急切推进 | 中 | 有时跳过深入分析，快速进入下一阶段 |
| 矛盾检测浅 | 中 | 对用户需求中的矛盾点识别不够深入 |
| 应用设计未完成 | 中 | 8 轮对话内未能完成 application_design 阶段的全部内容 |
| 问题质量参差 | 低 | 部分问题过于泛化，缺乏针对性深挖 |

### 4.3 评估结论

Nova 2 Sonic **可以遵循** AI-DLC 工作流的基本结构（阶段推进、工具调用、审批机制），但**无法独立产出**符合 AI-DLC 质量标准的详细规格文档。模型在"对话引导"和"工具编排"上表现良好，但在"深度分析"和"结构化文档生成"上能力不足。

## 5. 技术架构选型分析

### 方案一：Pure Nova Sonic（纯语音模型）

```
用户语音 -> Nova 2 Sonic -> 工具调用 -> 直接生成文档
```

| 维度 | 评分 |
|------|------|
| 实现复杂度 | 低 |
| 对话体验 | 优秀 |
| 文档质量 | 不足 |
| 深度分析 | 差 |

**优点**：架构简单，延迟低，对话自然
**缺点**：规格文档质量不达标，无法满足 AI-DLC 对深度结构化文档的要求

### 方案二：Nova Sonic + Text LLM 混合架构（推荐）

```
用户语音 -> Nova 2 Sonic (对话 + 工具决策)
                    |
                    v 工具调用时
             Text LLM (Claude/Nova) -> 深度分析 + 结构化文档生成
                    |
                    v
             结果注入回对话流
```

| 维度 | 评分 |
|------|------|
| 实现复杂度 | 中 |
| 对话体验 | 优秀 |
| 文档质量 | 高 |
| 深度分析 | 好 |

**优点**：
- 语音模型负责对话引导和工具编排（其强项）
- 文本模型负责深度分析和文档生成（其强项）
- 各取所长，质量和体验兼顾

**缺点**：
- 需要协调两个模型的交互
- 工具调用时有额外延迟（等待文本模型返回）
- 系统复杂度增加

### 方案三：ACP -> Kiro CLI（规格驱动）

```
用户语音 -> Nova 2 Sonic -> ACP 协议 -> Kiro CLI
                                           |
                                           v
                                    完整 AI-DLC 流程
                                    (spec, design, tasks)
```

| 维度 | 评分 |
|------|------|
| 实现复杂度 | 高 |
| 对话体验 | 需评估 |
| 文档质量 | 最高 |
| 深度分析 | 最好 |

**优点**：
- 直接复用 Kiro 已有的完整 AI-DLC 能力
- 文档质量最高（Kiro 专为此设计）
- 标准化的 Agent 协议（ACP）

**缺点**：
- 实现复杂度最高
- ACP 集成尚需探索
- 对话体验可能受限（需要在语音和 CLI 之间做大量适配）
- 依赖外部工具链

### 方案对比总结

| 方案 | 复杂度 | 文档质量 | 对话体验 | 推荐度 |
|------|--------|---------|---------|--------|
| Pure Nova Sonic | 低 | 不足 | 优秀 | 不推荐 |
| Nova Sonic + Text LLM | 中 | 高 | 优秀 | **推荐** |
| ACP -> Kiro CLI | 高 | 最高 | 需评估 | 待验证 |

## 6. 当前结论和待决策事项

### 已确认的技术栈

| 组件 | 选择 | 状态 |
|------|------|------|
| 语音模型 | amazon.nova-2-sonic-v1:0 (Nova 2 Sonic) | 已验证 |
| 认证方式 | AWS IAM Role (SigV4) | 已验证 |
| 区域 | us-east-1 | 已确认 |
| 音频格式（输入） | PCM 16-bit 16kHz mono | 已确认 |
| 音频格式（输出） | PCM 24kHz mono | 已确认 |
| 文本输入 | interactive:true + 静音音频背景 | 已验证 |
| 开发语言 | TypeScript (Node.js) | 已确认 |
| 代码规范 | ESLint + Prettier | 已配置 |

### 待决策事项

需要根据 质量/复杂度 权衡做出选择：

**Option A: 先构建 MVP Web UI**
- Push-to-Talk + 大屏显示
- 先用 Pure Nova Sonic 跑通端到端体验
- 后续再升级为混合架构
- 适合：先验证产品形态和用户体验

**Option B: 实现混合架构**
- Nova Sonic + Text LLM 中间层
- 直接追求高质量文档输出
- 适合：对文档质量有明确要求

**Option C: 尝试 ACP 集成**
- 探索标准化 Agent 协议
- 适合：希望复用 Kiro 完整能力

### 建议的下一步

1. 确定架构方案（A/B/C）
2. 如果选 A：搭建 React Web UI + WebSocket 通信层
3. 如果选 B：设计 Tool Use -> Text LLM 的调用协议
4. 如果选 C：研究 ACP 规范和 Kiro CLI 集成方式
