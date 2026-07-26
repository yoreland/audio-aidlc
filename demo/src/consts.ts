/**
 * Default configurations for Nova Sonic bidirectional streaming.
 */

import type {
  InferenceConfig,
  AudioInputConfiguration,
  AudioOutputConfiguration,
  TextInputConfiguration,
  TextOutputConfiguration,
  ToolOutputConfiguration,
  ToolConfiguration,
} from "./types.js";

export const MODEL_ID = "amazon.nova-sonic-v1:0";
export const REGION = "us-east-1";

export const DefaultInferenceConfiguration: InferenceConfig = {
  maxTokens: 1024,
  topP: 0.9,
  temperature: 0.7,
};

export const DefaultAudioInputConfiguration: AudioInputConfiguration = {
  audioType: "SPEECH",
  encoding: "base64",
  mediaType: "audio/lpcm",
  sampleRateHertz: 16000,
  sampleSizeBits: 16,
  channelCount: 1,
};

export const DefaultAudioOutputConfiguration: AudioOutputConfiguration = {
  audioType: "SPEECH",
  encoding: "base64",
  mediaType: "audio/lpcm",
  sampleRateHertz: 24000,
  sampleSizeBits: 16,
  channelCount: 1,
  voiceId: "tiffany",
};

export const DefaultTextInputConfiguration: TextInputConfiguration = {
  mediaType: "text/plain",
};

export const DefaultTextOutputConfiguration: TextOutputConfiguration = {
  mediaType: "text/plain",
};

export const DefaultToolOutputConfiguration: ToolOutputConfiguration = {
  mediaType: "application/json",
};

export const DefaultToolConfiguration: ToolConfiguration = {
  tools: [
    {
      toolSpec: {
        name: "getDateAndTimeTool",
        description:
          "Get the current date and time in the specified format and timezone.",
        inputSchema: {
          json: JSON.stringify({
            type: "object",
            properties: {
              format: {
                type: "string",
                description:
                  'The format of the date and time, e.g., "YYYY-MM-DD HH:mm:ss"',
              },
              timezone: {
                type: "string",
                description:
                  'The timezone, e.g., "America/New_York", "UTC", "Asia/Tokyo"',
              },
            },
            required: ["format", "timezone"],
          }),
        },
      },
    },
  ],
};

export const DefaultSystemPrompt =
  "You are a helpful assistant. When you receive audio input, please respond naturally and helpfully. Provide both verbal and detailed responses.";

// Audio chunking constants
export const AUDIO_CHUNK_SIZE = 1024; // bytes per chunk
export const AUDIO_CHUNK_DELAY_MS = 30; // ms between chunks (simulates real-time)
