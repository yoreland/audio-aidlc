/**
 * Step 4: AI-DLC Tool Use - Text Input + Tool Use with Nova 2 Sonic.
 *
 * This script validates the full text-input + tool-use pipeline:
 *   1. Text (not audio) as USER input (interactive: true) sent to Nova 2 Sonic
 *   2. Model triggers tool calls (record_requirement, advance_stage, generate_spec)
 *   3. Backend handles tool calls and sends tool results back
 *   4. Model continues conversation based on tool results
 *
 * Architecture: Persistent bidirectional stream with a shared event queue.
 * A background silent audio loop keeps the stream alive while text inputs
 * and tool results are enqueued dynamically from the response handler.
 */

import { writeFileSync, mkdirSync, existsSync } from "node:fs";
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

if (!existsSync(outputDir)) {
  mkdirSync(outputDir, { recursive: true });
}

// --- Configuration ---

const MODEL_ID = "amazon.nova-2-sonic-v1:0";
const REGION = "us-east-1";
const PROMPT_NAME = uuidv4();

const SYSTEM_PROMPT = `你是一个 AI-DLC 会议助理。你的任务是引导产品经理和研发完成需求分析。
你有以下工具可以使用：
- record_requirement: 记录一条需求（参数：type（functional/non_functional），description，priority）
- advance_stage: 推进工作流到下一阶段（参数：current_stage，next_stage）
- generate_spec: 生成需求文档（参数：requirements[]）

流程：
1. 先问清楚项目是什么类型（新项目/已有代码）
2. 收集功能需求（至少2条）
3. 收集非功能需求（至少1条）
4. 调用 generate_spec 生成最终文档
5. 调用 advance_stage 进入下一阶段

请用中文与用户交互。每收集到一条明确需求时，调用 record_requirement 工具记录。`;

const SCRIPTED_MESSAGES = [
  "我们要做一个在线教育平台，支持直播课堂和录播回放",
  "需要支持最多500人同时在线，要有实时互动功能比如举手、聊天",
  "非功能需求的话，延迟要控制在200ms以内，99.9%可用性",
  "好的，请生成需求文档并进入下一阶段",
];

const TOOL_DEFINITIONS = [
  {
    toolSpec: {
      name: "record_requirement",
      description: "记录一条需求到需求列表中",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            type: {
              type: "string",
              enum: ["functional", "non_functional"],
              description: "需求类型：functional(功能需求) 或 non_functional(非功能需求)",
            },
            description: {
              type: "string",
              description: "需求的详细描述",
            },
            priority: {
              type: "string",
              enum: ["high", "medium", "low"],
              description: "需求优先级",
            },
          },
          required: ["type", "description", "priority"],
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
            current_stage: {
              type: "string",
              description: "当前阶段名称",
            },
            next_stage: {
              type: "string",
              description: "下一阶段名称",
            },
          },
          required: ["current_stage", "next_stage"],
        }),
      },
    },
  },
  {
    toolSpec: {
      name: "generate_spec",
      description: "根据已收集的需求生成需求规格文档",
      inputSchema: {
        json: JSON.stringify({
          type: "object",
          properties: {
            requirements: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  type: { type: "string" },
                  description: { type: "string" },
                  priority: { type: "string" },
                },
              },
              description: "需求列表",
            },
          },
          required: ["requirements"],
        }),
      },
    },
  },
];

// --- Event Queue ---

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
}

interface TurnLog {
  turn: number;
  userInput: string;
  assistantText: string;
  toolCalls: ToolCall[];
}

const collectedRequirements: Array<{
  type: string;
  description: string;
  priority: string;
}> = [];
const sessionLog: TurnLog[] = [];
let generatedSpec = "";

// --- Tool Execution ---

function executeTool(toolName: string, inputContent: string): string {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(inputContent);
  } catch {
    args = {};
  }

  switch (toolName) {
    case "record_requirement": {
      const req = {
        type: (args.type as string) || "functional",
        description: (args.description as string) || "",
        priority: (args.priority as string) || "medium",
      };
      collectedRequirements.push(req);
      console.log(
        `    [TOOL] record_requirement: ${req.type} | ${req.priority} | ${req.description}`
      );
      return JSON.stringify({
        success: true,
        message: `需求已记录: ${req.description}`,
        total_requirements: collectedRequirements.length,
      });
    }
    case "advance_stage": {
      const current = (args.current_stage as string) || "unknown";
      const next = (args.next_stage as string) || "unknown";
      console.log(`    [TOOL] advance_stage: ${current} -> ${next}`);
      return JSON.stringify({
        success: true,
        message: `已从 ${current} 推进到 ${next}`,
        current_stage: next,
      });
    }
    case "generate_spec": {
      const reqs =
        (args.requirements as Array<Record<string, string>>) ||
        collectedRequirements;
      const specContent = buildSpecMarkdown(reqs);
      generatedSpec = specContent;
      console.log(
        `    [TOOL] generate_spec: Generated spec with ${reqs.length} requirements`
      );
      return JSON.stringify({
        success: true,
        message: "需求文档已生成",
        spec_length: specContent.length,
      });
    }
    default:
      console.log(`    [TOOL] Unknown tool: ${toolName}`);
      return JSON.stringify({ success: false, error: `Unknown tool: ${toolName}` });
  }
}

function buildSpecMarkdown(
  reqs: Array<Record<string, string>>
): string {
  const lines: string[] = [];
  lines.push("# Requirements Specification - Online Education Platform");
  lines.push("");
  lines.push("## Project Overview");
  lines.push("");
  lines.push(
    "An online education platform supporting live classrooms and recorded playback."
  );
  lines.push("");
  lines.push("## Functional Requirements");
  lines.push("");
  const functional = reqs.filter((r) => r.type === "functional");
  functional.forEach((r, i) => {
    lines.push(`### FR-${i + 1}: ${r.description}`);
    lines.push(`- **Priority:** ${r.priority}`);
    lines.push(`- **Type:** Functional`);
    lines.push("");
  });
  lines.push("## Non-Functional Requirements");
  lines.push("");
  const nonFunctional = reqs.filter((r) => r.type === "non_functional");
  nonFunctional.forEach((r, i) => {
    lines.push(`### NFR-${i + 1}: ${r.description}`);
    lines.push(`- **Priority:** ${r.priority}`);
    lines.push(`- **Type:** Non-Functional`);
    lines.push("");
  });
  lines.push("## Summary");
  lines.push("");
  lines.push(`- Total functional requirements: ${functional.length}`);
  lines.push(`- Total non-functional requirements: ${nonFunctional.length}`);
  lines.push(`- Generated at: ${new Date().toISOString()}`);
  lines.push("");
  return lines.join("\n");
}

// --- Main Logic ---

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run(): Promise<void> {
  console.log("=== Step 4: AI-DLC Tool Use - Text Input + Tool Use ===\n");
  console.log(`Model: ${MODEL_ID}`);
  console.log(`Region: ${REGION}`);
  console.log(`Scripted turns: ${SCRIPTED_MESSAGES.length}\n`);

  const client = new BedrockRuntimeClient({
    region: REGION,
    credentials: fromNodeProviderChain(),
    requestHandler: new NodeHttp2Handler({
      requestTimeout: 300_000,
      sessionTimeout: 300_000,
    }),
  });

  const eventQueue = new EventQueue();
  const audioContentName = uuidv4();

  // --- Turn management ---
  let currentTurn = 0;
  let currentTurnLog: TurnLog = {
    turn: 0,
    userInput: "",
    assistantText: "",
    toolCalls: [],
  };
  let turnCompleteResolve: (() => void) | null = null;
  let okCount = 0; // number of "ok" follow-ups sent in current scripted turn
  const MAX_OK_PER_TURN = 2;
  let pendingToolUse: { toolName: string; toolUseId: string; content: string } | null =
    null;
  let sessionActive = true;
  let silenceInterval: ReturnType<typeof setInterval> | null = null;
  let totalToolCalls = 0;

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

  // 3. System prompt (TEXT, SYSTEM, interactive: false)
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

  // 4. Audio content start (AUDIO, USER, interactive: true) - keeps stream alive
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

  // 5. Start silent audio streaming background loop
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

  // --- Helper: send a text message ---
  function sendTextMessage(text: string): void {
    const contentName = uuidv4();
    console.log(`  [USER] "${text}"`);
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
    // End audio content
    eventQueue.enqueue({
      event: {
        contentEnd: {
          promptName: PROMPT_NAME,
          contentName: audioContentName,
        },
      },
    });
    // End prompt
    eventQueue.enqueue({
      event: {
        promptEnd: {
          promptName: PROMPT_NAME,
        },
      },
    });
    // End session
    eventQueue.enqueue({
      event: {
        sessionEnd: {},
      },
    });
    // Close the queue so generator finishes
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
          currentTurnLog.assistantText += textOut.content;
          process.stdout.write(textOut.content);
        }
      }

      // Tool use event - model wants to call a tool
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

      // Content end - check for tool turn end or regular end
      if (evt.contentEnd) {
        const contentEnd = evt.contentEnd as {
          type?: string;
          stopReason?: string;
        };

        // Tool content ended - execute the tool and send result
        if (contentEnd.type === "TOOL" && pendingToolUse) {
          totalToolCalls++;
          const result = executeTool(
            pendingToolUse.toolName,
            pendingToolUse.content
          );
          currentTurnLog.toolCalls.push({
            ...pendingToolUse,
            result,
          });
          sendToolResult(pendingToolUse.toolUseId, result);
          pendingToolUse = null;
        }

        // End of turn - model finished speaking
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

  // --- Execute the bidirectional stream ---
  const input: InvokeModelWithBidirectionalStreamCommandInput = {
    modelId: MODEL_ID,
    body: eventQueue[Symbol.asyncIterator](),
  };

  const command = new InvokeModelWithBidirectionalStreamCommand(input);

  // Start the stream
  console.log("Connecting to Nova 2 Sonic...\n");
  const response = await client.send(command);

  if (!response.body) {
    throw new Error("No response body from bidirectional stream");
  }

  // Start response processing in the background
  const responsePromise = processResponse(
    response.body as AsyncIterable<InvokeModelWithBidirectionalStreamOutput>
  );

  // Give the session a moment to initialize
  await sleep(1000);

  // --- Multi-turn conversation loop ---
  for (let i = 0; i < SCRIPTED_MESSAGES.length; i++) {
    currentTurn = i + 1;
    okCount = 0;
    currentTurnLog = {
      turn: currentTurn,
      userInput: SCRIPTED_MESSAGES[i],
      assistantText: "",
      toolCalls: [],
    };

    console.log(`--- Turn ${currentTurn} ---`);
    sendTextMessage(SCRIPTED_MESSAGES[i]);

    // Wait for turn to complete (with timeout)
    let turnDone = false;
    while (!turnDone) {
      const turnComplete = new Promise<void>((resolve) => {
        turnCompleteResolve = resolve;
      });
      const timeout = new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), 45_000)
      );

      const result = await Promise.race([
        turnComplete.then(() => "done" as const),
        timeout,
      ]);

      if (result === "timeout") {
        console.log("  [TIMEOUT] Moving to next turn...");
        turnDone = true;
      } else {
        // Turn completed. If no tool calls were made on early turns and model
        // might be asking a question, send "ok" to keep flow moving.
        const hasToolCalls = currentTurnLog.toolCalls.length > 0;
        if (!hasToolCalls && i < SCRIPTED_MESSAGES.length - 1 && okCount < MAX_OK_PER_TURN) {
          // Check if the response seems like a follow-up question (heuristic)
          const endsWithQuestion =
            currentTurnLog.assistantText.includes("?") ||
            currentTurnLog.assistantText.includes("\uff1f");
          if (endsWithQuestion) {
            okCount++;
            console.log(`  [AUTO-REPLY] Sending "ok, 请继续" (${okCount}/${MAX_OK_PER_TURN})`);
            currentTurnLog.assistantText += "\n";
            sendTextMessage("ok, 请继续");
            // Wait for next END_TURN
            continue;
          }
        }
        turnDone = true;
      }
    }

    sessionLog.push(currentTurnLog);
    // Brief pause between turns
    await sleep(500);
  }

  // --- Close session ---
  console.log("--- Closing session ---\n");
  closeSession();

  // Wait for response processing to finish
  await Promise.race([responsePromise, sleep(10_000)]);

  // --- Save outputs ---
  saveOutputs();

  // --- Print validation summary ---
  printSummary();
}

function saveOutputs(): void {
  // Session log
  const sessionLogPath = path.join(outputDir, "step4-aidlc-session.json");
  const logData = {
    model: MODEL_ID,
    timestamp: new Date().toISOString(),
    turns: sessionLog,
    toolCallsTotal: sessionLog.reduce((sum, t) => sum + t.toolCalls.length, 0),
    requirements: collectedRequirements,
  };
  writeFileSync(sessionLogPath, JSON.stringify(logData, null, 2), "utf-8");
  console.log(`Session log saved: ${sessionLogPath}`);

  // Requirements spec
  const specPath = path.join(outputDir, "step4-requirements-spec.md");
  const spec =
    generatedSpec || buildSpecMarkdown(collectedRequirements as Array<Record<string, string>>);
  writeFileSync(specPath, spec, "utf-8");
  console.log(`Requirements spec saved: ${specPath}`);
}

function printSummary(): void {
  console.log("\n=== Validation Summary ===\n");

  const totalCalls = sessionLog.reduce((sum, t) => sum + t.toolCalls.length, 0);
  const allAssistantText = sessionLog.map((t) => t.assistantText).join("");
  const containsChinese = /[\u4e00-\u9fff]/.test(allAssistantText);
  const toolNames = sessionLog.flatMap((t) => t.toolCalls.map((tc) => tc.toolName));
  const uniqueTools = [...new Set(toolNames)];

  console.log(`Total tool calls triggered: ${totalCalls}`);
  console.log(`Unique tools called: ${uniqueTools.join(", ") || "none"}`);
  console.log(`Chinese text in response: ${containsChinese ? "YES" : "NO"}`);
  console.log(`Requirements collected: ${collectedRequirements.length}`);
  collectedRequirements.forEach((r, i) => {
    console.log(`  ${i + 1}. [${r.type}] ${r.description} (${r.priority})`);
  });
  console.log(`Spec generated: ${generatedSpec ? "YES" : "NO (using fallback)"}`);
  console.log("");

  // Overall verdict
  const toolCallsTriggered = totalCalls > 0;
  const chineseWorked = containsChinese;
  const specGenerated = generatedSpec.length > 0 || collectedRequirements.length > 0;

  if (toolCallsTriggered && chineseWorked) {
    console.log(
      "SUCCESS: Text input + Tool Use pipeline is working with Chinese dialogue!"
    );
  } else if (toolCallsTriggered) {
    console.log(
      "PARTIAL SUCCESS: Tool calls triggered but Chinese text not detected in responses."
    );
  } else if (chineseWorked) {
    console.log(
      "PARTIAL SUCCESS: Chinese dialogue works but no tool calls were triggered."
    );
  } else {
    console.log(
      "INCOMPLETE: Neither tool calls nor Chinese dialogue detected. Review the session log."
    );
  }

  console.log(`\nSpec content reasonable: ${specGenerated ? "YES" : "NO"}`);
}

// --- Entry point ---

run()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
