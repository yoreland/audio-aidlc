import { useState, useEffect, useCallback, useRef } from "react";
import type {
  ClientMessage,
  ServerMessage,
  WorkflowStateSnapshot,
} from "@audio-aidlc/shared";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "error";

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  speaker?: string;
  timestamp: number;
}

export function useWebSocket() {
  const [connectionState, setConnectionState] = useState<ConnectionState>("disconnected");
  const [workflowState, setWorkflowState] = useState<WorkflowStateSnapshot | null>(null);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const connect = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) return;

    setConnectionState("connecting");

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${window.location.host}/ws`;
    const ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      setConnectionState("connected");
    };

    ws.onclose = () => {
      setConnectionState("disconnected");
      wsRef.current = null;
      // Auto reconnect after 3 seconds
      reconnectTimeoutRef.current = setTimeout(connect, 3000);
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

      case "tool-result-output":
        setTranscript((prev) => [
          ...prev,
          {
            id: `${Date.now()}-${Math.random()}`,
            role: "system",
            content: `[Tool Result] ${msg.toolName}: ${JSON.parse(msg.result).message || "done"}`,
            timestamp: Date.now(),
          },
        ]);
        break;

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
    sendTextInput,
    sendAudioData,
    sendMessage,
    startSession,
    endSession,
  };
}
