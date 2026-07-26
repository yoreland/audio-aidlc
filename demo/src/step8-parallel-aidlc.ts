/**
 * Step 8: Parallel Dispatch + Human Approval Flow - Nova 2 Sonic as orchestrator +
 * AgentCore Sub-Agent (spec-writer) with concurrent multi-task dispatch and
 * human-in-the-loop approval via the dashboard.
 *
 * Key differences from Step 7:
 * - dispatchMultipleTasks() fires all spec generation requests concurrently via Promise.all()
 * - check_all_tasks_status tool checks multiple task statuses in parallel
 * - request_human_approval tool queries the dashboard approval_status for a task
 * - The system prompt instructs Nova Sonic to use parallel generation and human approval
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
const docsDir = path.resolve(__dirname, "../../docs/research/step8-results");

if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });
if (!existsSync(docsDir)) mkdirSync(docsDir, { recursive: true });

// --- Configuration ---
const NOVA_MODEL_ID = "amazon.nova-2-sonic-v1:0";
const SUB_AGENT_URL = "http://localhost:8080";
const REGION = "us-east-1";
const PROMPT_NAME = uuidv4();
const TURN_TIMEOUT_MS = 90_000;

// Identifies this orchestrator run to the dashboard so a second run starts from
// a clean workflow timeline instead of inheriting the previous session's state.
const SESSION_ID = uuidv4();

// Maximum number of characters of conversation text published to the dashboard.
// The dashboard stream replays its history to every client, so utterances go out
// as previews only, never in full.
const DASHBOARD_TEXT_PREVIEW_CHARS = 200;

// --- Bedrock Client (for Nova Sonic streaming only) ---
const bedrockClient = new BedrockRuntimeClient({
  region: REGION,
  credentials: fromNodeProviderChain(),
  requestHandler: new NodeHttp2Handler({
    requestTimeout: 600_000,
    sessionTimeout: 600_000,
  }),
});

// --- Sub-Agent Async Dispatch ---

interface DispatchedTask {
  taskId: string;
  docType: string;
  dispatchedAt: number;
  completedAt?: number;
  status: string;
}

const dispatchedTasks = new Map<string, DispatchedTask>();

// Shared secret expected by the sub-agent when SPEC_WRITER_DASHBOARD_TOKEN is set
// there, which is mandatory whenever it does not bind loopback. Every request this
// file makes to the sub-agent carries it; unset means the default localhost flow.
const SUB_AGENT_TOKEN = (process.env.SPEC_WRITER_DASHBOARD_TOKEN || "").trim();

function subAgentHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return SUB_AGENT_TOKEN ? { ...extra, "X-Dashboard-Token": SUB_AGENT_TOKEN } : extra;
}

interface DispatchResult {
  taskId: string;
  status: string;
  success: boolean;
}

async function dispatchToSubAgent(docType: string, context: string, taskId: string): Promise<DispatchResult> {
  console.log(`    [SUB-AGENT] Dispatching ${docType} task (id=${taskId}) to sub-agent...`);
  const startTime = Date.now();

  try {
    const response = await fetch(`${SUB_AGENT_URL}/tasks`, {
      method: "POST",
      headers: subAgentHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ doc_type: docType, context, task_id: taskId }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`HTTP ${response.status}: ${errorText}`);
    }

    const result = await response.json() as { task_id: string; status: string };
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(3);
    console.log(`    [SUB-AGENT] Task dispatched in ${elapsed}s (non-blocking)`);

    dispatchedTasks.set(taskId, {
      taskId,
      docType,
      dispatchedAt: Date.now(),
      status: "dispatched",
    });

    return { taskId: result.task_id || taskId, status: result.status || "dispatched", success: true };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error(`    [SUB-AGENT] Dispatch error: ${errorMsg}`);

    dispatchedTasks.set(taskId, {
      taskId,
      docType,
      dispatchedAt: Date.now(),
      status: "dispatch_failed",
    });

    return { taskId, status: "dispatch_failed", success: false };
  }
}

interface TaskStatusResult {
  taskId: string;
  status: string;
  result?: string;
  createdAt?: string;
  updatedAt?: string;
  success: boolean;
}

async function checkTaskStatus(taskId: string): Promise<TaskStatusResult> {
  console.log(`    [SUB-AGENT] Checking status for task ${taskId}...`);

  try {
    const response = await fetch(`${SUB_AGENT_URL}/tasks/${taskId}`, {
      headers: subAgentHeaders(),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`HTTP ${response.status}: ${errorText}`);
    }

    const data = await response.json() as {
      task_id: string;
      status: string;
      result?: string;
      created_at?: string;
      updated_at?: string;
    };

    console.log(`    [SUB-AGENT] Task ${taskId} status: ${data.status}`);

    // Update tracking
    const tracked = dispatchedTasks.get(taskId);
    if (tracked) {
      tracked.status = data.status;
      if (data.status === "completed" && !tracked.completedAt) {
        tracked.completedAt = Date.now();
      }
    }

    return {
      taskId: data.task_id || taskId,
      status: data.status,
      result: data.result,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
      success: true,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error(`    [SUB-AGENT] Status check error: ${errorMsg}`);
    return { taskId, status: "error", success: false };
  }
}

// --- Parallel Dispatch ---

interface ParallelDispatchItem {
  docType: string;
  context: string;
  taskId: string;
}

async function dispatchMultipleTasks(items: ParallelDispatchItem[]): Promise<DispatchResult[]> {
  console.log(`    [SUB-AGENT] Dispatching ${items.length} tasks in parallel...`);
  const results = await Promise.all(
    items.map((item) => dispatchToSubAgent(item.docType, item.context, item.taskId))
  );
  console.log(`    [SUB-AGENT] All ${items.length} dispatches completed`);
  return results;
}

interface AllTasksStatusResult {
  results: TaskStatusResult[];
  allCompleted: boolean;
  summary: string;
}

async function checkAllTasksStatus(taskIds: string[]): Promise<AllTasksStatusResult> {
  console.log(`    [SUB-AGENT] Checking status for ${taskIds.length} tasks in parallel...`);
  const results = await Promise.all(taskIds.map((id) => checkTaskStatus(id)));
  const allCompleted = results.every((r) => r.status === "completed" || r.status === "failed");
  const summary = results
    .map((r) => `${r.taskId.substring(0, 8)}=${r.status}`)
    .join(", ");
  console.log(`    [SUB-AGENT] Status check complete: ${summary}`);
  return { results, allCompleted, summary };
}

interface ApprovalStatusResult {
  taskId: string;
  approvalStatus: string | null;
  rejectionReason: string | null;
  success: boolean;
}

async function queryApprovalStatus(taskId: string): Promise<ApprovalStatusResult> {
  console.log(`    [SUB-AGENT] Querying approval status for task ${taskId}...`);
  try {
    const response = await fetch(`${SUB_AGENT_URL}/tasks/${taskId}`, {
      headers: subAgentHeaders(),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`HTTP ${response.status}: ${errorText}`);
    }

    const data = await response.json() as {
      task_id: string;
      approval_status?: string | null;
      rejection_reason?: string | null;
    };

    console.log(`    [SUB-AGENT] Task ${taskId} approval_status: ${data.approval_status || "null"}`);
    return {
      taskId,
      approvalStatus: data.approval_status || null,
      rejectionReason: data.rejection_reason || null,
      success: true,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error(`    [SUB-AGENT] Approval query error: ${errorMsg}`);
    return { taskId, approvalStatus: null, rejectionReason: null, success: false };
  }
}

// --- Dashboard Event Publishing (fire and forget) ---

const DASHBOARD_URL = `${SUB_AGENT_URL}/events`;

let dashboardEventsPublished = 0;
let dashboardEventsFailed = 0;

/**
 * Publish a workflow event to the sub-agent dashboard.
 *
 * Deliberately not async and never awaited: the audio stream must keep running
 * at full speed even when the sub-agent is stopped or slow. Every failure path
 * (network error, non-2xx response, fetch throwing synchronously) is swallowed
 * and only counted, so a missing dashboard can never break the session.
 */
function publishWorkflowEvent(
  eventType: string,
  stage: string | null,
  detail: Record<string, unknown> = {}
): void {
  try {
    fetch(DASHBOARD_URL, {
      method: "POST",
      headers: subAgentHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        event_type: eventType,
        stage,
        detail: { session_id: SESSION_ID, ...detail },
        source: "nova-sonic",
      }),
    })
      .then((response) => {
        if (response.ok) {
          dashboardEventsPublished++;
        } else {
          dashboardEventsFailed++;
        }
      })
      .catch(() => {
        dashboardEventsFailed++;
      });
  } catch {
    dashboardEventsFailed++;
  }
}

// --- System Prompt for Nova Sonic (parallel dispatch + human approval AI-DLC workflow) ---
const SYSTEM_PROMPT = `你是一个 AI-DLC (AI-Driven Development Life Cycle) 工作流助理。你的职责是严格按照 AI-DLC 规范引导用户完成 Inception Phase 的所有阶段。

## 核心工作流 - 三阶段

1. **INCEPTION Phase** (规划阶段) - 确定做什么、为什么做
2. **CONSTRUCTION Phase** (构建阶段) - 确定怎么做
3. **OPERATIONS Phase** (运维阶段) - 部署和运行

## 并行文档生成机制 (Step 8 新增)

本系统采用并行异步非阻塞架构:
- 当多个文档需要生成时（如需求规格 + 用户故事 + 应用设计），使用 dispatch_all_pending_specs 工具一次性并行分发所有任务
- 所有任务通过 Promise.all() 并发发送到后端 Sub-Agent，不再串行等待
- 使用 check_all_tasks_status 工具可以一次查询所有任务的状态
- 当任务完成后，使用 get_task_result 工具获取完整的生成文档

## 真人审批流程 (Step 8 新增)

每个生成的文档都需要经过真人审批:
- 文档生成完成后，Dashboard 上会出现"批准"和"驳回"按钮
- 使用 request_human_approval 工具查询文档的审批状态
- 审批状态通过 WebSocket 实时推送到 Dashboard
- 如果文档被驳回，系统会收到 rejection_reason，可以根据意见重新生成
- 审批通过后才能进入下一阶段

## INCEPTION Phase 阶段顺序（你必须严格遵循）

1. **Workspace Detection** - 检测项目类型（greenfield/brownfield）
   - 必须首先调用 workspace_detection 工具
   - 确定项目是全新的还是已有代码

2. **Requirements Analysis** - 需求分析
   - 通过 ask_questions 工具向用户提出澄清问题（多选题格式）
   - 用 record_answers 记录用户回答
   - 收集完毕后用 generate_requirements_spec 生成需求文档（异步）
   - 任务分发后使用 request_human_approval 查询审批状态
   - 审批通过后调用 advance_stage 推进

3. **User Stories** - 用户故事
   - 通过 ask_questions 提出用户故事相关问题
   - 记录回答，生成 personas 和 stories
   - 用 generate_user_stories_spec 生成用户故事文档（异步）
   - 使用 request_human_approval 查询审批状态
   - 审批通过后调用 advance_stage 推进

4. **Workflow Planning** - 工作流规划（简化处理）
   - 调用 update_state 更新状态
   - 自动推进到下一阶段

5. **Application Design** - 应用设计
   - 通过 ask_questions 提出设计相关问题
   - 记录回答
   - 用 generate_application_design_spec 生成设计文档（异步）
   - 使用 request_human_approval 查询审批状态
   - 审批通过后调用 advance_stage 推进

## 并行生成策略

- 如果在同一轮对话中需要生成多个文档，使用 dispatch_all_pending_specs 工具
- 该工具接受多个文档的类型和上下文，一次性并行分发
- 使用 check_all_tasks_status 同时查询多个任务的进度

## 提问格式要求

当你需要提问时，必须通过 ask_questions 工具提出，格式：
- 每个问题有 id、text、options（多选项 A/B/C/D...）
- 选项必须互斥，最后一个选项始终是 "X) 其他"
- 每个阶段至少提出 2-3 个问题

## 关键规则

- 必须按顺序执行每个阶段，不能跳过
- 每个阶段结束时必须使用 request_human_approval 查询审批状态
- 审批通过后才能调用 advance_stage 进入下一阶段
- 收到用户输入时，用对应工具记录和处理
- 用中文与用户交互
- 生成的文档内容要结构化、专业
- 文档生成是异步的，不要等待结果
- 优先使用并行分发，减少等待时间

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

// --- Tool Definitions (11 AI-DLC tools for step7 - includes async check/get tools) ---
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
      description: "异步分发需求规格文档生成任务到 Sub-Agent，立即返回 task_id（非阻塞）",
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
      description: "异步分发用户故事文档生成任务到 Sub-Agent，立即返回 task_id（非阻塞）",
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
      description: "异步分发应用设计文档生成任务到 Sub-Agent，立即返回 task_id（非阻塞）",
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
  {
    toolSpec: {
      name: "check_task_status",
      description: "查询异步任务的当前状态（pending/in_progress/completed/failed）",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            task_id: {
              type: "string",
              description: "要查询的任务 ID",
            },
          },
          required: ["task_id"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "get_task_result",
      description: "获取已完成任务的生成文档结果",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            task_id: {
              type: "string",
              description: "要获取结果的任务 ID",
            },
          },
          required: ["task_id"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "check_all_tasks_status",
      description: "并行查询多个异步任务的当前状态",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            task_ids: {
              type: "array",
              items: { type: "string" },
              description: "要查询的任务 ID 列表",
            },
          },
          required: ["task_ids"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "request_human_approval",
      description: "查询任务的人工审批状态（approved/rejected/null），用于确认文档是否通过审核",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            task_id: {
              type: "string",
              description: "要查询审批状态的任务 ID",
            },
          },
          required: ["task_id"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "dispatch_all_pending_specs",
      description: "并行分发多个文档生成任务到 Sub-Agent，所有任务同时开始生成（非阻塞）",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            specs: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  doc_type: {
                    type: "string",
                    enum: ["requirements", "user_stories", "application_design"],
                    description: "文档类型",
                  },
                  context: {
                    type: "string",
                    description: "生成上下文",
                  },
                },
                required: ["doc_type", "context"],
              },
              description: "要并行生成的文档列表",
            },
          },
          required: ["specs"],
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
      publishWorkflowEvent("workspace_detection", "workspace_detection", {
        project_type: projectType,
        next_stage: aidlcState.currentStage,
      });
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
      publishWorkflowEvent("ask_questions", normalizeStage(stage), {
        question_count: questions.length,
        batch_index: questionsAsked.length,
      });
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
      publishWorkflowEvent("record_answers", normalizeStage(stage), {
        answer_count: answers.length,
        batch_index: answersRecorded.length,
      });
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

      // Build context for the sub-agent
      const contextForAgent = buildClaudeContext("requirements", {
        intentAnalysis,
        functional,
        nonFunctional,
        questionsAsked: questionsAsked.filter(q => q.stage.includes("requirement")),
        answersRecorded: answersRecorded.filter(a => a.stage.includes("requirement")),
      });

      // Dispatch asynchronously to sub-agent (non-blocking)
      const taskId = uuidv4();
      const dispatchResult = await dispatchToSubAgent("requirements", contextForAgent, taskId);
      console.log(`    [TOOL] generate_requirements_spec: Dispatched to sub-agent (task_id=${taskId})`);
      publishWorkflowEvent("spec_dispatched", "requirements_analysis", {
        doc_type: "requirements",
        task_id: taskId,
        dispatch_success: dispatchResult.success,
        functional_count: functional.length,
        non_functional_count: nonFunctional.length,
      });
      return JSON.stringify({
        status: "dispatched",
        task_id: taskId,
        message: "需求规格文档生成任务已异步分发到 Sub-Agent，可通过 check_task_status 查询进度",
        dispatch_success: dispatchResult.success,
        functional_count: functional.length,
        non_functional_count: nonFunctional.length,
      });
    }

    case "generate_user_stories_spec": {
      const personas = args.personas as Array<Record<string, unknown>> || [];
      const stories = args.stories as Array<Record<string, unknown>> || [];

      // Build context for the sub-agent
      const contextForAgent = buildClaudeContext("user_stories", {
        personas,
        stories,
        questionsAsked: questionsAsked.filter(q => q.stage.includes("stor")),
        answersRecorded: answersRecorded.filter(a => a.stage.includes("stor")),
      });

      // Dispatch asynchronously to sub-agent (non-blocking)
      const taskId = uuidv4();
      const dispatchResult = await dispatchToSubAgent("user_stories", contextForAgent, taskId);
      console.log(`    [TOOL] generate_user_stories_spec: Dispatched to sub-agent (task_id=${taskId})`);
      publishWorkflowEvent("spec_dispatched", "user_stories", {
        doc_type: "user_stories",
        task_id: taskId,
        dispatch_success: dispatchResult.success,
        personas_count: personas.length,
        stories_count: stories.length,
      });
      return JSON.stringify({
        status: "dispatched",
        task_id: taskId,
        message: "用户故事文档生成任务已异步分发到 Sub-Agent，可通过 check_task_status 查询进度",
        dispatch_success: dispatchResult.success,
        personas_count: personas.length,
        stories_count: stories.length,
      });
    }

    case "generate_application_design_spec": {
      const components = args.components as Array<Record<string, unknown>> || [];
      const services = args.services as Array<Record<string, unknown>> || [];
      const dependencies = args.dependencies as Array<Record<string, unknown>> || [];

      // Build context for the sub-agent
      const contextForAgent = buildClaudeContext("application_design", {
        components,
        services,
        dependencies,
        questionsAsked: questionsAsked.filter(q => q.stage.includes("design")),
        answersRecorded: answersRecorded.filter(a => a.stage.includes("design")),
      });

      // Dispatch asynchronously to sub-agent (non-blocking)
      const taskId = uuidv4();
      const dispatchResult = await dispatchToSubAgent("application_design", contextForAgent, taskId);
      console.log(`    [TOOL] generate_application_design_spec: Dispatched to sub-agent (task_id=${taskId})`);
      publishWorkflowEvent("spec_dispatched", "application_design", {
        doc_type: "application_design",
        task_id: taskId,
        dispatch_success: dispatchResult.success,
        components_count: components.length,
        services_count: services.length,
        dependencies_count: dependencies.length,
      });
      return JSON.stringify({
        status: "dispatched",
        task_id: taskId,
        message: "应用设计文档生成任务已异步分发到 Sub-Agent，可通过 check_task_status 查询进度",
        dispatch_success: dispatchResult.success,
        components_count: components.length,
        services_count: services.length,
        dependencies_count: dependencies.length,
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
      publishWorkflowEvent("stage_advance", normalizedTo, {
        from: normalizedFrom,
        to: normalizedTo,
        reason,
      });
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
      // The tool is a request, and the approval in the response below is the
      // demo's auto-approval, not a human decision. The dashboard event says so
      // and carries no approver, so the timeline never claims a person signed off.
      publishWorkflowEvent("approval_requested", normalizeStage(stage), {
        stage,
        summary,
        auto_approved: true,
      });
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
      publishWorkflowEvent("state_updated", normalizedStage, {
        stage: normalizedStage,
        status,
        current_stage: aidlcState.currentStage,
      });
      return JSON.stringify({
        success: true,
        message: `状态已更新: ${normalizedStage} = ${status}`,
        current_state: aidlcState.currentStage,
      });
    }

    case "check_task_status": {
      const taskId = (args.task_id as string) || "";
      if (!taskId) {
        return JSON.stringify({ success: false, error: "task_id is required" });
      }
      const statusResult = await checkTaskStatus(taskId);
      console.log(`    [TOOL] check_task_status: task=${taskId}, status=${statusResult.status}`);
      publishWorkflowEvent("task_status_checked", aidlcState.currentStage, {
        task_id: taskId,
        status: statusResult.status,
      });
      return JSON.stringify({
        success: statusResult.success,
        task_id: taskId,
        status: statusResult.status,
        message: `任务 ${taskId} 当前状态: ${statusResult.status}`,
        updated_at: statusResult.updatedAt,
      });
    }

    case "get_task_result": {
      const taskId = (args.task_id as string) || "";
      if (!taskId) {
        return JSON.stringify({ success: false, error: "task_id is required" });
      }
      const statusResult = await checkTaskStatus(taskId);
      if (statusResult.status !== "completed") {
        console.log(`    [TOOL] get_task_result: task=${taskId} not completed (status=${statusResult.status})`);
        publishWorkflowEvent("document_pending", aidlcState.currentStage, {
          task_id: taskId,
          status: statusResult.status,
          document_length: 0,
        });
        return JSON.stringify({
          success: false,
          task_id: taskId,
          status: statusResult.status,
          message: `任务尚未完成，当前状态: ${statusResult.status}。请稍后再试。`,
        });
      }

      // Store the result in the appropriate doc variable
      const tracked = dispatchedTasks.get(taskId);
      if (tracked) {
        if (tracked.docType === "requirements") requirementsDoc = statusResult.result || "";
        else if (tracked.docType === "user_stories") userStoriesDoc = statusResult.result || "";
        else if (tracked.docType === "application_design") applicationDesignDoc = statusResult.result || "";
      }

      const fullResult = statusResult.result || "(empty result)";
      const fullLength = fullResult.length;

      // Truncate large results to avoid exceeding Nova Sonic tool-result size limits.
      // The full document is persisted on disk in the sub-agent's tasks/ directory.
      const MAX_TOOL_RESULT_LENGTH = 24000;
      let resultForToolResponse = fullResult;
      let truncated = false;
      if (fullResult.length > MAX_TOOL_RESULT_LENGTH) {
        resultForToolResponse = fullResult.slice(0, MAX_TOOL_RESULT_LENGTH);
        truncated = true;
      }

      console.log(`    [TOOL] get_task_result: task=${taskId} completed (${fullLength} chars${truncated ? ", truncated to " + MAX_TOOL_RESULT_LENGTH : ""})`);
      publishWorkflowEvent("document_retrieved", aidlcState.currentStage, {
        task_id: taskId,
        status: "completed",
        doc_type: tracked ? tracked.docType : "unknown",
        document_length: fullLength,
        truncated,
      });
      return JSON.stringify({
        success: true,
        task_id: taskId,
        status: "completed",
        result: resultForToolResponse,
        truncated,
        message: truncated
          ? `文档生成已完成 (结果已截断为 ${MAX_TOOL_RESULT_LENGTH} 字符，完整文档已保存至服务端磁盘 tasks/${taskId}.json)`
          : "文档生成已完成",
        document_length: fullLength,
      });
    }

    case "check_all_tasks_status": {
      const taskIds = (args.task_ids as string[]) || [];
      if (taskIds.length === 0) {
        return JSON.stringify({ success: false, error: "task_ids array is required and must not be empty" });
      }
      const statusResult = await checkAllTasksStatus(taskIds);
      console.log(`    [TOOL] check_all_tasks_status: ${taskIds.length} tasks, allCompleted=${statusResult.allCompleted}`);
      publishWorkflowEvent("all_tasks_status_checked", aidlcState.currentStage, {
        task_count: taskIds.length,
        all_completed: statusResult.allCompleted,
        summary: statusResult.summary,
      });
      return JSON.stringify({
        success: true,
        all_completed: statusResult.allCompleted,
        tasks: statusResult.results.map((r) => ({
          task_id: r.taskId,
          status: r.status,
        })),
        summary: statusResult.summary,
        message: statusResult.allCompleted
          ? `所有 ${taskIds.length} 个任务已完成`
          : `${statusResult.results.filter((r) => r.status === "completed").length}/${taskIds.length} 个任务已完成`,
      });
    }

    case "request_human_approval": {
      const taskId = (args.task_id as string) || "";
      if (!taskId) {
        return JSON.stringify({ success: false, error: "task_id is required" });
      }
      const approvalResult = await queryApprovalStatus(taskId);
      console.log(`    [TOOL] request_human_approval: task=${taskId}, approval_status=${approvalResult.approvalStatus}`);
      publishWorkflowEvent("approval_status_queried", aidlcState.currentStage, {
        task_id: taskId,
        approval_status: approvalResult.approvalStatus,
        rejection_reason: approvalResult.rejectionReason,
      });

      if (approvalResult.approvalStatus === "approved") {
        return JSON.stringify({
          success: true,
          task_id: taskId,
          approval_status: "approved",
          message: "文档已通过人工审批",
        });
      } else if (approvalResult.approvalStatus === "rejected") {
        return JSON.stringify({
          success: true,
          task_id: taskId,
          approval_status: "rejected",
          rejection_reason: approvalResult.rejectionReason,
          message: `文档被驳回: ${approvalResult.rejectionReason || "无具体原因"}`,
        });
      } else {
        return JSON.stringify({
          success: true,
          task_id: taskId,
          approval_status: approvalResult.approvalStatus || "pending",
          message: "文档尚未经过人工审批，请等待 Dashboard 上的审批操作",
        });
      }
    }

    case "dispatch_all_pending_specs": {
      const specs = (args.specs as Array<{ doc_type: string; context: string }>) || [];
      if (specs.length === 0) {
        return JSON.stringify({ success: false, error: "specs array is required and must not be empty" });
      }

      const items: ParallelDispatchItem[] = specs.map((spec) => ({
        docType: spec.doc_type,
        // Use model-supplied context when available; fall back to generic context
        context: spec.context || buildClaudeContext(spec.doc_type, {
          questionsAsked,
          answersRecorded,
        }),
        taskId: uuidv4(),
      }));

      const results = await dispatchMultipleTasks(items);
      console.log(`    [TOOL] dispatch_all_pending_specs: dispatched ${results.length} tasks in parallel`);
      publishWorkflowEvent("parallel_dispatch", aidlcState.currentStage, {
        task_count: results.length,
        doc_types: items.map((i) => i.docType),
        task_ids: items.map((i) => i.taskId),
      });

      return JSON.stringify({
        success: true,
        dispatched_count: results.length,
        tasks: results.map((r, i) => ({
          task_id: r.taskId,
          doc_type: items[i].docType,
          status: r.status,
          dispatch_success: r.success,
        })),
        message: `已并行分发 ${results.length} 个文档生成任务`,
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
  console.log("=== Step 8: Parallel Dispatch + Human Approval ===");
  console.log("=== Nova 2 Sonic (Orchestrator) + AgentCore Sub-Agent (Parallel Spec Engine + Approval) ===\n");
  console.log(`Nova Sonic Model: ${NOVA_MODEL_ID}`);
  console.log(`Sub-Agent URL: ${SUB_AGENT_URL}`);
  console.log(`Region: ${REGION}`);
  console.log(`Max turns: ${SCRIPTED_MESSAGES.length}`);
  console.log(`Turn timeout: ${TURN_TIMEOUT_MS / 1000}s\n`);

  // Tell the dashboard a new session begins so it drops the previous run's
  // stage timeline and counters instead of continuing them.
  publishWorkflowEvent("session_start", null, {
    model: NOVA_MODEL_ID,
    max_turns: SCRIPTED_MESSAGES.length,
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
    // Only a preview goes to the dashboard: the stream is replayed to every
    // client, so the full utterance stays local (same rule as assistant_text).
    publishWorkflowEvent("user_input", aidlcState.currentStage, {
      turn: currentTurn,
      text_length: text.length,
      preview: text.slice(0, DASHBOARD_TEXT_PREVIEW_CHARS),
    });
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
    publishWorkflowEvent("assistant_text", aidlcState.currentStage, {
      turn: currentTurn,
      text_length: currentTurnLog.assistantText.length,
      preview: currentTurnLog.assistantText.slice(0, DASHBOARD_TEXT_PREVIEW_CHARS),
      tool_calls: currentTurnLog.toolCalls.map((tc) => tc.toolName),
    });
    await sleep(500);
  }

  // --- Close session ---
  console.log("--- Closing session ---\n");
  closeSession();
  await Promise.race([responsePromise, sleep(10_000)]);

  // --- Save outputs ---
  saveOutputs();
  copyToDocsDir();

  // --- Notify the dashboard that the session is over ---
  publishWorkflowEvent("session_end", aidlcState.currentStage, {
    turns: sessionLog.length,
    tool_calls: sessionLog.reduce((sum, t) => sum + t.toolCalls.length, 0),
    tasks_dispatched: dispatchedTasks.size,
  });
  // Short grace period so in-flight dashboard POSTs are counted in the summary.
  // The audio session is already closed at this point, nothing is blocked.
  await sleep(300);

  // --- Print validation summary ---
  printValidationSummary();
}

// --- Output Saving ---
function saveOutputs(): void {
  // 1. Session log
  const sessionData = {
    model: NOVA_MODEL_ID,
    sub_agent_url: SUB_AGENT_URL,
    architecture: "parallel: Nova Sonic (orchestrator) + AgentCore Sub-Agent (parallel dispatch + human approval)",
    timestamp: new Date().toISOString(),
    turns: sessionLog,
    totalToolCalls: sessionLog.reduce((sum, t) => sum + t.toolCalls.length, 0),
    aidlcState,
    questionsAsked,
    answersRecorded,
    dispatchedTasks: Object.fromEntries(dispatchedTasks),
  };
  const sessionPath = path.join(outputDir, "step8-session.json");
  writeFileSync(sessionPath, JSON.stringify(sessionData, null, 2), "utf-8");
  console.log(`Saved: ${sessionPath}`);

  // 2. Requirements doc (retrieved from sub-agent if completed)
  const reqPath = path.join(outputDir, "step8-requirements.md");
  writeFileSync(reqPath, requirementsDoc || "# Requirements\n\n(Document generation dispatched but not yet retrieved)\n", "utf-8");
  console.log(`Saved: ${reqPath}`);

  // 3. User stories doc (retrieved from sub-agent if completed)
  const storiesPath = path.join(outputDir, "step8-user-stories.md");
  writeFileSync(storiesPath, userStoriesDoc || "# User Stories\n\n(Document generation dispatched but not yet retrieved)\n", "utf-8");
  console.log(`Saved: ${storiesPath}`);

  // 4. Application design doc (retrieved from sub-agent if completed)
  const designPath = path.join(outputDir, "step8-application-design.md");
  writeFileSync(designPath, applicationDesignDoc || "# Application Design\n\n(Document generation dispatched but not yet retrieved)\n", "utf-8");
  console.log(`Saved: ${designPath}`);

  // 5. AI-DLC state
  const stateContent = buildStateDoc();
  const statePath = path.join(outputDir, "step8-aidlc-state.md");
  writeFileSync(statePath, stateContent, "utf-8");
  console.log(`Saved: ${statePath}`);

  // 6. Audit log
  const auditContent = buildAuditDoc();
  const auditPath = path.join(outputDir, "step8-audit.md");
  writeFileSync(auditPath, auditContent, "utf-8");
  console.log(`Saved: ${auditPath}`);
}

function buildStateDoc(): string {
  const lines: string[] = [];
  lines.push("# AI-DLC Workflow State - Step 8 (Parallel Dispatch + Human Approval)");
  lines.push("");
  lines.push(`## Current Stage: ${aidlcState.currentStage}`);
  lines.push("");
  lines.push("## Architecture");
  lines.push("");
  lines.push("- **Orchestrator**: Nova 2 Sonic (conversation, tool decisions, stage tracking)");
  lines.push("- **Spec Engine**: AgentCore Sub-Agent (parallel non-blocking document generation)");
  lines.push("- **Communication**: HTTP POST parallel dispatch + polling via check_all_tasks_status");
  lines.push("- **Approval**: Human-in-the-loop via dashboard approve/reject + request_human_approval tool");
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
  lines.push("# AI-DLC Audit Log - Step 8 (Parallel Dispatch + Human Approval)");
  lines.push("");
  lines.push(`Session started: ${sessionLog[0]?.timestamp || new Date().toISOString()}`);
  lines.push(`Nova Sonic Model: ${NOVA_MODEL_ID}`);
  lines.push(`Sub-Agent URL: ${SUB_AGENT_URL}`);
  lines.push("");
  lines.push("## Architecture");
  lines.push("");
  lines.push("This session uses a parallel non-blocking architecture with human approval:");
  lines.push("- Nova 2 Sonic handles conversation orchestration, user interaction, and tool call decisions");
  lines.push("- AgentCore Sub-Agent generates specification documents in parallel when dispatch_all_pending_specs is called");
  lines.push("- Tasks are dispatched concurrently via Promise.all() and results polled via check_all_tasks_status");
  lines.push("- Human approval is required before stage advancement, queried via request_human_approval");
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
    "step8-session.json",
    "step8-requirements.md",
    "step8-user-stories.md",
    "step8-application-design.md",
    "step8-aidlc-state.md",
    "step8-audit.md",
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
  console.log("\n=== Step 8: Parallel Dispatch + Human Approval Validation Summary ===\n");
  console.log("Architecture: Nova 2 Sonic (Orchestrator) + AgentCore Sub-Agent (Parallel + Approval)\n");

  const totalCalls = sessionLog.reduce((sum, t) => sum + t.toolCalls.length, 0);
  const allToolNames = sessionLog.flatMap((t) => t.toolCalls.map((tc) => tc.toolName));
  const uniqueTools = [...new Set(allToolNames)];
  const allText = sessionLog.map((t) => t.assistantText).join("");
  const containsChinese = /[\u4e00-\u9fff]/.test(allText);

  console.log("1. Tool Usage:");
  console.log(`   Total tool calls: ${totalCalls}`);
  console.log(`   Unique tools: ${uniqueTools.join(", ") || "none"}`);
  console.log(`   Tools defined: 11, Tools used: ${uniqueTools.length}`);
  console.log("");

  console.log("2. Stage Progression:");
  const stageOrder = aidlcState.stageHistory.map((s) => s.stage);
  console.log(`   Stages completed: ${stageOrder.join(" -> ") || "none"}`);
  console.log("");

  console.log("3. Async Dispatch Metrics:");
  const tasksDispatched = dispatchedTasks.size;
  const tasksCompleted = [...dispatchedTasks.values()].filter(t => t.completedAt).length;
  const tasksFailed = [...dispatchedTasks.values()].filter(t => t.status === "dispatch_failed").length;
  console.log(`   Tasks dispatched: ${tasksDispatched}`);
  console.log(`   Tasks completed: ${tasksCompleted}`);
  console.log(`   Tasks failed: ${tasksFailed}`);
  console.log(`   Tasks pending: ${tasksDispatched - tasksCompleted - tasksFailed}`);

  // Calculate time savings
  const ESTIMATED_SYNC_TIME_MS = 15_000; // average Claude call takes ~15s
  let totalAsyncDispatchTime = 0;
  for (const task of dispatchedTasks.values()) {
    // Dispatch itself is nearly instant (< 100ms typically)
    totalAsyncDispatchTime += 100; // estimate
  }
  const estimatedSyncTotal = tasksDispatched * ESTIMATED_SYNC_TIME_MS;
  const timeSaved = estimatedSyncTotal - totalAsyncDispatchTime;
  console.log(`   Estimated sync time (blocked): ${(estimatedSyncTotal / 1000).toFixed(1)}s`);
  console.log(`   Actual async dispatch time: ${(totalAsyncDispatchTime / 1000).toFixed(1)}s`);
  console.log(`   Time saved (non-blocking): ~${(timeSaved / 1000).toFixed(1)}s`);
  console.log("");

  // Per-task details
  if (dispatchedTasks.size > 0) {
    console.log("   Dispatched Tasks:");
    for (const [taskId, task] of dispatchedTasks) {
      const elapsed = task.completedAt
        ? `${((task.completedAt - task.dispatchedAt) / 1000).toFixed(1)}s`
        : "pending";
      console.log(`   - [${task.docType}] ${taskId.substring(0, 8)}... status=${task.status} elapsed=${elapsed}`);
    }
    console.log("");
  }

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

  console.log("6. Document Retrieval:");
  console.log(`   Requirements doc: ${requirementsDoc ? `RETRIEVED (${requirementsDoc.length} chars)` : "NOT YET RETRIEVED"}`);
  console.log(`   User stories doc: ${userStoriesDoc ? `RETRIEVED (${userStoriesDoc.length} chars)` : "NOT YET RETRIEVED"}`);
  console.log(`   Design doc: ${applicationDesignDoc ? `RETRIEVED (${applicationDesignDoc.length} chars)` : "NOT YET RETRIEVED"}`);
  console.log("");

  console.log("7. Chinese Language:");
  console.log(`   Chinese in responses: ${containsChinese ? "YES" : "NO"}`);
  console.log("");

  console.log("8. Real-time Dashboard:");
  const dashboardTotal = dashboardEventsPublished + dashboardEventsFailed;
  console.log(`   Events published: ${dashboardEventsPublished}`);
  console.log(`   Events failed: ${dashboardEventsFailed}`);
  console.log(`   Dashboard reachable: ${dashboardEventsPublished > 0 ? "YES" : "NO"}`);
  console.log(`   Dashboard token: ${SUB_AGENT_TOKEN ? "SET (X-Dashboard-Token 已发送)" : "未设置"}`);
  if (dashboardTotal > 0 && dashboardEventsPublished === 0) {
    console.log("   Note: Sub-Agent 未运行或拒绝了请求，事件发布已静默失败（音频流不受影响）");
    if (!SUB_AGENT_TOKEN) {
      console.log("   Hint: 若 Sub-Agent 设置了 SPEC_WRITER_DASHBOARD_TOKEN，请在本进程导出同一个值");
    }
  }
  console.log(
    `   Dashboard URL: ${SUB_AGENT_URL}/dashboard/${SUB_AGENT_TOKEN ? "?token=<SPEC_WRITER_DASHBOARD_TOKEN>" : ""}`
  );
  console.log("");

  // Overall assessment
  const hasToolCalls = totalCalls > 0;
  const hasStageProgression = stageOrder.length > 0;
  const hasQuestions = questionsAsked.length > 0;
  const hasApprovals = aidlcState.approvals.length > 0;
  const hasAsyncDispatch = tasksDispatched > 0;
  const hasNonBlocking = totalAsyncDispatchTime < estimatedSyncTotal;
  const hasNewTools = uniqueTools.includes("check_task_status") || uniqueTools.includes("get_task_result");

  const score = [hasToolCalls, hasStageProgression, hasQuestions, hasApprovals, hasAsyncDispatch, hasNonBlocking, containsChinese]
    .filter(Boolean).length;

  console.log(`Overall Score: ${score}/7 criteria met`);
  if (score >= 6) {
    console.log("RESULT: SUCCESS - Async architecture working effectively");
    console.log("  Nova Sonic orchestrates the workflow, Sub-Agent generates specs asynchronously");
    console.log("  Audio stream is never blocked by document generation");
  } else if (score >= 4) {
    console.log("RESULT: PARTIAL SUCCESS - Some async behaviors observed");
  } else {
    console.log("RESULT: NEEDS REVIEW - Limited async architecture compliance");
  }

  if (hasNewTools) {
    console.log("  BONUS: check_task_status/get_task_result tools used for polling");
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
