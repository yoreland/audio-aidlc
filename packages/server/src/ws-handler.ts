/**
 * WebSocket connection handler.
 * For each client: creates a NovaSonicSession, wires up AI-DLC tools,
 * handles incoming messages, and forwards events to the client.
 */

import type { WebSocket } from "ws";
import type {
  ClientMessage,
  ServerMessage,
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
          session.sendAudioChunk(msg.data);
        }
        break;
      }

      case "text-input": {
        if (session?.isActive) {
          session.sendTextMessage(msg.speaker, msg.text);
        }
        break;
      }

      case "tool-result": {
        if (session?.isActive) {
          session.sendToolResult(msg.toolUseId, msg.result);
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
  });
  ws.on("error", (err) => {
    console.error("[WS] Error:", err.message);
  });
}
