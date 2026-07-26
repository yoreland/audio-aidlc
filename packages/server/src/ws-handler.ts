/**
 * WebSocket connection handler.
 * For each client: creates a NovaSonicSession, wires up AI-DLC tools,
 * handles incoming messages, and forwards events to the client.
 */

import type { WebSocket } from "ws";
import type {
  ClientMessage,
  ServerMessage,
  WorkflowState,
  WorkflowStateSnapshot,
  GeneratedDocument,
  Question,
} from "@audio-aidlc/shared";
import { NovaSonicSession } from "./nova-sonic-session.js";
import { TOOL_DEFINITIONS, SYSTEM_PROMPT, executeTool, createWorkflowState } from "./aidlc-tools.js";

function send(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

/**
 * Execute the request_approval tool with the given approval result.
 */
function executeApproval(
  stage: string,
  summary: string,
  approved: boolean,
  state: WorkflowState
): string {
  state.approvals.push({
    stage,
    approved,
    timestamp: new Date().toISOString(),
  });
  return JSON.stringify({
    success: true,
    approved,
    message: approved
      ? `"${stage}" 阶段已获得审批`
      : `"${stage}" 阶段审批被拒绝`,
    approver: "user",
    summary,
  });
}

function buildStateSnapshot(state: ReturnType<typeof createWorkflowState>): WorkflowStateSnapshot {
  const pendingQuestions: Question[] = [];
  // Get the most recent questions asked
  if (state.questionsAsked.length > 0) {
    const latest = state.questionsAsked[state.questionsAsked.length - 1];
    latest.questions.forEach((q) => {
      pendingQuestions.push({
        id: q.id,
        text: q.text,
        options: q.options,
        stage: latest.stage,
      });
    });
  }

  const documents: GeneratedDocument[] = [];
  if (state.documents.requirements) {
    documents.push({
      type: "requirements",
      title: "Requirements Specification",
      content: state.documents.requirements,
      generatedAt: new Date().toISOString(),
    });
  }
  if (state.documents.userStories) {
    documents.push({
      type: "user-stories",
      title: "User Stories",
      content: state.documents.userStories,
      generatedAt: new Date().toISOString(),
    });
  }
  if (state.documents.applicationDesign) {
    documents.push({
      type: "application-design",
      title: "Application Design",
      content: state.documents.applicationDesign,
      generatedAt: new Date().toISOString(),
    });
  }

  return {
    currentStage: state.currentStage,
    stageHistory: state.stageHistory,
    pendingQuestions,
    documents,
    approvals: state.approvals,
  };
}

export function handleConnection(ws: WebSocket): void {
  let session: NovaSonicSession | null = null;
  const workflowState = createWorkflowState();

  // Approval mechanism: when request_approval is called, we pause and wait for client response
  let pendingApproval: {
    stage: string;
    toolUseId: string;
    resolve: (approved: boolean) => void;
    timeoutId: ReturnType<typeof setTimeout>;
  } | null = null;

  const APPROVAL_TIMEOUT_MS = 60_000; // 60 seconds

  function handleMessage(data: Buffer | string): void {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(typeof data === "string" ? data : data.toString()) as ClientMessage;
    } catch {
      send(ws, { type: "error", message: "Invalid JSON message" });
      return;
    }

    switch (msg.type) {
      case "session-start": {
        console.log("[WS] Received 'session-start' message from client");
        if (session?.isActive) {
          send(ws, { type: "error", message: "Session already active" });
          return;
        }

        session = new NovaSonicSession(TOOL_DEFINITIONS, SYSTEM_PROMPT);

        // Wire up events
        session.on("textOutput", (data: { role: string; content: string }) => {
          send(ws, {
            type: "text-output",
            role: data.role.toLowerCase() === "user" ? "user" : "assistant",
            content: data.content,
          });
        });

        session.on("audioOutput", (data: { content: string }) => {
          send(ws, { type: "audio-output", data: data.content });
        });

        session.on("toolUse", (data: { toolName: string; toolUseId: string; content: string }) => {
          send(ws, {
            type: "tool-use",
            toolName: data.toolName,
            toolUseId: data.toolUseId,
            input: data.content,
          });

          // For request_approval, pause and wait for client approval
          if (data.toolName === "request_approval") {
            let args: Record<string, unknown>;
            try {
              args = JSON.parse(data.content);
            } catch {
              args = {};
            }
            const stage = (args.stage as string) || "unknown";
            const summary = (args.summary as string) || "";

            // Send approval request to client
            send(ws, { type: "approval-request", stage, summary });

            // Store pending approval - will be resolved when client responds
            pendingApproval = {
              stage,
              toolUseId: data.toolUseId,
              timeoutId: setTimeout(() => {
                // Auto-reject if client does not respond within the timeout
                if (pendingApproval && pendingApproval.toolUseId === data.toolUseId) {
                  console.warn(`[WS] Approval timeout for stage "${stage}" - auto-rejecting`);
                  send(ws, {
                    type: "error",
                    message: `Approval for "${stage}" timed out after ${APPROVAL_TIMEOUT_MS / 1000}s - auto-rejected`,
                    code: "APPROVAL_TIMEOUT",
                  });
                  pendingApproval.resolve(false);
                }
              }, APPROVAL_TIMEOUT_MS),
              resolve: (approved: boolean) => {
                // Clear the timeout since we received a response
                if (pendingApproval) {
                  clearTimeout(pendingApproval.timeoutId);
                }

                // Execute the tool with the approval result
                const result = executeApproval(stage, summary, approved, workflowState);

                // Send tool result back to Nova Sonic
                session?.sendToolResult(data.toolUseId, result);

                // Notify frontend of tool result
                send(ws, {
                  type: "tool-result-output",
                  toolName: data.toolName,
                  toolUseId: data.toolUseId,
                  result,
                });

                // Send updated workflow state
                send(ws, {
                  type: "workflow-state-update",
                  state: buildStateSnapshot(workflowState),
                });

                pendingApproval = null;
              },
            };
            return;
          }

          // Execute the tool
          const result = executeTool(data.toolName, data.content, workflowState);

          // Send tool result back to Nova Sonic
          session?.sendToolResult(data.toolUseId, result);

          // Notify frontend of tool result
          send(ws, {
            type: "tool-result-output",
            toolName: data.toolName,
            toolUseId: data.toolUseId,
            result,
          });

          // Send updated workflow state
          send(ws, {
            type: "workflow-state-update",
            state: buildStateSnapshot(workflowState),
          });
        });

        session.on("turnEnd", () => {
          send(ws, { type: "turn-end" });
        });

        session.on("error", (error: unknown) => {
          console.error("[WS] Nova Sonic session error:", error);
          if (error instanceof Error) {
            console.error("[WS] Error name:", error.name);
            console.error("[WS] Error message:", error.message);
            console.error("[WS] Stack trace:", error.stack);
            if ("cause" in error) {
              console.error("[WS] Cause:", error.cause);
            }
            const anyErr = error as unknown as Record<string, unknown>;
            if (anyErr["$metadata"]) {
              console.error("[WS] AWS metadata:", JSON.stringify(anyErr["$metadata"], null, 2));
            }
          }
          const message = error instanceof Error ? error.message : "Unknown error";
          send(ws, { type: "error", message });
        });

        session.on("closed", () => {
          session = null;
        });

        // Start the session
        session.startSession().then(() => {
          send(ws, { type: "session-ready" });
          // Send initial workflow state
          send(ws, {
            type: "workflow-state-update",
            state: buildStateSnapshot(workflowState),
          });
        });
        break;
      }

      case "session-end": {
        if (session) {
          session.endSession();
        }
        break;
      }

      case "audio-data": {
        if (session?.isActive) {
          console.log(`[WS] Received 'audio-data' from client. data length=${msg.data?.length || 0}`);
          session.sendAudioChunk(msg.data);
        }
        break;
      }

      case "text-input": {
        console.log(`[WS] Received 'text-input' from client: speaker="${msg.speaker}", text="${msg.text}"`);
        if (session?.isActive) {
          console.log(`[WS] Session is active, forwarding text to Nova Sonic`);
          session.sendTextMessage(msg.speaker, msg.text);
        } else {
          console.log(`[WS] Session NOT active, cannot send text message`);
        }
        break;
      }

      case "tool-result": {
        if (session?.isActive) {
          session.sendToolResult(msg.toolUseId, msg.result);
        }
        break;
      }

      case "approval-response": {
        if (pendingApproval && pendingApproval.stage === msg.stage) {
          pendingApproval.resolve(msg.approved);
        }
        break;
      }
    }
  }

  ws.on("message", handleMessage);
  ws.on("close", () => {
    console.log("[WS] Client disconnected");
    if (session) {
      session.endSession();
    }
    // Clean up pending approval if client disconnects
    if (pendingApproval) {
      clearTimeout(pendingApproval.timeoutId);
      pendingApproval = null;
    }
  });
  ws.on("error", (err) => {
    console.error("[WS] Error:", err.message);
  });
}
