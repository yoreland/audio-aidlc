/**
 * WebSocket message protocol types between frontend and backend.
 */

// --- Client to Server Messages ---

export interface AudioDataMessage {
  type: "audio-data";
  speaker: string;
  data: string; // base64 PCM
}

export interface TextInputMessage {
  type: "text-input";
  speaker: string;
  text: string;
}

export interface ToolResultMessage {
  type: "tool-result";
  toolUseId: string;
  result: string;
}

export interface SessionStartMessage {
  type: "session-start";
}

export interface SessionEndMessage {
  type: "session-end";
}

export interface ApprovalResponseMessage {
  type: "approval-response";
  stage: string;
  approved: boolean;
}

export type ClientMessage =
  | AudioDataMessage
  | TextInputMessage
  | ToolResultMessage
  | SessionStartMessage
  | SessionEndMessage
  | ApprovalResponseMessage;

// --- Server to Client Messages ---

export interface TextOutputMessage {
  type: "text-output";
  role: "assistant" | "user";
  content: string;
  speaker?: string;
}

export interface AudioOutputMessage {
  type: "audio-output";
  data: string; // base64 PCM 24kHz
}

export interface ToolUseMessage {
  type: "tool-use";
  toolName: string;
  toolUseId: string;
  input: string;
}

export interface ToolResultOutputMessage {
  type: "tool-result-output";
  toolName: string;
  toolUseId: string;
  result: string;
}

export interface WorkflowStateUpdateMessage {
  type: "workflow-state-update";
  state: WorkflowStateSnapshot;
}

export interface ErrorMessage {
  type: "error";
  message: string;
  code?: string;
}

export interface SessionReadyMessage {
  type: "session-ready";
}

export interface TurnEndMessage {
  type: "turn-end";
}

export interface ApprovalRequestMessage {
  type: "approval-request";
  stage: string;
  summary: string;
}

export type ServerMessage =
  | TextOutputMessage
  | AudioOutputMessage
  | ToolUseMessage
  | ToolResultOutputMessage
  | WorkflowStateUpdateMessage
  | ErrorMessage
  | SessionReadyMessage
  | TurnEndMessage
  | ApprovalRequestMessage;

// --- Workflow State Snapshot (sent with workflow-state-update) ---

export interface WorkflowStateSnapshot {
  currentStage: string;
  stageHistory: Array<{ stage: string; status: string; timestamp: string }>;
  pendingQuestions: Question[];
  documents: GeneratedDocument[];
  approvals: Array<{ stage: string; approved: boolean; timestamp: string }>;
}

export interface Question {
  id: string;
  text: string;
  options: string[];
  stage: string;
}

export interface GeneratedDocument {
  type: "requirements" | "user-stories" | "application-design";
  title: string;
  content: string;
  generatedAt: string;
}
