/**
 * Type definitions for Nova Sonic bidirectional streaming.
 */

export interface InferenceConfig {
  maxTokens: number;
  topP: number;
  temperature: number;
}

export type ContentType = "TEXT" | "AUDIO";
export type AudioType = "SPEECH";
export type AudioMediaType = "audio/lpcm";
export type TextMediaType = "text/plain";
export type ToolMediaType = "application/json";
export type Role = "USER" | "ASSISTANT" | "SYSTEM";

export interface AudioInputConfiguration {
  audioType: AudioType;
  encoding: "base64";
  mediaType: AudioMediaType;
  sampleRateHertz: number;
  sampleSizeBits: number;
  channelCount: number;
}

export interface AudioOutputConfiguration {
  audioType: AudioType;
  encoding: "base64";
  mediaType: AudioMediaType;
  sampleRateHertz: number;
  sampleSizeBits: number;
  channelCount: number;
  voiceId: string;
}

export interface TextInputConfiguration {
  mediaType: TextMediaType;
}

export interface TextOutputConfiguration {
  mediaType: TextMediaType;
}

export interface ToolOutputConfiguration {
  mediaType: ToolMediaType;
}

export interface ToolDefinition {
  toolSpec: {
    name: string;
    description: string;
    inputSchema: {
      json: string;
    };
  };
}

export interface ToolConfiguration {
  tools: ToolDefinition[];
}

// Event structures for sending to Nova Sonic
export interface SessionStartEvent {
  event: {
    sessionStart: {
      inferenceConfiguration: InferenceConfig;
    };
  };
}

export interface PromptStartEvent {
  event: {
    promptStart: {
      promptName: string;
      textOutputConfiguration: TextOutputConfiguration;
      audioOutputConfiguration: AudioOutputConfiguration;
      toolUseOutputConfiguration: ToolOutputConfiguration;
      toolConfiguration: ToolConfiguration;
    };
  };
}

export interface ContentStartEvent {
  event: {
    contentStart: {
      promptName: string;
      contentName: string;
      type: ContentType;
      interactive: boolean;
      role: Role;
      textInputConfiguration?: TextInputConfiguration;
      audioInputConfiguration?: AudioInputConfiguration;
    };
  };
}

export interface TextInputEvent {
  event: {
    textInput: {
      promptName: string;
      contentName: string;
      content: string;
    };
  };
}

export interface AudioInputEvent {
  event: {
    audioInput: {
      promptName: string;
      contentName: string;
      content: string; // base64
    };
  };
}

export interface ContentEndEvent {
  event: {
    contentEnd: {
      promptName: string;
      contentName: string;
    };
  };
}

export interface PromptEndEvent {
  event: {
    promptEnd: {
      promptName: string;
    };
  };
}

export interface SessionEndEvent {
  event: {
    sessionEnd: Record<string, never>;
  };
}

// Response event types
export interface TextOutputResponse {
  role: Role;
  content: string;
}

export interface AudioOutputResponse {
  content: string; // base64 encoded audio
}

export interface ContentStartResponse {
  type: ContentType;
  role?: Role;
}

export interface ContentEndResponse {
  type: ContentType;
  stopReason?: string;
}

export type StreamEvent =
  | SessionStartEvent
  | PromptStartEvent
  | ContentStartEvent
  | TextInputEvent
  | AudioInputEvent
  | ContentEndEvent
  | PromptEndEvent
  | SessionEndEvent;

// Callbacks for response handling
export interface StreamCallbacks {
  onTextOutput?: (text: TextOutputResponse) => void;
  onAudioOutput?: (audio: AudioOutputResponse) => void;
  onContentStart?: (content: ContentStartResponse) => void;
  onContentEnd?: (content: ContentEndResponse) => void;
  onError?: (error: unknown) => void;
  onComplete?: () => void;
}
