import { Mic, MicOff } from "lucide-react";
import { useState, useCallback } from "react";

interface PushToTalkButtonProps {
  speaker: string;
  label: string;
  shortcutKey?: string;
  disabled?: boolean;
  onRecordingStart?: () => void;
  onRecordingStop?: () => void;
}

export function PushToTalkButton({
  speaker,
  label,
  shortcutKey,
  disabled = false,
  onRecordingStart,
  onRecordingStop,
}: PushToTalkButtonProps) {
  const [isPressed, setIsPressed] = useState(false);

  const handlePointerDown = useCallback(() => {
    if (disabled) return;
    setIsPressed(true);
    onRecordingStart?.();
  }, [disabled, onRecordingStart]);

  const handlePointerUp = useCallback(() => {
    if (!isPressed) return;
    setIsPressed(false);
    onRecordingStop?.();
  }, [isPressed, onRecordingStop]);

  const colorClass = speaker === "person-a" ? "bg-blue-600 hover:bg-blue-700" : "bg-purple-600 hover:bg-purple-700";
  const activeColor = speaker === "person-a" ? "bg-blue-400" : "bg-purple-400";

  return (
    <button
      data-testid={`ptt-${speaker}`}
      className={`w-full py-4 rounded-xl font-medium flex items-center justify-center gap-2 transition-all select-none ${
        disabled
          ? "bg-gray-700 cursor-not-allowed text-gray-400"
          : isPressed
            ? `${activeColor} scale-95 ring-2 ring-white/50`
            : colorClass
      }`}
      disabled={disabled}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onPointerLeave={handlePointerUp}
    >
      {isPressed ? <Mic className="w-5 h-5 animate-pulse" /> : <MicOff className="w-5 h-5" />}
      <span>
        {label} {isPressed ? "(Recording...)" : `(Hold${shortcutKey ? ` / Key "${shortcutKey}"` : ""})`}
      </span>
    </button>
  );
}
