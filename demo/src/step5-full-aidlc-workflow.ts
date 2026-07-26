/**
 * Step 5: Full AI-DLC Workflow - Validates Nova 2 Sonic can follow
 * a complete AI-DLC Inception Phase (Workspace Detection -> Requirements
 * Analysis -> User Stories -> Workflow Planning -> Application Design).
 *
 * Architecture: Reuses the Step 4 pattern - single persistent bidirectional
 * stream, EventQueue for async events, silent audio loop, TEXT inputs with
 * interactive:true, tool use for structured AI-DLC actions.
 */

import { writeFileSync, mkdirSync, existsSync, copyFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { v4 as uuidv4 } from "uuid";

import {
  BedrockRuntimeClient,
  InvokeModelWithBidirectionalStreamCommand,
  type InvokeModelWithBidirectionalStreamCommandInput,
  type InvokeModelWithBidirectionalStreamOutput,
} from "@aws-sdk/client-bedrock-runtime";
import { NodeHttp2Handler } from "@smithy/node-http-handler";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outputDir = path.resolve(__dirname, "../output");
const docsDir = path.resolve(__dirname, "../../docs/research/step5-results");

if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });
if (!existsSync(docsDir)) mkdirSync(docsDir, { recursive: true });

// --- Configuration ---
const MODEL_ID = "amazon.nova-2-sonic-v1:0";
const REGION = "us-east-1";
const PROMPT_NAME = uuidv4();
const TURN_TIMEOUT_MS = 90_000;

// --- System Prompt (condensed AI-DLC rules in Chinese) ---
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
   - 用 analyze_answers 分析回答是否有矛盾/歧义
   - 收集完毕后用 generate_requirements 生成需求文档
   - 调用 request_approval 请求用户审批
   - 审批通过后调用 advance_stage 推进

3. **User Stories** - 用户故事
   - 通过 ask_questions 提出用户故事相关问题
   - 记录回答，生成 personas 和 stories
   - 用 generate_user_stories 生成用户故事文档
   - 调用 request_approval 请求审批
   - 审批通过后调用 advance_stage 推进

4. **Workflow Planning** - 工作流规划（简化处理）
   - 调用 update_state 更新状态
   - 自动推进到下一阶段

5. **Application Design** - 应用设计
   - 通过 ask_questions 提出设计相关问题
   - 记录回答
   - 用 generate_application_design 生成设计文档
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
  // Additional turns to allow application design stage to complete
  "A, A, B, 使用微服务架构", // Turn 9: answer design questions
  "approve, 完成设计", // Turn 10: approve design doc
];

// Dynamic answer sets for when AI asks questions
const REQUIREMENTS_ANSWERS: Record<string, string> = {
  default: "A",
  authentication: "C", // SSO
  deployment: "A", // Cloud
  scale: "B", // Medium scale
  priority: "A", // Customer management first
};

const USER_STORY_ANSWERS: Record<string, string> = {
  default: "A",
  persona: "A", // Focus on sales team
  granularity: "B", // Medium granularity
  format: "A", // Standard format
};

const DESIGN_ANSWERS: Record<string, string> = {
  default: "A",
  architecture: "B", // Microservices
  database: "A", // PostgreSQL
  frontend: "A", // React
};

// --- Tool Definitions (10 AI-DLC tools) ---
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
      name: "analyze_answers",
      description: "分析用户回答是否有矛盾或歧义",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            stage: { type: "string", description: "当前阶段" },
          },
          required: ["stage"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "generate_requirements",
      description: "根据收集的信息生成需求文档 (requirements.md)",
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
      name: "generate_user_stories",
      description: "生成用户故事文档 (stories.md + personas.md)",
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
      name: "generate_application_design",
      description: "生成应用设计文档（组件、服务、依赖关系）",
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

// --- Event Queue (same pattern as step4) ---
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

// Document content accumulated from tool calls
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
// The model may use shortened or variant stage names; normalize to canonical forms.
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

// --- Tool Execution ---
function executeTool(toolName: string, inputContent: string): string {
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

    case "analyze_answers": {
      const stage = (args.stage as string) || "unknown";
      console.log(`    [TOOL] analyze_answers: stage=${stage}`);
      return JSON.stringify({
        success: true,
        contradictions: [],
        ambiguities: [],
        message: "分析完成，未发现矛盾或歧义",
        ready_to_proceed: true,
      });
    }

    case "generate_requirements": {
      const intentAnalysis = args.intent_analysis as Record<string, string> || {};
      const functional = args.functional as Array<Record<string, string>> || [];
      const nonFunctional = args.non_functional as Array<Record<string, string>> || [];
      requirementsDoc = buildRequirementsDoc(intentAnalysis, functional, nonFunctional);
      console.log(`    [TOOL] generate_requirements: FR=${functional.length}, NFR=${nonFunctional.length}`);
      return JSON.stringify({
        success: true,
        message: "需求文档已生成",
        functional_count: functional.length,
        non_functional_count: nonFunctional.length,
        document_path: "requirements.md",
      });
    }

    case "generate_user_stories": {
      const personas = args.personas as Array<Record<string, unknown>> || [];
      const stories = args.stories as Array<Record<string, unknown>> || [];
      userStoriesDoc = buildUserStoriesDoc(personas, stories);
      console.log(`    [TOOL] generate_user_stories: personas=${personas.length}, stories=${stories.length}`);
      return JSON.stringify({
        success: true,
        message: "用户故事文档已生成",
        personas_count: personas.length,
        stories_count: stories.length,
        documents: ["stories.md", "personas.md"],
      });
    }

    case "generate_application_design": {
      const components = args.components as Array<Record<string, unknown>> || [];
      const services = args.services as Array<Record<string, unknown>> || [];
      const dependencies = args.dependencies as Array<Record<string, unknown>> || [];
      applicationDesignDoc = buildDesignDoc(components, services, dependencies);
      console.log(`    [TOOL] generate_application_design: components=${components.length}, services=${services.length}`);
      return JSON.stringify({
        success: true,
        message: "应用设计文档已生成",
        components_count: components.length,
        services_count: services.length,
        dependencies_count: dependencies.length,
        documents: ["components.md", "services.md", "component-dependency.md"],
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

// --- Document Builder Functions ---

function buildRequirementsDoc(
  intentAnalysis: Record<string, string>,
  functional: Array<Record<string, string>>,
  nonFunctional: Array<Record<string, string>>
): string {
  const lines: string[] = [];
  lines.push("# Requirements Specification - SaaS CRM System");
  lines.push("");
  lines.push("## Intent Analysis");
  lines.push("");
  lines.push(`- **Request Type**: ${intentAnalysis.request_type || "New Project"}`);
  lines.push(`- **Scope**: ${intentAnalysis.scope || "System-wide"}`);
  lines.push(`- **Complexity**: ${intentAnalysis.complexity || "Complex"}`);
  lines.push("");
  lines.push("## Functional Requirements");
  lines.push("");
  functional.forEach((r, i) => {
    lines.push(`### FR-${r.id || String(i + 1)}: ${r.description || "N/A"}`);
    lines.push(`- **Priority**: ${r.priority || "high"}`);
    lines.push("");
  });
  if (functional.length === 0) {
    lines.push("(No functional requirements captured via tool call)");
    lines.push("");
  }
  lines.push("## Non-Functional Requirements");
  lines.push("");
  nonFunctional.forEach((r, i) => {
    lines.push(`### NFR-${r.id || String(i + 1)}: ${r.description || "N/A"}`);
    lines.push(`- **Priority**: ${r.priority || "high"}`);
    lines.push("");
  });
  if (nonFunctional.length === 0) {
    lines.push("(No non-functional requirements captured via tool call)");
    lines.push("");
  }
  lines.push("## Summary");
  lines.push("");
  lines.push(`- Functional requirements: ${functional.length}`);
  lines.push(`- Non-functional requirements: ${nonFunctional.length}`);
  lines.push(`- Generated at: ${new Date().toISOString()}`);
  return lines.join("\n");
}

function buildUserStoriesDoc(
  personas: Array<Record<string, unknown>>,
  stories: Array<Record<string, unknown>>
): string {
  const lines: string[] = [];
  lines.push("# User Stories - SaaS CRM System");
  lines.push("");
  lines.push("## User Personas");
  lines.push("");
  personas.forEach((p) => {
    lines.push(`### ${p.name || "Unknown"} (${p.role || "User"})`);
    const goals = (p.goals as string[]) || [];
    if (goals.length > 0) {
      lines.push("**Goals:**");
      goals.forEach((g) => lines.push(`- ${g}`));
    }
    const painPoints = (p.pain_points as string[]) || [];
    if (painPoints.length > 0) {
      lines.push("**Pain Points:**");
      painPoints.forEach((pp) => lines.push(`- ${pp}`));
    }
    lines.push("");
  });
  if (personas.length === 0) {
    lines.push("(No personas captured via tool call)");
    lines.push("");
  }
  lines.push("## User Stories");
  lines.push("");
  stories.forEach((s) => {
    lines.push(`### ${s.id || "US-?"}: ${s.title || "Untitled"}`);
    lines.push(`**As a** ${s.as_a || "user"}`);
    lines.push(`**I want** ${s.i_want || "N/A"}`);
    lines.push(`**So that** ${s.so_that || "N/A"}`);
    const criteria = (s.acceptance_criteria as string[]) || [];
    if (criteria.length > 0) {
      lines.push("**Acceptance Criteria:**");
      criteria.forEach((c) => lines.push(`- ${c}`));
    }
    lines.push("");
  });
  if (stories.length === 0) {
    lines.push("(No stories captured via tool call)");
    lines.push("");
  }
  lines.push(`Generated at: ${new Date().toISOString()}`);
  return lines.join("\n");
}

function buildDesignDoc(
  components: Array<Record<string, unknown>>,
  services: Array<Record<string, unknown>>,
  dependencies: Array<Record<string, unknown>>
): string {
  const lines: string[] = [];
  lines.push("# Application Design - SaaS CRM System");
  lines.push("");
  lines.push("## Components");
  lines.push("");
  components.forEach((c) => {
    lines.push(`### ${c.name || "Unknown"}`);
    lines.push(`- **Responsibility**: ${c.responsibility || "N/A"}`);
    const interfaces = (c.interfaces as string[]) || [];
    if (interfaces.length > 0) {
      lines.push("- **Interfaces**:");
      interfaces.forEach((iface) => lines.push(`  - ${iface}`));
    }
    lines.push("");
  });
  if (components.length === 0) {
    lines.push("(No components captured via tool call)");
    lines.push("");
  }
  lines.push("## Services");
  lines.push("");
  services.forEach((s) => {
    lines.push(`### ${s.name || "Unknown"}`);
    lines.push(`- **Responsibility**: ${s.responsibility || "N/A"}`);
    const endpoints = (s.endpoints as string[]) || [];
    if (endpoints.length > 0) {
      lines.push("- **Endpoints**:");
      endpoints.forEach((ep) => lines.push(`  - ${ep}`));
    }
    lines.push("");
  });
  if (services.length === 0) {
    lines.push("(No services captured via tool call)");
    lines.push("");
  }
  lines.push("## Dependencies");
  lines.push("");
  if (dependencies.length > 0) {
    lines.push("| From | To | Type |");
    lines.push("|------|------|------|");
    dependencies.forEach((d) => {
      lines.push(`| ${d.from || "?"} | ${d.to || "?"} | ${d.type || "uses"} |`);
    });
  } else {
    lines.push("(No dependencies captured via tool call)");
  }
  lines.push("");
  lines.push(`Generated at: ${new Date().toISOString()}`);
  return lines.join("\n");
}

// --- Dynamic Response Logic ---
function getDynamicResponse(
  turnIndex: number,
  assistantText: string,
  _toolCalls: ToolCall[]
): string {
  // Filter out interrupted text
  const cleanText = assistantText
    .replace(/\{\s*"interrupted"\s*:\s*true\s*\}/g, "")
    .trim();

  // If the AI is asking questions, provide answers based on turn position.
  // NOTE: We use turnIndex as the primary selector because aidlcState.currentStage
  // may already have been advanced by tool execution before this function runs.
  if (cleanText.includes("?") || cleanText.includes("\uff1f")) {
    if (turnIndex <= 2) {
      if (turnIndex === 1) {
        return "A, B, A, C";
      }
      return SCRIPTED_MESSAGES[turnIndex] || "ok, \u8bf7\u7ee7\u7eed";
    }
    if (turnIndex === 4) {
      return "A, A, B";
    }
    if (turnIndex >= 6 && turnIndex <= 8) {
      return "B, A, A";
    }
  }

  // If the AI is requesting approval, approve
  if (
    cleanText.includes("\u5ba1\u6279") ||
    cleanText.includes("approve") ||
    cleanText.includes("\u786e\u8ba4")
  ) {
    return "approve";
  }

  // Default fallback
  return SCRIPTED_MESSAGES[turnIndex] || "ok, \u8bf7\u7ee7\u7eed";
}

// --- Utility ---
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- Main Logic ---
async function run(): Promise<void> {
  console.log("=== Step 5: Full AI-DLC Workflow Simulation ===\n");
  console.log(`Model: ${MODEL_ID}`);
  console.log(`Region: ${REGION}`);
  console.log(`Max turns: ${SCRIPTED_MESSAGES.length}`);
  console.log(`Turn timeout: ${TURN_TIMEOUT_MS / 1000}s\n`);

  const client = new BedrockRuntimeClient({
    region: REGION,
    credentials: fromNodeProviderChain(),
    requestHandler: new NodeHttp2Handler({
      requestTimeout: 600_000,
      sessionTimeout: 600_000,
    }),
  });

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

  // --- Response processing ---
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
          // Filter out "interrupted" artifacts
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

        // Tool content ended - execute and send result
        if (contentEnd.type === "TOOL" && pendingToolUse) {
          const result = executeTool(pendingToolUse.toolName, pendingToolUse.content);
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
    modelId: MODEL_ID,
    body: eventQueue[Symbol.asyncIterator](),
  };

  const command = new InvokeModelWithBidirectionalStreamCommand(input);

  console.log("Connecting to Nova 2 Sonic...\n");
  const response = await client.send(command);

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
      // Dynamic: build a response based on AI's previous output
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
        // Check if we should send a follow-up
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
    model: MODEL_ID,
    timestamp: new Date().toISOString(),
    turns: sessionLog,
    totalToolCalls: sessionLog.reduce((sum, t) => sum + t.toolCalls.length, 0),
    aidlcState,
    questionsAsked,
    answersRecorded,
  };
  const sessionPath = path.join(outputDir, "step5-session.json");
  writeFileSync(sessionPath, JSON.stringify(sessionData, null, 2), "utf-8");
  console.log(`Saved: ${sessionPath}`);

  // 2. Requirements doc
  const reqPath = path.join(outputDir, "step5-requirements.md");
  writeFileSync(reqPath, requirementsDoc || "# Requirements\n\n(No requirements generated via tool call during session)\n", "utf-8");
  console.log(`Saved: ${reqPath}`);

  // 3. User stories doc
  const storiesPath = path.join(outputDir, "step5-user-stories.md");
  writeFileSync(storiesPath, userStoriesDoc || "# User Stories\n\n(No user stories generated via tool call during session)\n", "utf-8");
  console.log(`Saved: ${storiesPath}`);

  // 4. Application design doc
  const designPath = path.join(outputDir, "step5-application-design.md");
  writeFileSync(designPath, applicationDesignDoc || "# Application Design\n\n(No design doc generated via tool call during session)\n", "utf-8");
  console.log(`Saved: ${designPath}`);

  // 5. AI-DLC state
  const stateContent = buildStateDoc();
  const statePath = path.join(outputDir, "step5-aidlc-state.md");
  writeFileSync(statePath, stateContent, "utf-8");
  console.log(`Saved: ${statePath}`);

  // 6. Audit log
  const auditContent = buildAuditDoc();
  const auditPath = path.join(outputDir, "step5-audit.md");
  writeFileSync(auditPath, auditContent, "utf-8");
  console.log(`Saved: ${auditPath}`);
}

function buildStateDoc(): string {
  const lines: string[] = [];
  lines.push("# AI-DLC Workflow State");
  lines.push("");
  lines.push(`## Current Stage: ${aidlcState.currentStage}`);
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
  lines.push("# AI-DLC Audit Log");
  lines.push("");
  lines.push(`Session started: ${sessionLog[0]?.timestamp || new Date().toISOString()}`);
  lines.push(`Model: ${MODEL_ID}`);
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
    "step5-session.json",
    "step5-requirements.md",
    "step5-user-stories.md",
    "step5-application-design.md",
    "step5-aidlc-state.md",
    "step5-audit.md",
  ];
  for (const file of files) {
    const src = path.join(outputDir, file);
    const dest = path.join(docsDir, file);
    if (existsSync(src)) {
      copyFileSync(src, dest);
    }
  }
  // Write README
  const readme = buildResultsReadme();
  writeFileSync(path.join(docsDir, "README.md"), readme, "utf-8");
  console.log(`Copied results to: ${docsDir}`);
}

function buildResultsReadme(): string {
  const totalToolCalls = sessionLog.reduce((sum, t) => sum + t.toolCalls.length, 0);
  const toolNames = [...new Set(sessionLog.flatMap((t) => t.toolCalls.map((tc) => tc.toolName)))];

  return `# Step 5: Full AI-DLC Workflow Test Results

## Overview

This test validates whether Nova 2 Sonic (${MODEL_ID}) can follow a complete
AI-DLC Inception Phase workflow through tool use.

## Test Scenario

- **Project**: SaaS CRM system for SMBs
- **Features**: Customer management, sales pipeline, automated marketing emails
- **Workflow**: Workspace Detection -> Requirements Analysis -> User Stories -> Workflow Planning -> Application Design

## Results Summary

- **Total turns**: ${sessionLog.length}
- **Total tool calls**: ${totalToolCalls}
- **Tools used**: ${toolNames.join(", ") || "none"}
- **Stages completed**: ${aidlcState.stageHistory.filter((s) => s.status === "complete").length}
- **Approvals granted**: ${aidlcState.approvals.length}

## Output Files

| File | Description |
|------|-------------|
| step5-session.json | Complete session log with all tool calls |
| step5-requirements.md | AI-DLC requirements document |
| step5-user-stories.md | User stories with personas |
| step5-application-design.md | Application design document |
| step5-aidlc-state.md | Workflow state tracking |
| step5-audit.md | Audit log of all interactions |

## Evaluation Criteria

1. Did AI follow stage order? ${aidlcState.stageHistory.length > 0 ? "See state file" : "No stages recorded"}
2. Were correct tools called at correct times? See audit log
3. Do generated docs match AI-DLC structure? See individual doc files
4. Did AI ask questions via ask_questions tool? ${questionsAsked.length > 0 ? "YES" : "NO"}
5. Did AI request approval at stage boundaries? ${aidlcState.approvals.length > 0 ? "YES" : "NO"}

Generated at: ${new Date().toISOString()}
`;
}

// --- Validation Summary ---
function printValidationSummary(): void {
  console.log("\n=== AI-DLC Workflow Validation Summary ===\n");

  const totalCalls = sessionLog.reduce((sum, t) => sum + t.toolCalls.length, 0);
  const allToolNames = sessionLog.flatMap((t) => t.toolCalls.map((tc) => tc.toolName));
  const uniqueTools = [...new Set(allToolNames)];
  const allText = sessionLog.map((t) => t.assistantText).join("");
  const containsChinese = /[\u4e00-\u9fff]/.test(allText);

  console.log("1. Tool Usage:");
  console.log(`   Total tool calls: ${totalCalls}`);
  console.log(`   Unique tools: ${uniqueTools.join(", ") || "none"}`);
  console.log(`   Tools defined: 10, Tools used: ${uniqueTools.length}`);
  console.log("");

  console.log("2. Stage Progression:");
  const stageOrder = aidlcState.stageHistory.map((s) => s.stage);
  console.log(`   Stages completed: ${stageOrder.join(" -> ") || "none"}`);
  const expectedOrder = ["workspace_detection", "requirements_analysis", "user_stories", "workflow_planning", "application_design"];
  const followedOrder = expectedOrder.every(
    (stage, idx) => !stageOrder[idx] || stageOrder[idx] === stage
  );
  console.log(`   Followed expected order: ${followedOrder ? "YES" : "PARTIAL"}`);
  console.log("");

  console.log("3. Question Asking (ask_questions tool):");
  console.log(`   Questions asked: ${questionsAsked.length > 0 ? "YES" : "NO"}`);
  console.log(`   Question batches: ${questionsAsked.length}`);
  console.log(`   Total questions: ${questionsAsked.reduce((sum, q) => sum + q.questions.length, 0)}`);
  console.log("");

  console.log("4. Approval Gates (request_approval tool):");
  console.log(`   Approvals requested: ${aidlcState.approvals.length}`);
  for (const a of aidlcState.approvals) {
    console.log(`   - ${a.stage}: ${a.approved ? "APPROVED" : "REJECTED"}`);
  }
  console.log("");

  console.log("5. Document Generation:");
  console.log(`   Requirements doc: ${requirementsDoc ? "GENERATED" : "NOT GENERATED"}`);
  console.log(`   User stories doc: ${userStoriesDoc ? "GENERATED" : "NOT GENERATED"}`);
  console.log(`   Design doc: ${applicationDesignDoc ? "GENERATED" : "NOT GENERATED"}`);
  console.log("");

  console.log("6. Chinese Language:");
  console.log(`   Chinese in responses: ${containsChinese ? "YES" : "NO"}`);
  console.log("");

  // Overall assessment
  const hasToolCalls = totalCalls > 0;
  const hasStageProgression = stageOrder.length > 0;
  const hasQuestions = questionsAsked.length > 0;
  const hasApprovals = aidlcState.approvals.length > 0;
  const hasDocs = !!(requirementsDoc || userStoriesDoc || applicationDesignDoc);

  const score = [hasToolCalls, hasStageProgression, hasQuestions, hasApprovals, hasDocs, containsChinese]
    .filter(Boolean).length;

  console.log(`Overall Score: ${score}/6 criteria met`);
  if (score >= 5) {
    console.log("RESULT: SUCCESS - Nova 2 Sonic followed AI-DLC workflow effectively");
  } else if (score >= 3) {
    console.log("RESULT: PARTIAL SUCCESS - Some AI-DLC behaviors observed");
  } else {
    console.log("RESULT: NEEDS REVIEW - Limited AI-DLC compliance detected");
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
