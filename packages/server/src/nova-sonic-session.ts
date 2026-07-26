/**
 * NovaSonicSession - manages a single persistent bidirectional stream to Nova 2 Sonic.
 * Ported from demo/src/step5-full-aidlc-workflow.ts
 */

import { EventEmitter } from "node:events";
import { v4 as uuidv4 } from "uuid";
import {
  BedrockRuntimeClient,
  InvokeModelWithBidirectionalStreamCommand,
  type InvokeModelWithBidirectionalStreamCommandInput,
  type InvokeModelWithBidirectionalStreamOutput,
} from "@aws-sdk/client-bedrock-runtime";
import { NodeHttp2Handler } from "@smithy/node-http-handler";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import {
  MODEL_ID,
  AWS_REGION,
  VOICE_ID,
  AUDIO_CHUNK_DELAY_MS,
} from "@audio-aidlc/shared";
import type { ToolDefinition } from "@audio-aidlc/shared";
import { EventQueue } from "./event-queue.js";

export interface NovaSonicSessionEvents {
  textOutput: [data: { role: string; content: string }];
  audioOutput: [data: { content: string }];
  toolUse: [data: { toolName: string; toolUseId: string; content: string }];
  turnEnd: [];
  error: [error: unknown];
  closed: [];
}

export class NovaSonicSession extends EventEmitter {
  private client: BedrockRuntimeClient;
  private eventQueue: EventQueue;
  private promptName: string;
  private audioContentName: string;
  private silenceInterval: ReturnType<typeof setInterval> | null = null;
  private active = false;
  private toolDefinitions: ToolDefinition[];
  private systemPrompt: string;

  constructor(toolDefinitions: ToolDefinition[], systemPrompt: string) {
    super();
    this.client = new BedrockRuntimeClient({
      region: AWS_REGION,
      credentials: fromNodeProviderChain(),
      requestHandler: new NodeHttp2Handler({
        requestTimeout: 600_000,
        sessionTimeout: 600_000,
      }),
    });
    this.eventQueue = new EventQueue();
    this.promptName = uuidv4();
    this.audioContentName = uuidv4();
    this.toolDefinitions = toolDefinitions;
    this.systemPrompt = systemPrompt;
  }

  get isActive(): boolean {
    return this.active;
  }

  async startSession(): Promise<void> {
    this.active = true;
    console.log("[NovaSonicSession] Starting session...");
    console.log(`[NovaSonicSession] Model: ${MODEL_ID}, Region: ${AWS_REGION}, Voice: ${VOICE_ID}`);
    console.log(`[NovaSonicSession] Silence interval: ${AUDIO_CHUNK_DELAY_MS}ms`);

    // Enqueue session setup events
    this.eventQueue.enqueue({
      event: {
        sessionStart: {
          inferenceConfiguration: {
            maxTokens: 4096,
            topP: 0.9,
            temperature: 0.7,
          },
        },
      },
    });

    this.eventQueue.enqueue({
      event: {
        promptStart: {
          promptName: this.promptName,
          textOutputConfiguration: { mediaType: "text/plain" },
          audioOutputConfiguration: {
            audioType: "SPEECH",
            encoding: "base64",
            mediaType: "audio/lpcm",
            sampleRateHertz: 24000,
            sampleSizeBits: 16,
            channelCount: 1,
            voiceId: VOICE_ID,
          },
          toolUseOutputConfiguration: { mediaType: "application/json" },
          toolConfiguration: { tools: this.toolDefinitions },
        },
      },
    });

    // System prompt
    const systemContentName = uuidv4();
    this.eventQueue.enqueue({
      event: {
        contentStart: {
          promptName: this.promptName,
          contentName: systemContentName,
          type: "TEXT",
          interactive: false,
          role: "SYSTEM",
          textInputConfiguration: { mediaType: "text/plain" },
        },
      },
    });

    this.eventQueue.enqueue({
      event: {
        textInput: {
          promptName: this.promptName,
          contentName: systemContentName,
          content: this.systemPrompt,
        },
      },
    });

    this.eventQueue.enqueue({
      event: {
        contentEnd: {
          promptName: this.promptName,
          contentName: systemContentName,
        },
      },
    });

    // Audio content start (interactive mode - stays open for push-to-talk)
    this.eventQueue.enqueue({
      event: {
        contentStart: {
          promptName: this.promptName,
          contentName: this.audioContentName,
          type: "AUDIO",
          interactive: true,
          role: "USER",
          audioInputConfiguration: {
            audioType: "SPEECH",
            encoding: "base64",
            mediaType: "audio/lpcm",
            sampleRateHertz: 16000,
            sampleSizeBits: 16,
            channelCount: 1,
          },
        },
      },
    });

    // Start silent audio background loop
    this.startSilenceLoop();

    // Start the bidirectional stream
    this.runStream().catch((err) => {
      console.error("[NovaSonicSession] runStream failed:", err);
      if (err instanceof Error) {
        console.error("[NovaSonicSession] Error name:", err.name);
        console.error("[NovaSonicSession] Error message:", err.message);
        console.error("[NovaSonicSession] Stack trace:", err.stack);
        if ("cause" in err) {
          console.error("[NovaSonicSession] Cause:", err.cause);
        }
      }
      this.emit("error", err);
    });
  }

  sendTextMessage(speaker: string, text: string): void {
    if (!this.active) return;

    const contentName = uuidv4();

    this.eventQueue.enqueue({
      event: {
        contentStart: {
          promptName: this.promptName,
          contentName,
          type: "TEXT",
          interactive: true,
          role: "USER",
          textInputConfiguration: { mediaType: "text/plain" },
        },
      },
    });

    this.eventQueue.enqueue({
      event: {
        textInput: {
          promptName: this.promptName,
          contentName,
          content: `[${speaker}]: ${text}`,
        },
      },
    });

    this.eventQueue.enqueue({
      event: {
        contentEnd: {
          promptName: this.promptName,
          contentName,
        },
      },
    });
  }

  sendAudioChunk(base64Audio: string): void {
    if (!this.active) return;

    this.eventQueue.enqueue({
      event: {
        audioInput: {
          promptName: this.promptName,
          contentName: this.audioContentName,
          content: base64Audio,
        },
      },
    });
  }

  sendToolResult(toolUseId: string, result: string): void {
    if (!this.active) return;

    const contentName = uuidv4();

    this.eventQueue.enqueue({
      event: {
        contentStart: {
          promptName: this.promptName,
          contentName,
          type: "TOOL",
          interactive: false,
          role: "TOOL",
          toolResultInputConfiguration: {
            toolUseId,
            type: "TEXT",
            textInputConfiguration: { mediaType: "text/plain" },
          },
        },
      },
    });

    this.eventQueue.enqueue({
      event: {
        textInput: {
          promptName: this.promptName,
          contentName,
          content: result,
        },
      },
    });

    this.eventQueue.enqueue({
      event: {
        contentEnd: {
          promptName: this.promptName,
          contentName,
        },
      },
    });
  }

  async endSession(): Promise<void> {
    if (!this.active) return;
    this.active = false;

    this.stopSilenceLoop();

    this.eventQueue.enqueue({
      event: {
        contentEnd: {
          promptName: this.promptName,
          contentName: this.audioContentName,
        },
      },
    });

    this.eventQueue.enqueue({
      event: {
        promptEnd: {
          promptName: this.promptName,
        },
      },
    });

    this.eventQueue.enqueue({
      event: {
        sessionEnd: {},
      },
    });

    this.eventQueue.close();

    // Timeout guard: forcefully clean up if stream is stuck after 5 seconds
    const cleanupTimeout = setTimeout(() => {
      this.stopSilenceLoop();
      if (!this.eventQueue.isClosed) {
        this.eventQueue.close();
      }
      this.emit("closed");
    }, 5000);

    // Clear the timeout if the stream ends naturally (via the 'closed' event)
    this.once("closed", () => {
      clearTimeout(cleanupTimeout);
    });
  }

  private startSilenceLoop(): void {
    // Send silence periodically to keep the stream alive
    const silenceChunk = Buffer.alloc(1024, 0).toString("base64");
    this.silenceInterval = setInterval(() => {
      if (!this.active) {
        this.stopSilenceLoop();
        return;
      }
      this.eventQueue.enqueue({
        event: {
          audioInput: {
            promptName: this.promptName,
            contentName: this.audioContentName,
            content: silenceChunk,
          },
        },
      });
    }, AUDIO_CHUNK_DELAY_MS);
  }

  private stopSilenceLoop(): void {
    if (this.silenceInterval) {
      clearInterval(this.silenceInterval);
      this.silenceInterval = null;
    }
  }

  private async runStream(): Promise<void> {
    const input: InvokeModelWithBidirectionalStreamCommandInput = {
      modelId: MODEL_ID,
      body: this.eventQueue[Symbol.asyncIterator](),
    };

    const command = new InvokeModelWithBidirectionalStreamCommand(input);

    console.log(`[NovaSonicSession] Starting bidirectional stream with model: ${MODEL_ID}`);

    try {
      const response = await this.client.send(command);

      console.log("[NovaSonicSession] Stream connected successfully");

      if (response.body) {
        await this.processResponse(
          response.body as AsyncIterable<InvokeModelWithBidirectionalStreamOutput>
        );
      }
    } catch (err) {
      console.error("[NovaSonicSession] Stream error:", err);
      if (err instanceof Error) {
        console.error("[NovaSonicSession] Error name:", err.name);
        console.error("[NovaSonicSession] Error message:", err.message);
        console.error("[NovaSonicSession] Stack trace:", err.stack);
        if ("cause" in err) {
          console.error("[NovaSonicSession] Cause:", JSON.stringify(err.cause, null, 2));
        }
        // Log any additional properties (AWS SDK errors often have metadata)
        const anyErr = err as unknown as Record<string, unknown>;
        if (anyErr["$metadata"]) {
          console.error("[NovaSonicSession] AWS metadata:", JSON.stringify(anyErr["$metadata"], null, 2));
        }
        if (anyErr["Code"]) {
          console.error("[NovaSonicSession] AWS error code:", anyErr["Code"]);
        }
      }
      if (this.active) {
        this.emit("error", err);
      }
    } finally {
      this.active = false;
      this.stopSilenceLoop();
      this.emit("closed");
    }
  }

  private async processResponse(
    body: AsyncIterable<InvokeModelWithBidirectionalStreamOutput>
  ): Promise<void> {
    console.log("[NovaSonicSession] Processing response stream...");
    let currentToolUseId = "";
    let currentToolName = "";
    let toolInputBuffer = "";

    for await (const event of body) {
      // Handle error events from the stream
      if ("internalServerException" in event) {
        console.error("[NovaSonicSession] InternalServerException in stream:", event.internalServerException);
        this.emit("error", new Error(`InternalServerException: ${JSON.stringify(event.internalServerException)}`));
        continue;
      }
      if ("modelStreamErrorException" in event) {
        console.error("[NovaSonicSession] ModelStreamErrorException:", event.modelStreamErrorException);
        this.emit("error", new Error(`ModelStreamError: ${JSON.stringify(event.modelStreamErrorException)}`));
        continue;
      }
      if ("validationException" in event) {
        console.error("[NovaSonicSession] ValidationException:", event.validationException);
        this.emit("error", new Error(`ValidationException: ${JSON.stringify(event.validationException)}`));
        continue;
      }
      if ("throttlingException" in event) {
        console.error("[NovaSonicSession] ThrottlingException:", event.throttlingException);
        this.emit("error", new Error(`ThrottlingException: ${JSON.stringify(event.throttlingException)}`));
        continue;
      }
      if ("modelTimeoutException" in event) {
        console.error("[NovaSonicSession] ModelTimeoutException:", event.modelTimeoutException);
        this.emit("error", new Error(`ModelTimeoutException: ${JSON.stringify(event.modelTimeoutException)}`));
        continue;
      }
      if ("serviceUnavailableException" in event) {
        console.error("[NovaSonicSession] ServiceUnavailableException:", event.serviceUnavailableException);
        this.emit("error", new Error(`ServiceUnavailableException: ${JSON.stringify(event.serviceUnavailableException)}`));
        continue;
      }

      if ("chunk" in event && event.chunk?.bytes) {
        const text = new TextDecoder().decode(event.chunk.bytes);
        try {
          const parsed = JSON.parse(text);

          if (parsed.event?.contentStart) {
            const cs = parsed.event.contentStart;
            if (cs.type === "TOOL") {
              currentToolUseId = cs.toolUseId || "";
              currentToolName = cs.toolName || "";
              toolInputBuffer = "";
            }
          } else if (parsed.event?.textOutput) {
            const to = parsed.event.textOutput;
            if (currentToolUseId && currentToolName) {
              // This is tool input content
              toolInputBuffer += to.content || "";
            } else {
              this.emit("textOutput", {
                role: to.role || "ASSISTANT",
                content: to.content || "",
              });
            }
          } else if (parsed.event?.audioOutput) {
            this.emit("audioOutput", {
              content: parsed.event.audioOutput.content || "",
            });
          } else if (parsed.event?.contentEnd) {
            const ce = parsed.event.contentEnd;
            if (ce.type === "TOOL" && currentToolUseId && currentToolName) {
              this.emit("toolUse", {
                toolName: currentToolName,
                toolUseId: currentToolUseId,
                content: toolInputBuffer,
              });
              currentToolUseId = "";
              currentToolName = "";
              toolInputBuffer = "";
            }
            if (ce.stopReason === "END_TURN") {
              this.emit("turnEnd");
            }
          }
        } catch {
          // Non-JSON response, skip
        }
      }
    }
  }
}
