import type { WorkflowStateSnapshot } from "@audio-aidlc/shared";
import { FileText, CheckCircle, Circle, ArrowRight } from "lucide-react";

const STAGE_LABELS: Record<string, string> = {
  workspace_detection: "Workspace Detection",
  requirements_analysis: "Requirements Analysis",
  user_stories: "User Stories",
  workflow_planning: "Workflow Planning",
  application_design: "Application Design",
  completed: "Completed",
};

const ALL_STAGES = [
  "workspace_detection",
  "requirements_analysis",
  "user_stories",
  "workflow_planning",
  "application_design",
];

interface MeetingDisplayProps {
  state: WorkflowStateSnapshot | null;
}

export function MeetingDisplay({ state }: MeetingDisplayProps) {
  if (!state) {
    return (
      <div className="flex items-center justify-center h-full text-gray-500">
        <div className="text-center">
          <FileText className="w-16 h-16 mx-auto mb-4 opacity-50" />
          <p className="text-lg">Start a session to begin the AI-DLC workflow</p>
        </div>
      </div>
    );
  }

  const completedStages = state.stageHistory
    .filter((s) => s.status === "complete")
    .map((s) => s.stage);

  return (
    <div className="space-y-6">
      {/* Stage Progress */}
      <div className="bg-gray-800 rounded-xl p-4">
        <h2 className="text-sm font-semibold text-gray-400 uppercase mb-3">Stage Progress</h2>
        <div className="flex items-center gap-2 overflow-x-auto">
          {ALL_STAGES.map((stage, idx) => {
            const isComplete = completedStages.includes(stage);
            const isCurrent = state.currentStage === stage;

            return (
              <div key={stage} className="flex items-center">
                <div
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap ${
                    isComplete
                      ? "bg-green-900/50 text-green-400"
                      : isCurrent
                        ? "bg-blue-900/50 text-blue-400 ring-1 ring-blue-500"
                        : "bg-gray-700 text-gray-500"
                  }`}
                >
                  {isComplete ? (
                    <CheckCircle className="w-3.5 h-3.5" />
                  ) : (
                    <Circle className="w-3.5 h-3.5" />
                  )}
                  {STAGE_LABELS[stage] || stage}
                </div>
                {idx < ALL_STAGES.length - 1 && (
                  <ArrowRight className="w-4 h-4 text-gray-600 mx-1" />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Pending Questions */}
      {state.pendingQuestions.length > 0 && (
        <div className="bg-gray-800 rounded-xl p-4">
          <h2 className="text-sm font-semibold text-gray-400 uppercase mb-3">
            Pending Questions ({state.pendingQuestions[0].stage})
          </h2>
          <div className="space-y-3">
            {state.pendingQuestions.map((q) => (
              <div key={q.id} className="bg-gray-700/50 rounded-lg p-3">
                <p className="text-sm font-medium mb-2">{q.text}</p>
                <div className="flex flex-wrap gap-2">
                  {q.options.map((opt, i) => (
                    <span key={i} className="px-2 py-1 bg-gray-600 rounded text-xs">
                      {opt}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Generated Documents */}
      {state.documents.length > 0 && (
        <div className="bg-gray-800 rounded-xl p-4">
          <h2 className="text-sm font-semibold text-gray-400 uppercase mb-3">
            Generated Documents
          </h2>
          <div className="space-y-4">
            {state.documents.map((doc, idx) => (
              <div key={idx} className="bg-gray-700/50 rounded-lg p-4">
                <h3 className="text-sm font-semibold text-blue-400 mb-2">{doc.title}</h3>
                <pre className="text-xs text-gray-300 whitespace-pre-wrap font-mono max-h-64 overflow-y-auto">
                  {doc.content}
                </pre>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Approvals */}
      {state.approvals.length > 0 && (
        <div className="bg-gray-800 rounded-xl p-4">
          <h2 className="text-sm font-semibold text-gray-400 uppercase mb-3">Approvals</h2>
          <div className="space-y-2">
            {state.approvals.map((a, idx) => (
              <div key={idx} className="flex items-center gap-2 text-sm">
                <CheckCircle className="w-4 h-4 text-green-400" />
                <span>{STAGE_LABELS[a.stage] || a.stage}</span>
                <span className="text-gray-500 text-xs">
                  {new Date(a.timestamp).toLocaleTimeString()}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
