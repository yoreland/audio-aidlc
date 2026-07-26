/**
 * Nova Sonic Bidirectional Stream Client.
 *
 * Adapted from the reference implementation at:
 * https://github.com/aws-samples/amazon-nova-samples/tree/main/speech-to-speech/sample-codes/websocket-nodejs
 *
 * Key insight: With interactive mode, after sending audio data, silence must be
 * sent to trigger the model's end-of-speech detection. The stream must remain
 * open until the model produces its response.
 */

import {
  BedrockRuntimeClient,
  InvokeModelWithBidirectionalStreamCommand,
  type InvokeModelWithBidirectionalStreamCommandInput,
  type InvokeModelWithBidirectionalStreamOutput,
} from "@aws-sdk/client-bedrock-runtime";
import { NodeHttp2Handler } from "@smithy/node-http-handler";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { v4 as uuidv4 } from "uuid";

import type {
  StreamEvent,
  StreamCallbacks,
  InferenceConfig,
  AudioOutputConfiguration,
  TextOutputConfiguration,
  ToolOutputConfiguration,
  ToolConfiguration,
} from "./types.js";

import {
  MODEL_ID,
  REGION,
  DefaultInferenceConfiguration,
  DefaultAudioInputConfiguration,
  DefaultAudioOutputConfiguration,
  DefaultTextInputConfiguration,
  DefaultTextOutputConfiguration,
  DefaultToolOutputConfiguration,
  DefaultToolConfiguration,
  DefaultSystemPrompt,
  AUDIO_CHUNK_SIZE,
  AUDIO_CHUNK_DELAY_MS,
} from "./consts.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface SessionOptions {
  inferenceConfig?: InferenceConfig;
  audioOutputConfig?: AudioOutputConfiguration;
  textOutputConfig?: TextOutputConfiguration;
  toolOutputConfig?: ToolOutputConfiguration;
  toolConfig?: ToolConfiguration;
  systemPrompt?: string;
}

/**
 * Options for running a single-turn audio interaction.
 */
export interface SingleTurnOptions extends SessionOptions {
  /** The raw PCM audio buffer to send */
  audioBuffer: Buffer;
  /** Duration of silence to send after audio (ms). Default: 2000 */
  silenceDurationMs?: number;
  /** Override model ID. Defaults to MODEL_ID from consts. */
  modelId?: string;
}

export class NovaSonicBidirectionalStreamClient {
  private client: BedrockRuntimeClient;

  constructor() {
    this.client = new BedrockRuntimeClient({
      region: REGION,
      credentials: fromNodeProviderChain(),
      requestHandler: new NodeHttp2Handler({
        requestTimeout: 300_000,
        sessionTimeout: 300_000,
      }),
    });
  }

  /**
   * Run a single-turn interaction: send audio, get text + audio response.
   *
   * This is a high-level method that handles the full protocol flow:
   *   1. Session start
   *   2. Prompt start with config
   *   3. System prompt
   *   4. Audio input (chunked) + silence
   *   5. Wait for response
   *   6. Close session
   */
  async runSingleTurn(
    callbacks: StreamCallbacks,
    options: SingleTurnOptions
  ): Promise<void> {
    const promptName = uuidv4();
    const systemContentName = uuidv4();
    const audioContentName = uuidv4();

    const inferenceConfig =
      options.inferenceConfig ?? DefaultInferenceConfiguration;
    const audioOutputConfig =
      options.audioOutputConfig ?? DefaultAudioOutputConfiguration;
    const textOutputConfig =
      options.textOutputConfig ?? DefaultTextOutputConfiguration;
    const toolOutputConfig =
      options.toolOutputConfig ?? DefaultToolOutputConfiguration;
    const toolConfig = options.toolConfig ?? DefaultToolConfiguration;
    const systemPrompt = options.systemPrompt ?? DefaultSystemPrompt;
    const silenceDurationMs = options.silenceDurationMs ?? 2000;
    const audioBuffer = options.audioBuffer;

    // Promise that resolves when the model finishes responding.
    // Includes a 60-second timeout to avoid hanging forever if no
    // END_TURN / complete / error signal is received.
    let resolveResponse: () => void;
    const responsePromise = new Promise<void>((resolve) => {
      resolveResponse = resolve;
    });

    const RESPONSE_TIMEOUT_MS = 60_000;
    let responseTimeoutId: ReturnType<typeof setTimeout> | undefined;

    // Wrap callbacks to detect end of response
    const wrappedCallbacks: StreamCallbacks = {
      ...callbacks,
      onContentEnd: (content) => {
        callbacks.onContentEnd?.(content);
        if (content.stopReason === "END_TURN") {
          // Give a short delay for remaining audio chunks
          clearTimeout(responseTimeoutId);
          setTimeout(() => resolveResponse(), 1000);
        }
      },
      onComplete: () => {
        callbacks.onComplete?.();
        clearTimeout(responseTimeoutId);
        resolveResponse();
      },
      onError: (error) => {
        callbacks.onError?.(error);
        clearTimeout(responseTimeoutId);
        resolveResponse();
      },
    };

    // Build the async generator that produces all events
    const self = this;
    async function* eventGenerator(): AsyncGenerator<
      { chunk: { bytes: Uint8Array } },
      void,
      unknown
    > {
      function encode(event: StreamEvent): { chunk: { bytes: Uint8Array } } {
        return {
          chunk: { bytes: new TextEncoder().encode(JSON.stringify(event)) },
        };
      }

      // 1. Session start
      yield encode({
        event: {
          sessionStart: {
            inferenceConfiguration: inferenceConfig,
          },
        },
      });

      // 2. Prompt start
      yield encode({
        event: {
          promptStart: {
            promptName,
            textOutputConfiguration: textOutputConfig,
            audioOutputConfiguration: audioOutputConfig,
            toolUseOutputConfiguration: toolOutputConfig,
            toolConfiguration: toolConfig,
          },
        },
      });

      // 3. System prompt
      yield encode({
        event: {
          contentStart: {
            promptName,
            contentName: systemContentName,
            type: "TEXT",
            interactive: false,
            role: "SYSTEM",
            textInputConfiguration: DefaultTextInputConfiguration,
          },
        },
      });

      yield encode({
        event: {
          textInput: {
            promptName,
            contentName: systemContentName,
            content: systemPrompt,
          },
        },
      });

      yield encode({
        event: {
          contentEnd: {
            promptName,
            contentName: systemContentName,
          },
        },
      });

      // 4. Audio content start (interactive mode)
      yield encode({
        event: {
          contentStart: {
            promptName,
            contentName: audioContentName,
            type: "AUDIO",
            interactive: true,
            role: "USER",
            audioInputConfiguration: DefaultAudioInputConfiguration,
          },
        },
      });

      // 5. Stream audio chunks
      const totalChunks = Math.ceil(audioBuffer.length / AUDIO_CHUNK_SIZE);
      console.log(
        `  Streaming ${totalChunks} audio chunks (${audioBuffer.length} bytes)...`
      );

      for (let i = 0; i < audioBuffer.length; i += AUDIO_CHUNK_SIZE) {
        const chunk = audioBuffer.subarray(i, i + AUDIO_CHUNK_SIZE);
        yield encode({
          event: {
            audioInput: {
              promptName,
              contentName: audioContentName,
              content: chunk.toString("base64"),
            },
          },
        });
        await sleep(AUDIO_CHUNK_DELAY_MS);
      }

      // 6. Stream silence for end-of-speech detection
      const silenceChunk = Buffer.alloc(AUDIO_CHUNK_SIZE, 0);
      const bytesPerSecond = 16000 * 2; // 16kHz, 16-bit
      const totalSilenceBytes = Math.ceil(
        (bytesPerSecond * silenceDurationMs) / 1000
      );
      const silenceChunks = Math.ceil(totalSilenceBytes / AUDIO_CHUNK_SIZE);

      console.log(
        `  Streaming ${silenceDurationMs}ms of silence (${silenceChunks} chunks)...`
      );

      for (let i = 0; i < silenceChunks; i++) {
        yield encode({
          event: {
            audioInput: {
              promptName,
              contentName: audioContentName,
              content: silenceChunk.toString("base64"),
            },
          },
        });
        await sleep(AUDIO_CHUNK_DELAY_MS);
      }

      console.log("  Audio + silence sent. Waiting for model response...");

      // Start the deadlock-prevention timeout
      responseTimeoutId = setTimeout(() => {
        console.warn(
          "  WARNING: No END_TURN received within 60s after sending audio. " +
            "Resolving response promise to avoid deadlock."
        );
        resolveResponse();
      }, RESPONSE_TIMEOUT_MS);

      // 7. Wait for the model to finish responding
      await responsePromise;

      // 8. End audio content, prompt, and session
      yield encode({
        event: {
          contentEnd: {
            promptName,
            contentName: audioContentName,
          },
        },
      });

      yield encode({
        event: {
          promptEnd: {
            promptName,
          },
        },
      });

      yield encode({
        event: {
          sessionEnd: {},
        },
      });
    }

    // Process response stream
    async function processResponse(
      responseBody: AsyncIterable<InvokeModelWithBidirectionalStreamOutput>
    ): Promise<void> {
      for await (const event of responseBody) {
        if ("chunk" in event && event.chunk?.bytes) {
          const text = new TextDecoder().decode(event.chunk.bytes);
          try {
            const parsed = JSON.parse(text);

            if (parsed.event?.textOutput) {
              wrappedCallbacks.onTextOutput?.(parsed.event.textOutput);
            } else if (parsed.event?.audioOutput) {
              wrappedCallbacks.onAudioOutput?.(parsed.event.audioOutput);
            } else if (parsed.event?.contentStart) {
              wrappedCallbacks.onContentStart?.(parsed.event.contentStart);
            } else if (parsed.event?.contentEnd) {
              wrappedCallbacks.onContentEnd?.(parsed.event.contentEnd);
            }
          } catch {
            // Non-JSON response, skip
          }
        }
      }
      wrappedCallbacks.onComplete?.();
    }

    // Execute the bidirectional stream
    const input: InvokeModelWithBidirectionalStreamCommandInput = {
      modelId: options.modelId ?? MODEL_ID,
      body: eventGenerator(),
    };

    const command = new InvokeModelWithBidirectionalStreamCommand(input);

    try {
      const response = await self.client.send(command);

      if (response.body) {
        await processResponse(
          response.body as AsyncIterable<InvokeModelWithBidirectionalStreamOutput>
        );
      }
    } catch (err) {
      wrappedCallbacks.onError?.(err);
      throw err;
    }
  }
}
