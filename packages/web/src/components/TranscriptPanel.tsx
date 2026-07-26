import { useRef, useEffect } from "react";
import type { TranscriptEntry } from "../hooks/useWebSocket.js";

interface TranscriptPanelProps {
  entries: TranscriptEntry[];
}

export function TranscriptPanel({ entries }: TranscriptPanelProps) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (bottomRef.current && typeof bottomRef.current.scrollIntoView === "function") {
      bottomRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [entries.length]);

  if (entries.length === 0) {
    return (
      <div className="h-full flex items-center justify-center text-gray-500 text-sm">
        No messages yet
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto space-y-2 text-xs" data-testid="transcript-panel">
      {entries.map((entry) => (
        <div
          key={entry.id}
          className={`px-2 py-1.5 rounded ${
            entry.role === "user"
              ? "bg-blue-900/30 text-blue-300"
              : entry.role === "assistant"
                ? "bg-green-900/30 text-green-300"
                : "bg-gray-800 text-gray-400 italic"
          }`}
        >
          <span className="font-semibold">
            {entry.role === "user"
              ? entry.speaker || "User"
              : entry.role === "assistant"
                ? "AI"
                : "System"}
            :{" "}
          </span>
          <span>{entry.content}</span>
        </div>
      ))}
      <div ref={bottomRef} />
    </div>
  );
}
