import { describe, it, expect, beforeEach } from "vitest";
import { executeTool, createWorkflowState } from "../aidlc-tools.js";
import type { WorkflowState } from "@audio-aidlc/shared";

describe("aidlc-tools", () => {
  let state: WorkflowState;

  beforeEach(() => {
    state = createWorkflowState();
  });

  describe("workspace_detection", () => {
    it("should detect greenfield project and advance stage", () => {
      const result = JSON.parse(
        executeTool("workspace_detection", JSON.stringify({ project_type: "greenfield" }), state)
      );
      expect(result.success).toBe(true);
      expect(result.project_type).toBe("greenfield");
      expect(state.currentStage).toBe("requirements_analysis");
      expect(state.stageHistory).toHaveLength(1);
      expect(state.stageHistory[0].stage).toBe("workspace_detection");
      expect(state.stageHistory[0].status).toBe("complete");
    });

    it("should detect brownfield project", () => {
      const result = JSON.parse(
        executeTool("workspace_detection", JSON.stringify({ project_type: "brownfield" }), state)
      );
      expect(result.success).toBe(true);
      expect(result.project_type).toBe("brownfield");
    });
  });

  describe("ask_questions", () => {
    it("should record questions asked", () => {
      const input = JSON.stringify({
        stage: "requirements",
        questions: [
          { id: "q1", text: "What is the target?", options: ["A) Web", "B) Mobile", "X) Other"] },
          { id: "q2", text: "Scale?", options: ["A) Small", "B) Large", "X) Other"] },
        ],
      });
      const result = JSON.parse(executeTool("ask_questions", input, state));
      expect(result.success).toBe(true);
      expect(result.awaiting_answers).toBe(true);
      expect(state.questionsAsked).toHaveLength(1);
      expect(state.questionsAsked[0].questions).toHaveLength(2);
    });
  });

  describe("record_answers", () => {
    it("should record user answers", () => {
      const input = JSON.stringify({
        stage: "requirements",
        answers: [
          { question_id: "q1", answer: "A" },
          { question_id: "q2", answer: "B" },
        ],
      });
      const result = JSON.parse(executeTool("record_answers", input, state));
      expect(result.success).toBe(true);
      expect(state.answersRecorded).toHaveLength(1);
      expect(state.answersRecorded[0].answers).toHaveLength(2);
    });
  });

  describe("analyze_answers", () => {
    it("should return no contradictions", () => {
      const result = JSON.parse(
        executeTool("analyze_answers", JSON.stringify({ stage: "requirements" }), state)
      );
      expect(result.success).toBe(true);
      expect(result.contradictions).toEqual([]);
      expect(result.ready_to_proceed).toBe(true);
    });
  });

  describe("generate_requirements", () => {
    it("should generate requirements document", () => {
      const input = JSON.stringify({
        intent_analysis: { request_type: "New Project", scope: "Full System", complexity: "High" },
        functional: [{ id: "FR-1", description: "User login", priority: "high" }],
        non_functional: [{ id: "NFR-1", description: "99.9% uptime", priority: "high" }],
      });
      const result = JSON.parse(executeTool("generate_requirements", input, state));
      expect(result.success).toBe(true);
      expect(result.functional_count).toBe(1);
      expect(result.non_functional_count).toBe(1);
      expect(state.documents.requirements).toContain("# Requirements Specification");
      expect(state.documents.requirements).toContain("User login");
    });
  });

  describe("generate_user_stories", () => {
    it("should generate user stories document", () => {
      const input = JSON.stringify({
        personas: [{ name: "Alice", role: "Sales Manager", goals: ["Track leads"] }],
        stories: [
          {
            id: "US-1",
            title: "View Dashboard",
            as_a: "sales manager",
            i_want: "see my leads",
            so_that: "I can prioritize",
          },
        ],
      });
      const result = JSON.parse(executeTool("generate_user_stories", input, state));
      expect(result.success).toBe(true);
      expect(result.personas_count).toBe(1);
      expect(result.stories_count).toBe(1);
      expect(state.documents.userStories).toContain("# User Stories");
    });
  });

  describe("generate_application_design", () => {
    it("should generate design document", () => {
      const input = JSON.stringify({
        components: [{ name: "Auth Service", responsibility: "Authentication" }],
        services: [{ name: "API Gateway", responsibility: "Routing" }],
        dependencies: [{ from: "Auth Service", to: "Database", type: "uses" }],
      });
      const result = JSON.parse(executeTool("generate_application_design", input, state));
      expect(result.success).toBe(true);
      expect(state.documents.applicationDesign).toContain("# Application Design");
      expect(state.documents.applicationDesign).toContain("Auth Service");
    });
  });

  describe("advance_stage", () => {
    it("should advance to next stage", () => {
      const input = JSON.stringify({
        from: "requirements_analysis",
        to: "user_stories",
        reason: "Requirements approved",
      });
      const result = JSON.parse(executeTool("advance_stage", input, state));
      expect(result.success).toBe(true);
      expect(state.currentStage).toBe("user_stories");
      expect(state.stageHistory).toHaveLength(1);
    });

    it("should normalize stage names", () => {
      const input = JSON.stringify({
        from: "requirements",
        to: "stories",
        reason: "Moving on",
      });
      const result = JSON.parse(executeTool("advance_stage", input, state));
      expect(result.success).toBe(true);
      expect(result.current_stage).toBe("user_stories");
      expect(state.currentStage).toBe("user_stories");
    });
  });

  describe("request_approval", () => {
    it("should auto-approve when wsManaged is not set (default/test path)", () => {
      const input = JSON.stringify({
        stage: "requirements_analysis",
        summary: "Requirements complete",
      });
      const result = JSON.parse(executeTool("request_approval", input, state));
      expect(result.success).toBe(true);
      expect(result.approved).toBe(true);
      expect(result.approver).toBe("auto_approve_fallback");
      expect(state.approvals).toHaveLength(1);
      expect(state.approvals[0].approved).toBe(true);
    });

    it("should return error when wsManaged is true", () => {
      const input = JSON.stringify({
        stage: "requirements_analysis",
        summary: "Requirements complete",
      });
      const result = JSON.parse(executeTool("request_approval", input, state, { wsManaged: true }));
      expect(result.success).toBe(false);
      expect(result.requires_ws_approval).toBe(true);
      expect(state.approvals).toHaveLength(0);
    });
  });

  describe("update_state", () => {
    it("should update state history", () => {
      const input = JSON.stringify({ stage: "workflow_planning", status: "complete" });
      const result = JSON.parse(executeTool("update_state", input, state));
      expect(result.success).toBe(true);
      expect(state.stageHistory).toHaveLength(1);
    });
  });

  describe("unknown tool", () => {
    it("should return error for unknown tool", () => {
      const result = JSON.parse(executeTool("unknown_tool", "{}", state));
      expect(result.success).toBe(false);
      expect(result.error).toContain("Unknown tool");
    });
  });

  describe("full workflow state machine", () => {
    it("should progress through all stages correctly", () => {
      // Stage 1: Workspace detection
      executeTool("workspace_detection", JSON.stringify({ project_type: "greenfield" }), state);
      expect(state.currentStage).toBe("requirements_analysis");

      // Stage 2: Requirements
      executeTool(
        "ask_questions",
        JSON.stringify({ stage: "requirements", questions: [{ id: "q1", text: "Q?", options: ["A", "B"] }] }),
        state
      );
      executeTool(
        "record_answers",
        JSON.stringify({ stage: "requirements", answers: [{ question_id: "q1", answer: "A" }] }),
        state
      );
      executeTool(
        "generate_requirements",
        JSON.stringify({ intent_analysis: {}, functional: [], non_functional: [] }),
        state
      );
      executeTool("request_approval", JSON.stringify({ stage: "requirements", summary: "Done" }), state);
      executeTool(
        "advance_stage",
        JSON.stringify({ from: "requirements_analysis", to: "user_stories", reason: "Approved" }),
        state
      );
      expect(state.currentStage).toBe("user_stories");

      // Stage 3: User Stories
      executeTool(
        "generate_user_stories",
        JSON.stringify({ personas: [], stories: [] }),
        state
      );
      executeTool("request_approval", JSON.stringify({ stage: "user_stories", summary: "Done" }), state);
      executeTool(
        "advance_stage",
        JSON.stringify({ from: "user_stories", to: "application_design", reason: "Approved" }),
        state
      );
      expect(state.currentStage).toBe("application_design");

      // Stage 4: Application Design
      executeTool(
        "generate_application_design",
        JSON.stringify({ components: [], services: [], dependencies: [] }),
        state
      );
      executeTool("request_approval", JSON.stringify({ stage: "application_design", summary: "Done" }), state);
      executeTool(
        "advance_stage",
        JSON.stringify({ from: "application_design", to: "completed", reason: "All done" }),
        state
      );
      expect(state.currentStage).toBe("completed");
      expect(state.approvals).toHaveLength(3);
      expect(state.documents.requirements).toBeDefined();
      expect(state.documents.userStories).toBeDefined();
      expect(state.documents.applicationDesign).toBeDefined();
    });
  });
});
