import { useWebSocket } from "./hooks/useWebSocket.js";
import { useAudioRecorder } from "./hooks/useAudioRecorder.js";
import { useAudioPlayer } from "./hooks/useAudioPlayer.js";
import { PushToTalkButton } from "./components/PushToTalkButton.js";
import { MeetingDisplay } from "./components/MeetingDisplay.js";
import { TranscriptPanel } from "./components/TranscriptPanel.js";
import { ConnectionStatus } from "./components/ConnectionStatus.js";
import { useState, useCallback, useRef, useEffect } from "react";

export default function App() {
  const { playChunk, stop: stopAudio, resume: resumeAudio } = useAudioPlayer(24000);

  const {
    connectionState,
    workflowState,
    transcript,
    pendingApproval,
    sendTextInput,
    sendAudioData,
    sendApprovalResponse,
    startSession,
    endSession,
    reconnect,
  } = useWebSocket({ onAudioOutput: playChunk });
  const [textInput, setTextInput] = useState("");
  // Use a ref for activeSpeaker so the audio callback always sees the current value
  // without waiting for a React re-render cycle.
  const activeSpeakerRef = useRef<string | null>(null);

  const handleAudioChunk = useCallback(
    (base64Chunk: string) => {
      const speaker = activeSpeakerRef.current;
      if (speaker) {
        sendAudioData(speaker, base64Chunk);
      }
    },
    [sendAudioData]
  );

  const { startRecording, stopRecording } = useAudioRecorder({
    onAudioChunk: handleAudioChunk,
  });

  const handleStartSession = useCallback(() => {
    // Resume AudioContext on user gesture to comply with browser autoplay policy
    resumeAudio();
    startSession();
  }, [startSession, resumeAudio]);

  const handleEndSession = useCallback(() => {
    endSession();
    stopAudio();
  }, [endSession, stopAudio]);

  const handleRecordingStart = useCallback(
    (speaker: string) => {
      // Update ref synchronously before starting recording so audio frames
      // are never dropped due to async React state updates.
      activeSpeakerRef.current = speaker;
      startRecording();
    },
    [startRecording]
  );

  const handleRecordingStop = useCallback(() => {
    stopRecording();
    activeSpeakerRef.current = null;
  }, [stopRecording]);

  // Keyboard shortcuts: hold "A" for Person A mic, hold "B" for Person B mic
  useEffect(() => {
    const activeKeysRef = new Set<string>();

    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore if typing in an input/textarea
      const target = e.target as HTMLElement;
      if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") return;
      if (e.repeat) return;

      const key = e.key.toLowerCase();
      if ((key === "a" || key === "b") && !activeKeysRef.has(key)) {
        activeKeysRef.add(key);
        const speaker = key === "a" ? "person-a" : "person-b";
        handleRecordingStart(speaker);
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if ((key === "a" || key === "b") && activeKeysRef.has(key)) {
        activeKeysRef.delete(key);
        handleRecordingStop();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [handleRecordingStart, handleRecordingStop]);

  const handleSendText = (speaker: string) => {
    if (textInput.trim()) {
      sendTextInput(speaker, textInput.trim());
      setTextInput("");
    }
  };

  return (
    <div className="min-h-screen bg-gray-900 text-white flex flex-col">
      {/* Header */}
      <header className="border-b border-gray-700 px-6 py-4 flex items-center justify-between">
        <h1 className="text-xl font-bold">Audio AI-DLC</h1>
        <ConnectionStatus state={connectionState} onReconnect={reconnect} />
      </header>

      {/* Approval Dialog */}
      {pendingApproval && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="bg-gray-800 border border-gray-600 rounded-xl p-6 max-w-md w-full mx-4 shadow-2xl">
            <h2 className="text-lg font-bold mb-2">Approval Required</h2>
            <p className="text-sm text-gray-300 mb-1">
              Stage: <span className="font-medium text-white">{pendingApproval.stage}</span>
            </p>
            <p className="text-sm text-gray-400 mb-4">{pendingApproval.summary}</p>
            <div className="flex gap-3">
              <button
                onClick={() => sendApprovalResponse(pendingApproval.stage, true)}
                className="flex-1 px-4 py-2 bg-green-600 hover:bg-green-700 rounded-lg text-sm font-medium transition-colors"
              >
                Approve
              </button>
              <button
                onClick={() => sendApprovalResponse(pendingApproval.stage, false)}
                className="flex-1 px-4 py-2 bg-red-600 hover:bg-red-700 rounded-lg text-sm font-medium transition-colors"
              >
                Reject
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content - Two Panel Layout */}
      <main className="flex-1 flex overflow-hidden">
        {/* Left Panel - Controls */}
        <div className="w-80 border-r border-gray-700 flex flex-col p-4 gap-4 min-h-0">
          {/* Session Controls */}
          <div className="flex gap-2">
            <button
              onClick={handleStartSession}
              disabled={connectionState !== "connected"}
              className="flex-1 px-4 py-2 bg-green-600 hover:bg-green-700 disabled:bg-gray-600 disabled:cursor-not-allowed rounded-lg text-sm font-medium transition-colors"
            >
              Start Session
            </button>
            <button
              onClick={handleEndSession}
              disabled={connectionState !== "connected"}
              className="flex-1 px-4 py-2 bg-red-600 hover:bg-red-700 disabled:bg-gray-600 disabled:cursor-not-allowed rounded-lg text-sm font-medium transition-colors"
            >
              End Session
            </button>
          </div>

          {/* Push-to-Talk Buttons */}
          <div className="space-y-3">
            <PushToTalkButton
              speaker="person-a"
              label="Person A"
              shortcutKey="A"
              disabled={connectionState !== "connected"}
              onRecordingStart={() => handleRecordingStart("person-a")}
              onRecordingStop={handleRecordingStop}
            />
            <PushToTalkButton
              speaker="person-b"
              label="Person B"
              shortcutKey="B"
              disabled={connectionState !== "connected"}
              onRecordingStart={() => handleRecordingStart("person-b")}
              onRecordingStop={handleRecordingStop}
            />
          </div>

          {/* Text Input Fallback */}
          <div className="mt-4 space-y-2">
            <label className="text-sm text-gray-400">Text Input (Debug)</label>
            <textarea
              value={textInput}
              onChange={(e) => setTextInput(e.target.value)}
              placeholder="Type a message..."
              className="w-full px-3 py-2 bg-gray-800 border border-gray-600 rounded-lg text-sm resize-none h-20 focus:outline-none focus:border-blue-500"
            />
            <div className="flex gap-2">
              <button
                onClick={() => handleSendText("person-a")}
                disabled={connectionState !== "connected" || !textInput.trim()}
                className="flex-1 px-3 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:bg-gray-600 disabled:cursor-not-allowed rounded text-xs font-medium transition-colors"
              >
                Send as A
              </button>
              <button
                onClick={() => handleSendText("person-b")}
                disabled={connectionState !== "connected" || !textInput.trim()}
                className="flex-1 px-3 py-1.5 bg-purple-600 hover:bg-purple-700 disabled:bg-gray-600 disabled:cursor-not-allowed rounded text-xs font-medium transition-colors"
              >
                Send as B
              </button>
            </div>
          </div>

          {/* Transcript */}
          <div className="flex-1 min-h-0 overflow-hidden">
            <TranscriptPanel entries={transcript} />
          </div>
        </div>

        {/* Right Panel - Big Screen Meeting Display */}
        <div className="flex-1 overflow-auto p-6">
          <MeetingDisplay state={workflowState} />
        </div>
      </main>
    </div>
  );
}
