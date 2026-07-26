import { Wifi, WifiOff, Loader2 } from "lucide-react";
import type { ConnectionState } from "../hooks/useWebSocket.js";

interface ConnectionStatusProps {
  state: ConnectionState;
  onReconnect?: () => void;
}

export function ConnectionStatus({ state, onReconnect }: ConnectionStatusProps) {
  const config: Record<ConnectionState, { icon: React.ReactNode; label: string; color: string }> = {
    connected: {
      icon: <Wifi className="w-4 h-4" />,
      label: "Connected",
      color: "text-green-400",
    },
    connecting: {
      icon: <Loader2 className="w-4 h-4 animate-spin" />,
      label: "Connecting...",
      color: "text-yellow-400",
    },
    disconnected: {
      icon: <WifiOff className="w-4 h-4" />,
      label: "Disconnected",
      color: "text-gray-400",
    },
    error: {
      icon: <WifiOff className="w-4 h-4" />,
      label: "Error",
      color: "text-red-400",
    },
    failed: {
      icon: <WifiOff className="w-4 h-4" />,
      label: "Connection Failed",
      color: "text-red-400",
    },
  };

  const { icon, label, color } = config[state];

  return (
    <div className={`flex items-center gap-1.5 text-sm ${color}`} data-testid="connection-status">
      {icon}
      <span>{label}</span>
      {state === "failed" && onReconnect && (
        <button
          onClick={onReconnect}
          className="ml-2 px-2 py-0.5 bg-blue-600 hover:bg-blue-700 text-white text-xs rounded transition-colors"
          data-testid="reconnect-button"
        >
          Reconnect
        </button>
      )}
    </div>
  );
}
