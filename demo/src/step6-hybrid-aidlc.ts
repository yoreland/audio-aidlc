/**
 * Step 6: Hybrid AI-DLC Architecture - Nova 2 Sonic as orchestrator +
 * Claude Sonnet 4.6 (via Bedrock) as spec generation engine.
 *
 * Key difference from Step 5: generate_requirements_spec, generate_user_stories_spec,
 * and generate_application_design_spec tool handlers call Claude Sonnet 4.6 via
 * Bedrock InvokeModelCommand to produce high-quality structured spec documents
 * following AI-DLC standards, instead of simple string concatenation.
 */

import { writeFileSync, mkdirSync, existsSync, copyFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { v4 as uuidv4 } from "uuid";

import {
  BedrockRuntimeClient,
  InvokeModelWithBidirectionalStreamCommand,
  InvokeModelCommand,
  type InvokeModelWithBidirectionalStreamCommandInput,
  type InvokeModelWithBidirectionalStreamOutput,
} from "@aws-sdk/client-bedrock-runtime";
import { NodeHttp2Handler } from "@smithy/node-http-handler";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outputDir = path.resolve(__dirname, "../output");
const docsDir = path.resolve(__dirname, "../../docs/research/step6-results");

if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });
if (!existsSync(docsDir)) mkdirSync(docsDir, { recursive: true });

// --- Configuration ---
const NOVA_MODEL_ID = "amazon.nova-2-sonic-v1:0";
const CLAUDE_MODEL_ID = "us.anthropic.claude-sonnet-4-6";
const REGION = "us-east-1";
const PROMPT_NAME = uuidv4();
const TURN_TIMEOUT_MS = 90_000;

// --- Bedrock Client (shared for both Nova Sonic and Claude) ---
const bedrockClient = new BedrockRuntimeClient({
  region: REGION,
  credentials: fromNodeProviderChain(),
  requestHandler: new NodeHttp2Handler({
    requestTimeout: 600_000,
    sessionTimeout: 600_000,
  }),
});

// --- Claude Sonnet 4.6 Integration ---

const CLAUDE_SYSTEM_REQUIREMENTS = `You are an expert software requirements analyst following the AI-DLC (AI-Driven Development Life Cycle) standard.

Generate a comprehensive Requirements Specification document in Markdown format. Follow these rules strictly:

## Document Structure

1. **Intent Analysis** section:
   - Request Type: (New Project / Enhancement / Bug Fix)
   - Scope Estimate: (Module-level / System-wide / Cross-system)
   - Complexity Assessment: (Simple / Moderate / Complex)

2. **Functional Requirements** section:
   - Each requirement must have: ID (FR-001 format), Title, Detailed Description (2-3 sentences minimum), Priority (Critical/High/Medium/Low), Rationale (why needed), Acceptance Criteria (Given/When/Then format)
   - Group by feature area
   - Minimum 8-10 functional requirements for a CRM system

3. **Non-Functional Requirements** section:
   - Each requirement must have: ID (NFR-001 format), Category (Performance/Security/Scalability/Reliability/Usability), Description, Measurable Criteria, Priority
   - Include performance targets, security requirements, scalability goals
   - Minimum 5-6 non-functional requirements

4. **Summary** section with counts and key metrics

Write in Chinese (Simplified) for descriptions. Use professional technical language.`;

const CLAUDE_SYSTEM_USER_STORIES = `You are an expert product manager following the AI-DLC (AI-Driven Development Life Cycle) standard for user story creation.

Generate a comprehensive User Stories document in Markdown format. Follow these rules strictly:

## Document Structure

1. **User Personas** section:
   - Each persona must have: Name, Role, Goals (3+), Pain Points (3+), Key Behaviors, Usage Scenarios
   - Create at least 3-4 distinct personas for a CRM system (sales rep, sales manager, marketing specialist, admin)

2. **User Stories** section following INVEST criteria (Independent, Negotiable, Valuable, Estimable, Small, Testable):
   - Each story must use: "As a [persona], I want [feature], so that [benefit]" format
   - Each story must have: Story ID (US-001 format), Title, Full story statement, Priority, Story Points estimate
   - Detailed Acceptance Criteria in Given/When/Then format (minimum 3 criteria per story)
   - Create at least 10-12 user stories covering all major CRM features

3. **Persona-Story Mapping** section:
   - Table showing which personas relate to which stories

Write in Chinese (Simplified) for descriptions. Use professional technical language.`;

const CLAUDE_SYSTEM_APP_DESIGN = `You are an expert software architect following the AI-DLC (AI-Driven Development Life Cycle) standard for application design.

Generate a comprehensive Application Design document in Markdown format. Follow these rules strictly:

## Document Structure

1. **Architecture Overview** section:
   - High-level architecture pattern (microservices, etc.)
   - Technology stack summary
   - Design principles applied

2. **Components** section:
   - Each component must have: Name, Purpose, Responsibilities (3+), Interfaces (public methods/APIs), Dependencies, Data Models
   - Include: Frontend components, Backend services, Data layer, Infrastructure
   - Minimum 6-8 components

3. **Services** section:
   - Each service must have: Name, Responsibilities, API Endpoints (with HTTP methods and paths), Orchestration Patterns, Error Handling Strategy
   - Minimum 4-5 microservices

4. **Dependencies** section:
   - Dependency matrix showing: From, To, Communication Pattern (REST/gRPC/Event), Dependency Type (sync/async), Data Flow Direction
   - Include both internal and external dependencies

5. **Data Flow** section:
   - Key data flows for main use cases
   - Event-driven patterns if applicable

Write in Chinese (Simplified) for descriptions. Use professional technical language.`;

// Module-scoped client for Claude (reuses TCP connection and credential cache)
const claudeClient = new BedrockRuntimeClient({
  region: REGION,
  credentials: fromNodeProviderChain(),
});

interface ClaudeResult {
  text: string;
  success: boolean;
}

const CLAUDE_TIMEOUT_MS = 60_000;

async function callClaude(systemPrompt: string, userMessage: string): Promise<ClaudeResult> {
  console.log("    [CLAUDE] Calling Claude Sonnet 4.6 via Bedrock...");
  const startTime = Date.now();

  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), CLAUDE_TIMEOUT_MS);

  const command = new InvokeModelCommand({
    modelId: CLAUDE_MODEL_ID,
    contentType: "application/json",
    accept: "application/json",
    body: Buffer.from(JSON.stringify({
      anthropic_version: "bedrock-2023-05-31",
      max_tokens: 4096,
      system: systemPrompt,
      messages: [{ role: "user", content: userMessage }],
    })),
  });

  try {
    const response = await claudeClient.send(command, {
      abortSignal: abortController.signal,
    });
    clearTimeout(timeout);
    const result = JSON.parse(new TextDecoder().decode(response.body));
    const text = result.content?.[0]?.text || "";
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`    [CLAUDE] Response received (${elapsed}s, ${text.length} chars)`);
    return { text, success: true };
  } catch (err) {
    clearTimeout(timeout);
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error(`    [CLAUDE] Error: ${errorMsg}`);
    return { text: `# Error generating document\n\nClaude API call failed: ${errorMsg}`, success: false };
  }
}

// --- System Prompt for Nova Sonic (condensed AI-DLC rules in Chinese) ---
const SYSTEM_PROMPT = `你是一个 AI-DLC (AI-Driven Development Life Cycle) 工作流助理。你的职责是严格按照 AI-DLC 规范引导用户完成 Inception Phase 的所有阶段。

## 核心工作流 - 三阶段

1. **INCEPTION Phase** (规划阶段) - 确定做什么、为什么做
2. **CONSTRUCTION Phase** (构建阶段) - 确定怎么做
3. **OPERATIONS Phase** (运维阶段) - 部署和运行

## INCEPTION Phase 阶段顺序（你必须严格遵循）

1. **Workspace Detection** - 检测项目类型（greenfield/brownfield）
   - 必须首先调用 workspace_detection 工具
   - 确定项目是全新的还是已有代码

2. **Requirements Analysis** - 需求分析
   - 通过 ask_questions 工具向用户提出澄清问题（多选题格式）
   - 用 record_answers 记录用户回答
   - 收集完毕后用 generate_requirements_spec 生成需求文档
   - 调用 request_approval 请求用户审批
   - 审批通过后调用 advance_stage 推进

3. **User Stories** - 用户故事
   - 通过 ask_questions 提出用户故事相关问题
   - 记录回答，生成 personas 和 stories
   - 用 generate_user_stories_spec 生成用户故事文档
   - 调用 request_approval 请求审批
   - 审批通过后调用 advance_stage 推进

4. **Workflow Planning** - 工作流规划（简化处理）
   - 调用 update_state 更新状态
   - 自动推进到下一阶段

5. **Application Design** - 应用设计
   - 通过 ask_questions 提出设计相关问题
   - 记录回答
   - 用 generate_application_design_spec 生成设计文档
   - 调用 request_approval 请求审批
   - 审批通过后调用 advance_stage 推进

## 提问格式要求

当你需要提问时，必须通过 ask_questions 工具提出，格式：
- 每个问题有 id、text、options（多选项 A/B/C/D...）
- 选项必须互斥，最后一个选项始终是 "X) 其他"
- 每个阶段至少提出 2-3 个问题

## 关键规则

- 必须按顺序执行每个阶段，不能跳过
- 每个阶段结束时必须调用 request_approval 请求审批
- 审批通过后才能调用 advance_stage 进入下一阶段
- 收到用户输入时，用对应工具记录和处理
- 用中文与用户交互
- 生成的文档内容要结构化、专业

## 当前会话信息
- 项目类型：全新项目（greenfield）
- 项目描述：面向中小企业的 SaaS CRM 系统
- 核心功能：客户管理、销售管道跟踪、自动化营销邮件

请开始执行 Workspace Detection 阶段。`;

// --- Scripted Conversation Turns ---
const SCRIPTED_MESSAGES = [
  "我们要做一个面向中小企业的 SaaS CRM 系统，核心功能是客户管理、销售管道跟踪、自动化营销邮件。这是一个全新项目。",
  "", // Placeholder - will answer AI's requirements questions dynamically
  "需要支持多租户、数据隔离、99.9% SLA，初期预计 100 家企业客户",
  "approve",
  "", // Placeholder - will answer user story questions dynamically
  "approve",
  "微服务架构，前后端分离，用 React + Node.js + PostgreSQL",
  "approve, 进入下一阶段",
  "A, A, B, 使用微服务架构",
  "approve, 完成设计",
];

// --- Tool Definitions (9 AI-DLC tools for step6) ---
const TOOL_DEFINITIONS = [
  {
    toolSpec: {
      name: "workspace_detection",
      description: "检测工作区项目类型（全新项目或已有代码）",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            project_type: {
              type: "string",
              enum: ["greenfield", "brownfield"],
              description: "项目类型: greenfield(全新项目) 或 brownfield(已有代码)",
            },
          },
          required: ["project_type"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "ask_questions",
      description: "生成并发送多选题问题文件给用户",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            stage: {
              type: "string",
              description: "当前阶段名称 (requirements/user_stories/application_design)",
            },
            questions: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", description: "问题ID" },
                  text: { type: "string", description: "问题文本" },
                  options: {
                    type: "array",
                    items: { type: "string" },
                    description: "选项列表 (A/B/C/D/X)",
                  },
                },
                required: ["id", "text", "options"],
              },
              description: "问题列表",
            },
          },
          required: ["stage", "questions"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "record_answers",
      description: "记录用户对问题的回答",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            stage: { type: "string", description: "当前阶段" },
            answers: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  question_id: { type: "string" },
                  answer: { type: "string" },
                },
                required: ["question_id", "answer"],
              },
              description: "回答列表",
            },
          },
          required: ["stage", "answers"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "generate_requirements_spec",
      description: "根据收集的信息调用 Claude 生成高质量需求规格文档 (requirements.md)",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            intent_analysis: {
              type: "object",
              properties: {
                request_type: { type: "string" },
                scope: { type: "string" },
                complexity: { type: "string" },
              },
              description: "意图分析结果",
            },
            functional: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  description: { type: "string" },
                  priority: { type: "string" },
                },
              },
              description: "功能需求列表",
            },
            non_functional: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  description: { type: "string" },
                  priority: { type: "string" },
                },
              },
              description: "非功能需求列表",
            },
          },
          required: ["intent_analysis", "functional", "non_functional"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "generate_user_stories_spec",
      description: "调用 Claude 生成符合 INVEST 标准的用户故事文档",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            personas: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  role: { type: "string" },
                  goals: { type: "array", items: { type: "string" } },
                  pain_points: { type: "array", items: { type: "string" } },
                },
              },
              description: "用户画像列表",
            },
            stories: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  title: { type: "string" },
                  as_a: { type: "string" },
                  i_want: { type: "string" },
                  so_that: { type: "string" },
                  acceptance_criteria: { type: "array", items: { type: "string" } },
                },
              },
              description: "用户故事列表",
            },
          },
          required: ["personas", "stories"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "generate_application_design_spec",
      description: "调用 Claude 生成完整的应用设计文档（组件、服务、依赖关系）",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            components: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  responsibility: { type: "string" },
                  interfaces: { type: "array", items: { type: "string" } },
                },
              },
              description: "组件列表",
            },
            services: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  responsibility: { type: "string" },
                  endpoints: { type: "array", items: { type: "string" } },
                },
              },
              description: "服务列表",
            },
            dependencies: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  from: { type: "string" },
                  to: { type: "string" },
                  type: { type: "string" },
                },
              },
              description: "依赖关系列表",
            },
          },
          required: ["components", "services", "dependencies"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "advance_stage",
      description: "推进工作流到下一阶段",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            from: { type: "string", description: "当前阶段" },
            to: { type: "string", description: "目标阶段" },
            reason: { type: "string", description: "推进原因" },
          },
          required: ["from", "to", "reason"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "request_approval",
      description: "请求用户审批当前阶段产出物",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            stage: { type: "string", description: "当前阶段" },
            summary: { type: "string", description: "审批摘要" },
          },
          required: ["stage", "summary"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "update_state",
      description: "更新 AI-DLC 工作流状态",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            stage: { type: "string", description: "阶段名称" },
            status: {
              type: "string",
              enum: ["complete", "skipped", "in_progress"],
              description: "阶段状态",
            },
          },
          required: ["stage", "status"],
        }),
      },
    },
  },
];

// --- Event Queue (same pattern as step4/step5) ---
interface QueuedEvent {
  chunk: { bytes: Uint8Array };
}

class EventQueue {
  private queue: QueuedEvent[] = [];
  private resolveWaiter: (() => void) | null = null;
  private closed = false;

  enqueue(event: Record<string, unknown>): void {
    if (this.closed) return;
    const encoded: QueuedEvent = {
      chunk: { bytes: new TextEncoder().encode(JSON.stringify(event)) },
    };
    this.queue.push(encoded);
    if (this.resolveWaiter) {
      const resolve = this.resolveWaiter;
      this.resolveWaiter = null;
      resolve();
    }
  }

  close(): void {
    this.closed = true;
    if (this.resolveWaiter) {
      const resolve = this.resolveWaiter;
      this.resolveWaiter = null;
      resolve();
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<QueuedEvent, void, unknown> {
    while (true) {
      if (this.queue.length > 0) {
        yield this.queue.shift()!;
      } else if (this.closed) {
        return;
      } else {
        await new Promise<void>((resolve) => {
          this.resolveWaiter = resolve;
        });
      }
    }
  }
}

// --- Session State ---
interface ToolCall {
  toolName: string;
  toolUseId: string;
  content: string;
  result: string;
  timestamp: string;
}

interface TurnLog {
  turn: number;
  userInput: string;
  assistantText: string;
  toolCalls: ToolCall[];
  timestamp: string;
}

interface AidlcState {
  currentStage: string;
  stageHistory: Array<{ stage: string; status: string; timestamp: string }>;
  approvals: Array<{ stage: string; approved: boolean; timestamp: string }>;
}

const sessionLog: TurnLog[] = [];
const auditLog: string[] = [];
const aidlcState: AidlcState = {
  currentStage: "workspace_detection",
  stageHistory: [],
  approvals: [],
};

// Document content generated by Claude
let requirementsDoc = "";
let userStoriesDoc = "";
let applicationDesignDoc = "";
let questionsAsked: Array<{ stage: string; questions: unknown[] }> = [];
let answersRecorded: Array<{ stage: string; answers: unknown[] }> = [];

function logAudit(entry: string): void {
  const timestamp = new Date().toISOString();
  auditLog.push(`[${timestamp}] ${entry}`);
}

// --- Stage Name Normalization ---
const STAGE_NAME_MAP: Record<string, string> = {
  requirements: "requirements_analysis",
  requirement: "requirements_analysis",
  requirements_analysis: "requirements_analysis",
  design: "application_design",
  app_design: "application_design",
  application_design: "application_design",
  user_stories: "user_stories",
  stories: "user_stories",
  user_story: "user_stories",
  workspace_detection: "workspace_detection",
  workspace: "workspace_detection",
  workflow_planning: "workflow_planning",
  workflow: "workflow_planning",
  planning: "workflow_planning",
};

function normalizeStage(stage: string): string {
  const lower = stage.toLowerCase().trim();
  return STAGE_NAME_MAP[lower] || lower;
}

// --- Tool Execution (async - key difference from step5) ---
async function executeTool(toolName: string, inputContent: string): Promise<string> {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(inputContent);
  } catch {
    args = {};
  }

  logAudit(`TOOL_CALL: ${toolName} | args: ${inputContent}`);

  switch (toolName) {
    case "workspace_detection": {
      const projectType = (args.project_type as string) || "greenfield";
      aidlcState.currentStage = "requirements_analysis";
      aidlcState.stageHistory.push({
        stage: "workspace_detection",
        status: "complete",
        timestamp: new Date().toISOString(),
      });
      console.log(`    [TOOL] workspace_detection: ${projectType}`);
      return JSON.stringify({
        success: true,
        project_type: projectType,
        message: `项目检测完成: ${projectType === "greenfield" ? "全新项目" : "已有代码"}`,
        existing_files: [],
        framework_detected: "none",
      });
    }

    case "ask_questions": {
      const stage = (args.stage as string) || "unknown";
      const questions = (args.questions as unknown[]) || [];
      questionsAsked.push({ stage, questions });
      console.log(`    [TOOL] ask_questions: stage=${stage}, count=${questions.length}`);
      return JSON.stringify({
        success: true,
        message: `已生成 ${questions.length} 个问题`,
        questions_file: `requirement-verification-questions.md`,
        awaiting_answers: true,
      });
    }

    case "record_answers": {
      const stage = (args.stage as string) || "unknown";
      const answers = (args.answers as unknown[]) || [];
      answersRecorded.push({ stage, answers });
      console.log(`    [TOOL] record_answers: stage=${stage}, count=${answers.length}`);
      return JSON.stringify({
        success: true,
        message: `已记录 ${answers.length} 个回答`,
        all_questions_answered: true,
      });
    }

    case "generate_requirements_spec": {
      const intentAnalysis = args.intent_analysis as Record<string, string> || {};
      const functional = args.functional as Array<Record<string, string>> || [];
      const nonFunctional = args.non_functional as Array<Record<string, string>> || [];

      // Build context for Claude
      const contextForClaude = buildClaudeContext("requirements", {
        intentAnalysis,
        functional,
        nonFunctional,
        questionsAsked: questionsAsked.filter(q => q.stage.includes("requirement")),
        answersRecorded: answersRecorded.filter(a => a.stage.includes("requirement")),
      });

      // Call Claude Sonnet 4.6 for high-quality document generation
      const claudeResult = await callClaude(CLAUDE_SYSTEM_REQUIREMENTS, contextForClaude);
      requirementsDoc = claudeResult.text;
      console.log(`    [TOOL] generate_requirements_spec: Generated by Claude (${requirementsDoc.length} chars, success=${claudeResult.success})`);
      return JSON.stringify({
        success: claudeResult.success,
        message: claudeResult.success
          ? "需求规格文档已由 Claude Sonnet 4.6 生成"
          : "Claude Sonnet 4.6 调用失败，文档生成未完成",
        functional_count: functional.length,
        non_functional_count: nonFunctional.length,
        document_path: "requirements.md",
        generated_by: claudeResult.success ? "claude-sonnet-4.6" : "error",
      });
    }

    case "generate_user_stories_spec": {
      const personas = args.personas as Array<Record<string, unknown>> || [];
      const stories = args.stories as Array<Record<string, unknown>> || [];

      // Build context for Claude
      const contextForClaude = buildClaudeContext("user_stories", {
        personas,
        stories,
        questionsAsked: questionsAsked.filter(q => q.stage.includes("stor")),
        answersRecorded: answersRecorded.filter(a => a.stage.includes("stor")),
      });

      // Call Claude Sonnet 4.6
      const claudeResult = await callClaude(CLAUDE_SYSTEM_USER_STORIES, contextForClaude);
      userStoriesDoc = claudeResult.text;
      console.log(`    [TOOL] generate_user_stories_spec: Generated by Claude (${userStoriesDoc.length} chars, success=${claudeResult.success})`);
      return JSON.stringify({
        success: claudeResult.success,
        message: claudeResult.success
          ? "用户故事文档已由 Claude Sonnet 4.6 生成"
          : "Claude Sonnet 4.6 调用失败，文档生成未完成",
        personas_count: personas.length,
        stories_count: stories.length,
        documents: ["stories.md", "personas.md"],
        generated_by: claudeResult.success ? "claude-sonnet-4.6" : "error",
      });
    }

    case "generate_application_design_spec": {
      const components = args.components as Array<Record<string, unknown>> || [];
      const services = args.services as Array<Record<string, unknown>> || [];
      const dependencies = args.dependencies as Array<Record<string, unknown>> || [];

      // Build context for Claude
      const contextForClaude = buildClaudeContext("application_design", {
        components,
        services,
        dependencies,
        questionsAsked: questionsAsked.filter(q => q.stage.includes("design")),
        answersRecorded: answersRecorded.filter(a => a.stage.includes("design")),
      });

      // Call Claude Sonnet 4.6
      const claudeResult = await callClaude(CLAUDE_SYSTEM_APP_DESIGN, contextForClaude);
      applicationDesignDoc = claudeResult.text;
      console.log(`    [TOOL] generate_application_design_spec: Generated by Claude (${applicationDesignDoc.length} chars, success=${claudeResult.success})`);
      return JSON.stringify({
        success: claudeResult.success,
        message: claudeResult.success
          ? "应用设计文档已由 Claude Sonnet 4.6 生成"
          : "Claude Sonnet 4.6 调用失败，文档生成未完成",
        components_count: components.length,
        services_count: services.length,
        dependencies_count: dependencies.length,
        documents: ["components.md", "services.md", "component-dependency.md"],
        generated_by: claudeResult.success ? "claude-sonnet-4.6" : "error",
      });
    }

    case "advance_stage": {
      const from = (args.from as string) || "unknown";
      const to = (args.to as string) || "unknown";
      const reason = (args.reason as string) || "";
      const normalizedFrom = normalizeStage(from);
      const normalizedTo = normalizeStage(to);
      aidlcState.currentStage = normalizedTo;
      aidlcState.stageHistory.push({
        stage: normalizedFrom,
        status: "complete",
        timestamp: new Date().toISOString(),
      });
      console.log(`    [TOOL] advance_stage: ${from} -> ${to} (normalized: ${normalizedFrom} -> ${normalizedTo}) (${reason})`);
      logAudit(`STAGE_ADVANCE: ${normalizedFrom} -> ${normalizedTo} | reason: ${reason}`);
      return JSON.stringify({
        success: true,
        message: `已从 "${normalizedFrom}" 推进到 "${normalizedTo}"`,
        current_stage: normalizedTo,
      });
    }

    case "request_approval": {
      const stage = (args.stage as string) || "unknown";
      const summary = (args.summary as string) || "";
      aidlcState.approvals.push({
        stage,
        approved: true,
        timestamp: new Date().toISOString(),
      });
      console.log(`    [TOOL] request_approval: stage=${stage}`);
      logAudit(`APPROVAL_REQUESTED: stage=${stage} | summary: ${summary}`);
      return JSON.stringify({
        success: true,
        approved: true,
        message: `"${stage}" 阶段已获得审批`,
        approver: "product_manager",
      });
    }

    case "update_state": {
      const stage = (args.stage as string) || "unknown";
      const status = (args.status as string) || "in_progress";
      const normalizedStage = normalizeStage(stage);
      aidlcState.stageHistory.push({
        stage: normalizedStage,
        status,
        timestamp: new Date().toISOString(),
      });
      console.log(`    [TOOL] update_state: ${normalizedStage} = ${status}`);
      return JSON.stringify({
        success: true,
        message: `状态已更新: ${normalizedStage} = ${status}`,
        current_state: aidlcState.currentStage,
      });
    }

    default:
      console.log(`    [TOOL] Unknown tool: ${toolName}`);
      return JSON.stringify({ success: false, error: `Unknown tool: ${toolName}` });
  }
}

// --- Build context message for Claude ---
function buildClaudeContext(docType: string, data: Record<string, unknown>): string {
  const projectContext = `## 项目背景
- 项目类型: 全新项目 (Greenfield)
- 项目名称: SaaS CRM 系统
- 目标用户: 中小企业 (SMB)
- 核心功能: 客户管理、销售管道跟踪、自动化营销邮件
- 技术栈: React + Node.js + PostgreSQL, 微服务架构
- 非功能需求: 多租户、数据隔离、99.9% SLA、初期 100 家企业客户`;

  const qaContext = formatQAContext(data);

  switch (docType) {
    case "requirements": {
      const intentAnalysis = data.intentAnalysis as Record<string, string> || {};
      const functional = data.functional as Array<Record<string, string>> || [];
      const nonFunctional = data.non_functional as Array<Record<string, string>> || [];
      return `${projectContext}

## Nova Sonic 收集到的需求信息

### 意图分析
- 请求类型: ${intentAnalysis.request_type || "New Project"}
- 范围: ${intentAnalysis.scope || "System-wide"}
- 复杂度: ${intentAnalysis.complexity || "Complex"}

### 功能需求 (Nova Sonic 初步识别)
${functional.map((f, i) => `${i + 1}. [${f.id || `FR-${i+1}`}] ${f.description || "N/A"} (优先级: ${f.priority || "高"})`).join("\n") || "- 客户管理\n- 销售管道跟踪\n- 自动化营销邮件"}

### 非功能需求 (Nova Sonic 初步识别)
${nonFunctional.map((n, i) => `${i + 1}. [${n.id || `NFR-${i+1}`}] ${n.description || "N/A"} (优先级: ${n.priority || "高"})`).join("\n") || "- 多租户支持\n- 数据隔离\n- 99.9% SLA"}

${qaContext}

请基于以上信息，生成一份完整、详细、专业的需求规格文档。要求比 Nova Sonic 提供的初步信息更加详尽和结构化。`;
    }

    case "user_stories": {
      const personas = data.personas as Array<Record<string, unknown>> || [];
      const stories = data.stories as Array<Record<string, unknown>> || [];
      return `${projectContext}

## Nova Sonic 收集到的用户故事信息

### 用户画像 (Nova Sonic 初步识别)
${personas.map(p => `- ${p.name || "用户"} (${p.role || "角色"}): 目标=${(p.goals as string[] || []).join(", ")}`).join("\n") || "- 销售人员: 高效管理客户\n- 销售经理: 监控团队绩效\n- 市场营销: 自动化营销活动"}

### 用户故事 (Nova Sonic 初步识别)
${stories.map(s => `- [${s.id || "US-?"}] As a ${s.as_a || "user"}, I want ${s.i_want || "N/A"}, so that ${s.so_that || "N/A"}`).join("\n") || "- 作为销售人员，我想管理客户信息\n- 作为销售经理，我想查看销售管道\n- 作为市场人员，我想创建营销活动"}

${qaContext}

请基于以上信息，生成一份完整的用户故事文档。包含详细的用户画像和符合 INVEST 标准的用户故事，每个故事都有详细的验收标准。`;
    }

    case "application_design": {
      const components = data.components as Array<Record<string, unknown>> || [];
      const services = data.services as Array<Record<string, unknown>> || [];
      const dependencies = data.dependencies as Array<Record<string, unknown>> || [];
      return `${projectContext}

## Nova Sonic 收集到的设计信息

### 组件 (Nova Sonic 初步识别)
${components.map(c => `- ${c.name || "组件"}: ${c.responsibility || "N/A"}`).join("\n") || "- 前端 UI 组件\n- API 网关\n- 业务服务层\n- 数据访问层"}

### 服务 (Nova Sonic 初步识别)
${services.map(s => `- ${s.name || "服务"}: ${s.responsibility || "N/A"}`).join("\n") || "- 客户管理服务\n- 销售管道服务\n- 营销自动化服务\n- 认证授权服务"}

### 依赖关系 (Nova Sonic 初步识别)
${dependencies.map(d => `- ${d.from || "?"} -> ${d.to || "?"} (${d.type || "uses"})`).join("\n") || "- Frontend -> API Gateway -> Backend Services -> Database"}

${qaContext}

请基于以上信息，生成一份完整的应用设计文档。包含详细的组件设计、服务设计、依赖关系和数据流描述。`;
    }

    default:
      return projectContext;
  }
}

function formatQAContext(data: Record<string, unknown>): string {
  const questions = data.questionsAsked as Array<{ stage: string; questions: unknown[] }> || [];
  const answers = data.answersRecorded as Array<{ stage: string; answers: unknown[] }> || [];

  if (questions.length === 0 && answers.length === 0) return "";

  let result = "## 问答记录\n";
  for (const qa of questions) {
    result += `\n### ${qa.stage} 阶段问题\n`;
    for (const q of qa.questions as Array<Record<string, unknown>>) {
      result += `- Q[${q.id || "?"}]: ${q.text || "?"}\n`;
    }
  }
  for (const ar of answers) {
    result += `\n### ${ar.stage} 阶段回答\n`;
    for (const a of ar.answers as Array<Record<string, unknown>>) {
      result += `- A[${a.question_id || "?"}]: ${a.answer || "?"}\n`;
    }
  }
  return result;
}

// --- Dynamic Response Logic ---
function getDynamicResponse(
  turnIndex: number,
  assistantText: string,
  _toolCalls: ToolCall[]
): string {
  const cleanText = assistantText
    .replace(/\{\s*"interrupted"\s*:\s*true\s*\}/g, "")
    .trim();

  if (cleanText.includes("?") || cleanText.includes("\uff1f")) {
    if (turnIndex <= 2) {
      if (turnIndex === 1) {
        return "A, B, A, C";
      }
      return SCRIPTED_MESSAGES[turnIndex] || "ok, 请继续";
    }
    if (turnIndex === 4) {
      return "A, A, B";
    }
    if (turnIndex >= 6 && turnIndex <= 8) {
      return "B, A, A";
    }
  }

  if (
    cleanText.includes("审批") ||
    cleanText.includes("approve") ||
    cleanText.includes("确认")
  ) {
    return "approve";
  }

  return SCRIPTED_MESSAGES[turnIndex] || "ok, 请继续";
}

// --- Utility ---
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- Main Logic ---
async function run(): Promise<void> {
  console.log("=== Step 6: Hybrid AI-DLC Architecture ===");
  console.log("=== Nova 2 Sonic (Orchestrator) + Claude Sonnet 4.6 (Spec Engine) ===\n");
  console.log(`Nova Sonic Model: ${NOVA_MODEL_ID}`);
  console.log(`Claude Model: ${CLAUDE_MODEL_ID}`);
  console.log(`Region: ${REGION}`);
  console.log(`Max turns: ${SCRIPTED_MESSAGES.length}`);
  console.log(`Turn timeout: ${TURN_TIMEOUT_MS / 1000}s\n`);

  const eventQueue = new EventQueue();
  const audioContentName = uuidv4();

  // Turn management state
  let currentTurn = 0;
  let currentTurnLog: TurnLog = {
    turn: 0,
    userInput: "",
    assistantText: "",
    toolCalls: [],
    timestamp: new Date().toISOString(),
  };
  let turnCompleteResolve: (() => void) | null = null;
  let pendingToolUse: { toolName: string; toolUseId: string; content: string } | null = null;
  let sessionActive = true;
  let silenceInterval: ReturnType<typeof setInterval> | null = null;
  let okCount = 0;
  const MAX_OK_PER_TURN = 3;

  // --- Enqueue session setup events ---

  // 1. Session start
  eventQueue.enqueue({
    event: {
      sessionStart: {
        inferenceConfiguration: {
          maxTokens: 4096,
          topP: 0.9,
          temperature: 0.7,
        },
      },
    },
  });

  // 2. Prompt start with tool configuration
  eventQueue.enqueue({
    event: {
      promptStart: {
        promptName: PROMPT_NAME,
        textOutputConfiguration: { mediaType: "text/plain" },
        audioOutputConfiguration: {
          audioType: "SPEECH",
          encoding: "base64",
          mediaType: "audio/lpcm",
          sampleRateHertz: 24000,
          sampleSizeBits: 16,
          channelCount: 1,
          voiceId: "tiffany",
        },
        toolUseOutputConfiguration: { mediaType: "application/json" },
        toolConfiguration: { tools: TOOL_DEFINITIONS },
      },
    },
  });

  // 3. System prompt
  const systemContentName = uuidv4();
  eventQueue.enqueue({
    event: {
      contentStart: {
        promptName: PROMPT_NAME,
        contentName: systemContentName,
        type: "TEXT",
        interactive: false,
        role: "SYSTEM",
        textInputConfiguration: { mediaType: "text/plain" },
      },
    },
  });
  eventQueue.enqueue({
    event: {
      textInput: {
        promptName: PROMPT_NAME,
        contentName: systemContentName,
        content: SYSTEM_PROMPT,
      },
    },
  });
  eventQueue.enqueue({
    event: {
      contentEnd: {
        promptName: PROMPT_NAME,
        contentName: systemContentName,
      },
    },
  });

  // 4. Audio content start (keeps stream alive)
  eventQueue.enqueue({
    event: {
      contentStart: {
        promptName: PROMPT_NAME,
        contentName: audioContentName,
        type: "AUDIO",
        interactive: true,
        role: "USER",
        audioInputConfiguration: {
          audioType: "SPEECH",
          encoding: "base64",
          mediaType: "audio/lpcm",
          sampleRateHertz: 16000,
          sampleSizeBits: 16,
          channelCount: 1,
        },
      },
    },
  });

  // 5. Silent audio streaming background loop
  const silenceChunk = Buffer.alloc(1024, 0).toString("base64");
  silenceInterval = setInterval(() => {
    if (!sessionActive) return;
    eventQueue.enqueue({
      event: {
        audioInput: {
          promptName: PROMPT_NAME,
          contentName: audioContentName,
          content: silenceChunk,
        },
      },
    });
  }, 30);

  // --- Helper: send text message ---
  function sendTextMessage(text: string): void {
    const contentName = uuidv4();
    console.log(`  [USER] "${text}"`);
    logAudit(`USER_INPUT: ${text}`);
    eventQueue.enqueue({
      event: {
        contentStart: {
          promptName: PROMPT_NAME,
          contentName,
          type: "TEXT",
          interactive: true,
          role: "USER",
          textInputConfiguration: { mediaType: "text/plain" },
        },
      },
    });
    eventQueue.enqueue({
      event: {
        textInput: {
          promptName: PROMPT_NAME,
          contentName,
          content: text,
        },
      },
    });
    eventQueue.enqueue({
      event: {
        contentEnd: {
          promptName: PROMPT_NAME,
          contentName,
        },
      },
    });
  }

  // --- Helper: send tool result ---
  function sendToolResult(toolUseId: string, resultContent: string): void {
    const contentName = uuidv4();
    eventQueue.enqueue({
      event: {
        contentStart: {
          promptName: PROMPT_NAME,
          contentName,
          type: "TOOL",
          interactive: false,
          role: "TOOL",
          toolResultInputConfiguration: {
            toolUseId,
            type: "TEXT",
            textInputConfiguration: { mediaType: "text/plain" },
          },
        },
      },
    });
    eventQueue.enqueue({
      event: {
        toolResult: {
          promptName: PROMPT_NAME,
          contentName,
          content: resultContent,
        },
      },
    });
    eventQueue.enqueue({
      event: {
        contentEnd: {
          promptName: PROMPT_NAME,
          contentName,
        },
      },
    });
  }

  // --- Helper: close session ---
  function closeSession(): void {
    sessionActive = false;
    if (silenceInterval) {
      clearInterval(silenceInterval);
      silenceInterval = null;
    }
    eventQueue.enqueue({
      event: { contentEnd: { promptName: PROMPT_NAME, contentName: audioContentName } },
    });
    eventQueue.enqueue({
      event: { promptEnd: { promptName: PROMPT_NAME } },
    });
    eventQueue.enqueue({
      event: { sessionEnd: {} },
    });
    setTimeout(() => eventQueue.close(), 500);
  }

  // --- Response processing (async tool execution) ---
  async function processResponse(
    responseBody: AsyncIterable<InvokeModelWithBidirectionalStreamOutput>
  ): Promise<void> {
    for await (const event of responseBody) {
      if (!("chunk" in event) || !event.chunk?.bytes) continue;

      const text = new TextDecoder().decode(event.chunk.bytes);
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }

      const evt = parsed.event as Record<string, unknown> | undefined;
      if (!evt) continue;

      // Text output from assistant
      if (evt.textOutput) {
        const textOut = evt.textOutput as { role?: string; content?: string };
        if (textOut.role === "ASSISTANT" && textOut.content) {
          const content = textOut.content.replace(
            /\{\s*"interrupted"\s*:\s*true\s*\}/g,
            ""
          );
          if (content.trim()) {
            currentTurnLog.assistantText += content;
            process.stdout.write(content);
          }
        }
      }

      // Tool use event
      if (evt.toolUse) {
        const toolUse = evt.toolUse as {
          toolName?: string;
          toolUseId?: string;
          content?: string;
        };
        if (toolUse.toolName && toolUse.toolUseId) {
          pendingToolUse = {
            toolName: toolUse.toolName,
            toolUseId: toolUse.toolUseId,
            content: toolUse.content || "{}",
          };
        }
      }

      // Content end
      if (evt.contentEnd) {
        const contentEnd = evt.contentEnd as {
          type?: string;
          stopReason?: string;
        };

        // Tool content ended - execute (async) and send result
        if (contentEnd.type === "TOOL" && pendingToolUse) {
          const result = await executeTool(pendingToolUse.toolName, pendingToolUse.content);
          currentTurnLog.toolCalls.push({
            ...pendingToolUse,
            result,
            timestamp: new Date().toISOString(),
          });
          sendToolResult(pendingToolUse.toolUseId, result);
          pendingToolUse = null;
        }

        // End of turn
        if (contentEnd.stopReason === "END_TURN") {
          console.log("\n  [END_TURN]\n");
          if (turnCompleteResolve) {
            turnCompleteResolve();
            turnCompleteResolve = null;
          }
        }
      }
    }

    // Stream ended
    if (turnCompleteResolve) {
      turnCompleteResolve();
      turnCompleteResolve = null;
    }
  }

  // --- Execute bidirectional stream ---
  const input: InvokeModelWithBidirectionalStreamCommandInput = {
    modelId: NOVA_MODEL_ID,
    body: eventQueue[Symbol.asyncIterator](),
  };

  const command = new InvokeModelWithBidirectionalStreamCommand(input);

  console.log("Connecting to Nova 2 Sonic...\n");
  const response = await bedrockClient.send(command);

  if (!response.body) {
    throw new Error("No response body from bidirectional stream");
  }

  const responsePromise = processResponse(
    response.body as AsyncIterable<InvokeModelWithBidirectionalStreamOutput>
  );

  await sleep(1000);

  // --- Multi-turn conversation loop ---
  for (let i = 0; i < SCRIPTED_MESSAGES.length; i++) {
    currentTurn = i + 1;
    okCount = 0;
    currentTurnLog = {
      turn: currentTurn,
      userInput: "",
      assistantText: "",
      toolCalls: [],
      timestamp: new Date().toISOString(),
    };

    // Determine user message for this turn
    let userMessage = SCRIPTED_MESSAGES[i];
    if (!userMessage) {
      const prevText = sessionLog.length > 0 ? sessionLog[sessionLog.length - 1].assistantText : "";
      userMessage = getDynamicResponse(i, prevText, []);
    }

    currentTurnLog.userInput = userMessage;

    console.log(`--- Turn ${currentTurn} (stage: ${aidlcState.currentStage}) ---`);
    sendTextMessage(userMessage);

    // Wait for turn to complete with timeout and ok-follow-ups
    let turnDone = false;
    while (!turnDone) {
      const turnComplete = new Promise<void>((resolve) => {
        turnCompleteResolve = resolve;
      });
      const timeout = new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), TURN_TIMEOUT_MS)
      );

      const result = await Promise.race([
        turnComplete.then(() => "done" as const),
        timeout,
      ]);

      if (result === "timeout") {
        console.log("  [TIMEOUT] Moving to next turn...");
        turnDone = true;
      } else {
        const hasToolCalls = currentTurnLog.toolCalls.length > 0;
        const endsWithQuestion =
          currentTurnLog.assistantText.includes("?") ||
          currentTurnLog.assistantText.includes("\uff1f");

        if (endsWithQuestion && !hasToolCalls && okCount < MAX_OK_PER_TURN) {
          okCount++;
          const dynamicReply = getDynamicResponse(i, currentTurnLog.assistantText, currentTurnLog.toolCalls);
          console.log(`  [AUTO-REPLY] "${dynamicReply}" (${okCount}/${MAX_OK_PER_TURN})`);
          currentTurnLog.assistantText += "\n";
          sendTextMessage(dynamicReply);
          continue;
        }
        turnDone = true;
      }
    }

    sessionLog.push(currentTurnLog);
    await sleep(500);
  }

  // --- Close session ---
  console.log("--- Closing session ---\n");
  closeSession();
  await Promise.race([responsePromise, sleep(10_000)]);

  // --- Save outputs ---
  saveOutputs();
  copyToDocsDir();

  // --- Print validation summary ---
  printValidationSummary();
}

// --- Output Saving ---
function saveOutputs(): void {
  // 1. Session log
  const sessionData = {
    model: NOVA_MODEL_ID,
    claude_model: CLAUDE_MODEL_ID,
    architecture: "hybrid: Nova Sonic (orchestrator) + Claude Sonnet 4.6 (spec engine)",
    timestamp: new Date().toISOString(),
    turns: sessionLog,
    totalToolCalls: sessionLog.reduce((sum, t) => sum + t.toolCalls.length, 0),
    aidlcState,
    questionsAsked,
    answersRecorded,
  };
  const sessionPath = path.join(outputDir, "step6-session.json");
  writeFileSync(sessionPath, JSON.stringify(sessionData, null, 2), "utf-8");
  console.log(`Saved: ${sessionPath}`);

  // 2. Requirements doc (generated by Claude)
  const reqPath = path.join(outputDir, "step6-requirements.md");
  writeFileSync(reqPath, requirementsDoc || "# Requirements\n\n(No requirements generated during session)\n", "utf-8");
  console.log(`Saved: ${reqPath}`);

  // 3. User stories doc (generated by Claude)
  const storiesPath = path.join(outputDir, "step6-user-stories.md");
  writeFileSync(storiesPath, userStoriesDoc || "# User Stories\n\n(No user stories generated during session)\n", "utf-8");
  console.log(`Saved: ${storiesPath}`);

  // 4. Application design doc (generated by Claude)
  const designPath = path.join(outputDir, "step6-application-design.md");
  writeFileSync(designPath, applicationDesignDoc || "# Application Design\n\n(No design doc generated during session)\n", "utf-8");
  console.log(`Saved: ${designPath}`);

  // 5. AI-DLC state
  const stateContent = buildStateDoc();
  const statePath = path.join(outputDir, "step6-aidlc-state.md");
  writeFileSync(statePath, stateContent, "utf-8");
  console.log(`Saved: ${statePath}`);

  // 6. Audit log
  const auditContent = buildAuditDoc();
  const auditPath = path.join(outputDir, "step6-audit.md");
  writeFileSync(auditPath, auditContent, "utf-8");
  console.log(`Saved: ${auditPath}`);
}

function buildStateDoc(): string {
  const lines: string[] = [];
  lines.push("# AI-DLC Workflow State - Step 6 (Hybrid Architecture)");
  lines.push("");
  lines.push(`## Current Stage: ${aidlcState.currentStage}`);
  lines.push("");
  lines.push("## Architecture");
  lines.push("");
  lines.push("- **Orchestrator**: Nova 2 Sonic (conversation, tool decisions, stage tracking)");
  lines.push("- **Spec Engine**: Claude Sonnet 4.6 (high-quality document generation)");
  lines.push("");
  lines.push("## Stage Progress");
  lines.push("");
  lines.push("### INCEPTION PHASE");
  const stages = [
    "workspace_detection",
    "requirements_analysis",
    "user_stories",
    "workflow_planning",
    "application_design",
  ];
  for (const stage of stages) {
    const entry = aidlcState.stageHistory.find(
      (s) => s.stage === stage || normalizeStage(s.stage) === stage
    );
    const mark = entry?.status === "complete" ? "x" : " ";
    lines.push(`- [${mark}] ${stage} ${entry ? `(${entry.status})` : ""}`);
  }
  lines.push("");
  lines.push("## Approvals");
  lines.push("");
  for (const approval of aidlcState.approvals) {
    lines.push(
      `- ${approval.stage}: ${approval.approved ? "APPROVED" : "REJECTED"} (${approval.timestamp})`
    );
  }
  lines.push("");
  lines.push(`Generated at: ${new Date().toISOString()}`);
  return lines.join("\n");
}

function buildAuditDoc(): string {
  const lines: string[] = [];
  lines.push("# AI-DLC Audit Log - Step 6 (Hybrid Architecture)");
  lines.push("");
  lines.push(`Session started: ${sessionLog[0]?.timestamp || new Date().toISOString()}`);
  lines.push(`Nova Sonic Model: ${NOVA_MODEL_ID}`);
  lines.push(`Claude Model: ${CLAUDE_MODEL_ID}`);
  lines.push("");
  lines.push("## Architecture");
  lines.push("");
  lines.push("This session uses a hybrid architecture:");
  lines.push("- Nova 2 Sonic handles conversation orchestration, user interaction, and tool call decisions");
  lines.push("- Claude Sonnet 4.6 generates high-quality specification documents when generate_*_spec tools are called");
  lines.push("");
  lines.push("## Interaction Log");
  lines.push("");
  for (const entry of auditLog) {
    lines.push(`- ${entry}`);
  }
  lines.push("");
  lines.push("## Tool Call Summary");
  lines.push("");
  const toolCounts: Record<string, number> = {};
  for (const turn of sessionLog) {
    for (const tc of turn.toolCalls) {
      toolCounts[tc.toolName] = (toolCounts[tc.toolName] || 0) + 1;
    }
  }
  for (const [tool, count] of Object.entries(toolCounts)) {
    lines.push(`- ${tool}: ${count} call(s)`);
  }
  lines.push("");
  lines.push("## Turn Summary");
  lines.push("");
  for (const turn of sessionLog) {
    lines.push(`### Turn ${turn.turn} (${turn.timestamp})`);
    lines.push(`- User: "${turn.userInput.substring(0, 80)}${turn.userInput.length > 80 ? "..." : ""}"`);
    lines.push(`- Assistant text length: ${turn.assistantText.length} chars`);
    lines.push(`- Tool calls: ${turn.toolCalls.map((tc) => tc.toolName).join(", ") || "none"}`);
    lines.push("");
  }
  lines.push(`Generated at: ${new Date().toISOString()}`);
  return lines.join("\n");
}

function copyToDocsDir(): void {
  const files = [
    "step6-session.json",
    "step6-requirements.md",
    "step6-user-stories.md",
    "step6-application-design.md",
    "step6-aidlc-state.md",
    "step6-audit.md",
  ];
  for (const file of files) {
    const src = path.join(outputDir, file);
    const dest = path.join(docsDir, file);
    if (existsSync(src)) {
      copyFileSync(src, dest);
    }
  }
  console.log(`Copied results to: ${docsDir}`);
}

// --- Validation Summary ---
function printValidationSummary(): void {
  console.log("\n=== Step 6: Hybrid AI-DLC Validation Summary ===\n");
  console.log("Architecture: Nova 2 Sonic (Orchestrator) + Claude Sonnet 4.6 (Spec Engine)\n");

  const totalCalls = sessionLog.reduce((sum, t) => sum + t.toolCalls.length, 0);
  const allToolNames = sessionLog.flatMap((t) => t.toolCalls.map((tc) => tc.toolName));
  const uniqueTools = [...new Set(allToolNames)];
  const allText = sessionLog.map((t) => t.assistantText).join("");
  const containsChinese = /[\u4e00-\u9fff]/.test(allText);

  console.log("1. Tool Usage:");
  console.log(`   Total tool calls: ${totalCalls}`);
  console.log(`   Unique tools: ${uniqueTools.join(", ") || "none"}`);
  console.log(`   Tools defined: 9, Tools used: ${uniqueTools.length}`);
  console.log("");

  console.log("2. Stage Progression:");
  const stageOrder = aidlcState.stageHistory.map((s) => s.stage);
  console.log(`   Stages completed: ${stageOrder.join(" -> ") || "none"}`);
  console.log("");

  console.log("3. Claude Sonnet 4.6 Integration:");
  const claudeCalls = allToolNames.filter(t => t.includes("_spec")).length;
  console.log(`   Claude spec generation calls: ${claudeCalls}`);
  console.log(`   Requirements doc size: ${requirementsDoc.length} chars`);
  console.log(`   User stories doc size: ${userStoriesDoc.length} chars`);
  console.log(`   Application design doc size: ${applicationDesignDoc.length} chars`);
  console.log("");

  console.log("4. Question Asking (ask_questions tool):");
  console.log(`   Questions asked: ${questionsAsked.length > 0 ? "YES" : "NO"}`);
  console.log(`   Question batches: ${questionsAsked.length}`);
  console.log(`   Total questions: ${questionsAsked.reduce((sum, q) => sum + q.questions.length, 0)}`);
  console.log("");

  console.log("5. Approval Gates (request_approval tool):");
  console.log(`   Approvals requested: ${aidlcState.approvals.length}`);
  for (const a of aidlcState.approvals) {
    console.log(`   - ${a.stage}: ${a.approved ? "APPROVED" : "REJECTED"}`);
  }
  console.log("");

  console.log("6. Document Quality (Claude-generated):");
  console.log(`   Requirements doc: ${requirementsDoc ? `GENERATED (${requirementsDoc.length} chars)` : "NOT GENERATED"}`);
  console.log(`   User stories doc: ${userStoriesDoc ? `GENERATED (${userStoriesDoc.length} chars)` : "NOT GENERATED"}`);
  console.log(`   Design doc: ${applicationDesignDoc ? `GENERATED (${applicationDesignDoc.length} chars)` : "NOT GENERATED"}`);
  console.log("");

  console.log("7. Chinese Language:");
  console.log(`   Chinese in responses: ${containsChinese ? "YES" : "NO"}`);
  console.log("");

  // Overall assessment
  const hasToolCalls = totalCalls > 0;
  const hasStageProgression = stageOrder.length > 0;
  const hasQuestions = questionsAsked.length > 0;
  const hasApprovals = aidlcState.approvals.length > 0;
  const hasClaudeDocs = !!(requirementsDoc || userStoriesDoc || applicationDesignDoc);
  const hasHighQualityDocs = (requirementsDoc.length > 500 || userStoriesDoc.length > 500 || applicationDesignDoc.length > 500);

  const score = [hasToolCalls, hasStageProgression, hasQuestions, hasApprovals, hasClaudeDocs, hasHighQualityDocs, containsChinese]
    .filter(Boolean).length;

  console.log(`Overall Score: ${score}/7 criteria met`);
  if (score >= 6) {
    console.log("RESULT: SUCCESS - Hybrid architecture working effectively");
    console.log("  Nova Sonic orchestrates the workflow, Claude generates high-quality specs");
  } else if (score >= 4) {
    console.log("RESULT: PARTIAL SUCCESS - Some hybrid behaviors observed");
  } else {
    console.log("RESULT: NEEDS REVIEW - Limited hybrid architecture compliance");
  }
  console.log("");
}

// --- Entry Point ---
run()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
