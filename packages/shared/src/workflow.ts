/**
 * AI-DLC workflow types.
 */

export type AidlcStage =
  | "workspace_detection"
  | "requirements_analysis"
  | "user_stories"
  | "workflow_planning"
  | "application_design"
  | "completed";

export const STAGE_ORDER: AidlcStage[] = [
  "workspace_detection",
  "requirements_analysis",
  "user_stories",
  "workflow_planning",
  "application_design",
  "completed",
];

export interface ToolDefinition {
  toolSpec: {
    name: string;
    description: string;
    inputSchema: {
      json: string;
    };
  };
}

export interface ToolCall {
  toolName: string;
  toolUseId: string;
  input: string;
  result?: string;
  timestamp: string;
}

export interface WorkflowState {
  currentStage: AidlcStage;
  stageHistory: Array<{ stage: string; status: string; timestamp: string }>;
  approvals: Array<{ stage: string; approved: boolean; timestamp: string }>;
  questionsAsked: Array<{ stage: string; questions: QuestionDef[] }>;
  answersRecorded: Array<{ stage: string; answers: AnswerDef[] }>;
  documents: {
    requirements?: string;
    userStories?: string;
    applicationDesign?: string;
  };
}

export interface QuestionDef {
  id: string;
  text: string;
  options: string[];
}

export interface AnswerDef {
  question_id: string;
  answer: string;
}

export interface MeetingDocument {
  type: "requirements" | "user-stories" | "application-design";
  title: string;
  content: string;
  generatedAt: string;
}

/** Normalize variant stage names to canonical forms */
export const STAGE_NAME_MAP: Record<string, string> = {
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
  completed: "completed",
};

export function normalizeStage(stage: string): string {
  const lower = stage.toLowerCase().trim();
  return STAGE_NAME_MAP[lower] || lower;
}
