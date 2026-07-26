import { useState, useEffect, useCallback, useRef } from "react";
import type {
  ClientMessage,
  ServerMessage,
  WorkflowStateSnapshot,
} from "@audio-aidlc/shared";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "error" | "failed";

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  speaker?: string;
  timestamp: number;
}

export interface PendingApproval {
  stage: string;
  summary: string;
}

export interface UseWebSocketOptions {
  onAudioOutput?: (base64Pcm: string) => void;
}

export function useWebSocket(options: UseWebSocketOptions = {}) {
  const [connectionState, setConnectionState] = useState<ConnectionState>("disconnected");
  const [workflowState, setWorkflowState] = useState<WorkflowStateSnapshot | null>(null);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const onAudioOutputRef = useRef(options.onAudioOutput);
  onAudioOutputRef.current = options.onAudioOutput;

  const MAX_RECONNECT_ATTEMPTS = 10;
  const BASE_RECONNECT_DELAY_MS = 1000;
  const MAX_RECONNECT_DELAY_MS = 30000;

  const getReconnectDelay = useCallback(() => {
    const delay = Math.min(
      BASE_RECONNECT_DELAY_MS * Math.pow(2, reconnectAttemptsRef.current),
      MAX_RECONNECT_DELAY_MS
    );
    return delay;
  }, []);

  const connect = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) return;

    setConnectionState("connecting");

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${window.location.host}/ws`;
    const ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      setConnectionState("connected");
      reconnectAttemptsRef.current = 0; // Reset on successful connection
    };

    ws.onclose = () => {
      wsRef.current = null;

      // Clear any existing reconnect timer to prevent races
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }

      // Exponential backoff with max retries
      if (reconnectAttemptsRef.current < MAX_RECONNECT_ATTEMPTS) {
        setConnectionState("disconnected");
        const delay = getReconnectDelay();
        reconnectAttemptsRef.current += 1;
        reconnectTimeoutRef.current = setTimeout(connect, delay);
      } else {
        // Max retries exhausted - show failed state with manual reconnect option
        setConnectionState("failed");
      }
    };

    ws.onerror = () => {
      setConnectionState("error");
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as ServerMessage;
        handleServerMessage(msg);
      } catch {
        // Ignore parse errors
      }
    };

    wsRef.current = ws;
  }, []);

  const handleServerMessage = useCallback((msg: ServerMessage) => {
    switch (msg.type) {
      case "text-output":
        setTranscript((prev) => [
          ...prev,
          {
            id: `${Date.now()}-${Math.random()}`,
            role: msg.role,
            content: msg.content,
            speaker: msg.speaker,
            timestamp: Date.now(),
          },
        ]);
        break;

      case "workflow-state-update":
        setWorkflowState(msg.state);
        break;

      case "tool-use":
        setTranscript((prev) => [
          ...prev,
          {
            id: `${Date.now()}-${Math.random()}`,
            role: "system",
            content: `[Tool Call] ${msg.toolName}`,
            timestamp: Date.now(),
          },
        ]);
        break;

      case "tool-result-output": {
        let resultMessage = "done";
        try {
          const parsed = JSON.parse(msg.result);
          resultMessage = parsed.message || "done";
        } catch {
          resultMessage = msg.result || "done";
        }
        setTranscript((prev) => [
          ...prev,
          {
            id: `${Date.now()}-${Math.random()}`,
            role: "system",
            content: `[Tool Result] ${msg.toolName}: ${resultMessage}`,
            timestamp: Date.now(),
          },
        ]);
        break;
      }

      case "error":
        setTranscript((prev) => [
          ...prev,
          {
            id: `${Date.now()}-${Math.random()}`,
            role: "system",
            content: `[Error] ${msg.message}`,
            timestamp: Date.now(),
          },
        ]);
        break;

      case "session-ready":
        setTranscript((prev) => [
          ...prev,
          {
            id: `${Date.now()}-${Math.random()}`,
            role: "system",
            content: "[Session Ready] Connected to Nova 2 Sonic",
            timestamp: Date.now(),
          },
        ]);
        break;

      case "audio-output":
        if (onAudioOutputRef.current) {
          onAudioOutputRef.current(msg.data);
        }
        break;

      case "approval-request":
        setPendingApproval({ stage: msg.stage, summary: msg.summary });
        break;

      default:
        break;
    }
  }, []);

  const sendMessage = useCallback((msg: ClientMessage) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  }, []);

  const sendTextInput = useCallback(
    (speaker: string, text: string) => {
      sendMessage({ type: "text-input", speaker, text });
      setTranscript((prev) => [
        ...prev,
        {
          id: `${Date.now()}-${Math.random()}`,
          role: "user",
          content: text,
          speaker,
          timestamp: Date.now(),
        },
      ]);
    },
    [sendMessage]
  );

  const sendAudioData = useCallback(
    (speaker: string, data: string) => {
      sendMessage({ type: "audio-data", speaker, data });
    },
    [sendMessage]
  );

  const startSession = useCallback(() => {
    sendMessage({ type: "session-start" });
  }, [sendMessage]);

  const endSession = useCallback(() => {
    sendMessage({ type: "session-end" });
  }, [sendMessage]);

  const sendApprovalResponse = useCallback(
    (stage: string, approved: boolean) => {
      sendMessage({ type: "approval-response", stage, approved });
      setPendingApproval(null);
    },
    [sendMessage]
  );

  /** Manually reconnect after max retries are exhausted. */
  const reconnect = useCallback(() => {
    reconnectAttemptsRef.current = 0;
    connect();
  }, [connect]);

  useEffect(() => {
    connect();
    return () => {
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      wsRef.current?.close();
    };
  }, [connect]);

  return {
    connectionState,
    workflowState,
    transcript,
    pendingApproval,
    sendTextInput,
    sendAudioData,
    sendApprovalResponse,
    sendMessage,
    startSession,
    endSession,
    reconnect,
  };
}
