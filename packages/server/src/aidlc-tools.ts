/**
 * AI-DLC tool definitions and executor.
 * Ported from demo/src/step5-full-aidlc-workflow.ts
 */

import type { ToolDefinition, WorkflowState, QuestionDef, AidlcStage } from "@audio-aidlc/shared";
import { normalizeStage } from "@audio-aidlc/shared";

export const SYSTEM_PROMPT = `你是一个 AI-DLC (AI-Driven Development Life Cycle) 工作流助理。你的职责是严格按照 AI-DLC 规范引导用户完成 Inception Phase 的所有阶段。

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

请开始执行 Workspace Detection 阶段。`;

export const TOOL_DEFINITIONS: ToolDefinition[] = [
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

/**
 * Creates a new workflow state instance.
 */
export function createWorkflowState(): WorkflowState {
  return {
    currentStage: "workspace_detection",
    stageHistory: [],
    approvals: [],
    questionsAsked: [],
    answersRecorded: [],
    documents: {},
  };
}

/**
 * Execute a tool call and update workflow state.
 * Returns the tool result as a JSON string.
 *
 * Options:
 * - `wsManaged`: When true, the `request_approval` tool is expected to be
 *   handled externally via a WebSocket round-trip (see ws-handler.ts).
 *   If `request_approval` is called with wsManaged=true, this function
 *   returns a placeholder indicating external handling is required.
 *   When false (default), auto-approves for test/non-WS code paths.
 */
export function executeTool(
  toolName: string,
  inputContent: string,
  state: WorkflowState,
  options?: { wsManaged?: boolean }
): string {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(inputContent);
  } catch {
    args = {};
  }

  switch (toolName) {
    case "workspace_detection": {
      const projectType = (args.project_type as string) || "greenfield";
      state.currentStage = "requirements_analysis";
      state.stageHistory.push({
        stage: "workspace_detection",
        status: "complete",
        timestamp: new Date().toISOString(),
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
      const questions = (args.questions as QuestionDef[]) || [];
      state.questionsAsked.push({ stage, questions });
      return JSON.stringify({
        success: true,
        message: `已生成 ${questions.length} 个问题`,
        questions_file: "requirement-verification-questions.md",
        awaiting_answers: true,
      });
    }

    case "record_answers": {
      const stage = (args.stage as string) || "unknown";
      const answers = (args.answers as Array<{ question_id: string; answer: string }>) || [];
      state.answersRecorded.push({ stage, answers });
      return JSON.stringify({
        success: true,
        message: `已记录 ${answers.length} 个回答`,
        all_questions_answered: true,
      });
    }

    case "analyze_answers": {
      return JSON.stringify({
        success: true,
        contradictions: [],
        ambiguities: [],
        message: "分析完成，未发现矛盾或歧义",
        ready_to_proceed: true,
      });
    }

    case "generate_requirements": {
      const intentAnalysis = (args.intent_analysis as Record<string, string>) || {};
      const functional = (args.functional as Array<Record<string, string>>) || [];
      const nonFunctional = (args.non_functional as Array<Record<string, string>>) || [];
      state.documents.requirements = buildRequirementsDoc(intentAnalysis, functional, nonFunctional);
      return JSON.stringify({
        success: true,
        message: "需求文档已生成",
        functional_count: functional.length,
        non_functional_count: nonFunctional.length,
        document_path: "requirements.md",
      });
    }

    case "generate_user_stories": {
      const personas = (args.personas as Array<Record<string, unknown>>) || [];
      const stories = (args.stories as Array<Record<string, unknown>>) || [];
      state.documents.userStories = buildUserStoriesDoc(personas, stories);
      return JSON.stringify({
        success: true,
        message: "用户故事文档已生成",
        personas_count: personas.length,
        stories_count: stories.length,
        documents: ["stories.md", "personas.md"],
      });
    }

    case "generate_application_design": {
      const components = (args.components as Array<Record<string, unknown>>) || [];
      const services = (args.services as Array<Record<string, unknown>>) || [];
      const dependencies = (args.dependencies as Array<Record<string, unknown>>) || [];
      state.documents.applicationDesign = buildDesignDoc(components, services, dependencies);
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
      state.currentStage = normalizedTo as AidlcStage;
      state.stageHistory.push({
        stage: normalizedFrom,
        status: "complete",
        timestamp: new Date().toISOString(),
      });
      return JSON.stringify({
        success: true,
        message: `已从 "${normalizedFrom}" 推进到 "${normalizedTo}"`,
        current_stage: normalizedTo,
        reason,
      });
    }

    case "request_approval": {
      // When wsManaged is true, the ws-handler intercepts this tool call before
      // executeTool runs and handles approval via WebSocket round-trip. If this
      // branch is reached with wsManaged=true, it means something bypassed the
      // ws-handler interception - return a marker so the caller knows.
      if (options?.wsManaged) {
        return JSON.stringify({
          success: false,
          error: "request_approval should be handled via WebSocket round-trip when wsManaged is true",
          requires_ws_approval: true,
        });
      }

      // Fallback auto-approve: used in tests and non-WebSocket code paths
      // where no human-in-the-loop is available.
      const stage = (args.stage as string) || "unknown";
      const summary = (args.summary as string) || "";
      state.approvals.push({
        stage,
        approved: true,
        timestamp: new Date().toISOString(),
      });
      return JSON.stringify({
        success: true,
        approved: true,
        message: `"${stage}" 阶段已获得审批`,
        approver: "auto_approve_fallback",
        summary,
      });
    }

    case "update_state": {
      const stage = (args.stage as string) || "unknown";
      const status = (args.status as string) || "in_progress";
      const normalizedStageVal = normalizeStage(stage);
      state.stageHistory.push({
        stage: normalizedStageVal,
        status,
        timestamp: new Date().toISOString(),
      });
      return JSON.stringify({
        success: true,
        message: `状态已更新: ${normalizedStageVal} = ${status}`,
        current_state: state.currentStage,
      });
    }

    default:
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
  lines.push("# Requirements Specification");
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
  lines.push("## Non-Functional Requirements");
  lines.push("");
  nonFunctional.forEach((r, i) => {
    lines.push(`### NFR-${r.id || String(i + 1)}: ${r.description || "N/A"}`);
    lines.push(`- **Priority**: ${r.priority || "high"}`);
    lines.push("");
  });
  return lines.join("\n");
}

function buildUserStoriesDoc(
  personas: Array<Record<string, unknown>>,
  stories: Array<Record<string, unknown>>
): string {
  const lines: string[] = [];
  lines.push("# User Stories");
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
    lines.push("");
  });
  lines.push("## User Stories");
  lines.push("");
  stories.forEach((s) => {
    lines.push(`### ${s.id || "US-?"}: ${s.title || "Untitled"}`);
    lines.push(`**As a** ${s.as_a || "user"}`);
    lines.push(`**I want** ${s.i_want || "N/A"}`);
    lines.push(`**So that** ${s.so_that || "N/A"}`);
    lines.push("");
  });
  return lines.join("\n");
}

function buildDesignDoc(
  components: Array<Record<string, unknown>>,
  services: Array<Record<string, unknown>>,
  dependencies: Array<Record<string, unknown>>
): string {
  const lines: string[] = [];
  lines.push("# Application Design");
  lines.push("");
  lines.push("## Components");
  lines.push("");
  components.forEach((c) => {
    lines.push(`### ${c.name || "Unknown"}`);
    lines.push(`- **Responsibility**: ${c.responsibility || "N/A"}`);
    lines.push("");
  });
  lines.push("## Services");
  lines.push("");
  services.forEach((s) => {
    lines.push(`### ${s.name || "Unknown"}`);
    lines.push(`- **Responsibility**: ${s.responsibility || "N/A"}`);
    lines.push("");
  });
  lines.push("## Dependencies");
  lines.push("");
  if (dependencies.length > 0) {
    lines.push("| From | To | Type |");
    lines.push("|------|------|------|");
    dependencies.forEach((d) => {
      lines.push(`| ${d.from || "?"} | ${d.to || "?"} | ${d.type || "uses"} |`);
    });
  }
  lines.push("");
  return lines.join("\n");
}
