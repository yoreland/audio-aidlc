import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ConnectionStatus } from "../components/ConnectionStatus.js";
import { PushToTalkButton } from "../components/PushToTalkButton.js";
import { TranscriptPanel } from "../components/TranscriptPanel.js";
import { MeetingDisplay } from "../components/MeetingDisplay.js";

describe("ConnectionStatus", () => {
  it("renders connected state", () => {
    render(<ConnectionStatus state="connected" />);
    expect(screen.getByText("Connected")).toBeInTheDocument();
  });

  it("renders disconnected state", () => {
    render(<ConnectionStatus state="disconnected" />);
    expect(screen.getByText("Disconnected")).toBeInTheDocument();
  });

  it("renders connecting state", () => {
    render(<ConnectionStatus state="connecting" />);
    expect(screen.getByText("Connecting...")).toBeInTheDocument();
  });

  it("renders error state", () => {
    render(<ConnectionStatus state="error" />);
    expect(screen.getByText("Error")).toBeInTheDocument();
  });

  it("renders failed state with reconnect button", () => {
    const onReconnect = vi.fn();
    render(<ConnectionStatus state="failed" onReconnect={onReconnect} />);
    expect(screen.getByText("Connection Failed")).toBeInTheDocument();
    const button = screen.getByTestId("reconnect-button");
    expect(button).toBeInTheDocument();
    button.click();
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it("renders failed state without button when onReconnect is not provided", () => {
    render(<ConnectionStatus state="failed" />);
    expect(screen.getByText("Connection Failed")).toBeInTheDocument();
    expect(screen.queryByTestId("reconnect-button")).not.toBeInTheDocument();
  });
});

describe("PushToTalkButton", () => {
  it("renders with label for person-a", () => {
    render(<PushToTalkButton speaker="person-a" label="Person A" />);
    expect(screen.getByText(/Person A/)).toBeInTheDocument();
    expect(screen.getByText(/Hold to Talk/)).toBeInTheDocument();
  });

  it("renders disabled state", () => {
    render(<PushToTalkButton speaker="person-b" label="Person B" disabled />);
    const button = screen.getByTestId("ptt-person-b");
    expect(button).toBeDisabled();
  });
});

describe("TranscriptPanel", () => {
  it("renders empty state", () => {
    render(<TranscriptPanel entries={[]} />);
    expect(screen.getByText("No messages yet")).toBeInTheDocument();
  });

  it("renders transcript entries", () => {
    const entries = [
      { id: "1", role: "user" as const, content: "Hello", speaker: "person-a", timestamp: Date.now() },
      { id: "2", role: "assistant" as const, content: "Hi there", timestamp: Date.now() },
    ];
    render(<TranscriptPanel entries={entries} />);
    expect(screen.getByText("Hello")).toBeInTheDocument();
    expect(screen.getByText("Hi there")).toBeInTheDocument();
  });
});

describe("MeetingDisplay", () => {
  it("renders empty state when no workflow", () => {
    render(<MeetingDisplay state={null} />);
    expect(screen.getByText(/Start a session/)).toBeInTheDocument();
  });

  it("renders workflow state with stages", () => {
    const state = {
      currentStage: "requirements_analysis",
      stageHistory: [{ stage: "workspace_detection", status: "complete", timestamp: new Date().toISOString() }],
      pendingQuestions: [],
      documents: [],
      approvals: [],
    };
    render(<MeetingDisplay state={state} />);
    expect(screen.getByText("Stage Progress")).toBeInTheDocument();
    expect(screen.getByText("Requirements Analysis")).toBeInTheDocument();
  });

  it("renders pending questions", () => {
    const state = {
      currentStage: "requirements_analysis",
      stageHistory: [],
      pendingQuestions: [
        { id: "q1", text: "What platform?", options: ["A) Web", "B) Mobile"], stage: "requirements" },
      ],
      documents: [],
      approvals: [],
    };
    render(<MeetingDisplay state={state} />);
    expect(screen.getByText("What platform?")).toBeInTheDocument();
    expect(screen.getByText("A) Web")).toBeInTheDocument();
  });

  it("renders generated documents", () => {
    const state = {
      currentStage: "user_stories",
      stageHistory: [],
      pendingQuestions: [],
      documents: [
        {
          type: "requirements" as const,
          title: "Requirements Specification",
          content: "# Requirements\n\nTest content",
          generatedAt: new Date().toISOString(),
        },
      ],
      approvals: [],
    };
    render(<MeetingDisplay state={state} />);
    expect(screen.getByText("Requirements Specification")).toBeInTheDocument();
    expect(screen.getByText(/Test content/)).toBeInTheDocument();
  });
});
