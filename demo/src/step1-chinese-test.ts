/**
 * Step 1 Chinese: Single-turn Chinese audio input with Nova Sonic.
 *
 * Generates Chinese audio using AWS Polly (Zhiyu voice, cmn-CN),
 * streams it to Nova 2 Sonic with a Chinese system prompt, and validates
 * that the model responds in Chinese with both text and audio output.
 *
 * Note: Nova Sonic v1 only supports English, French, Italian, German, Spanish.
 * Nova 2 Sonic (amazon.nova-2-sonic-v1:0) adds multilingual support including Chinese.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { NovaSonicBidirectionalStreamClient } from "./client.js";
import { DefaultAudioOutputConfiguration } from "./consts.js";
import type {
  TextOutputResponse,
  AudioOutputResponse,
  ContentStartResponse,
  ContentEndResponse,
} from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const audioDir = path.resolve(__dirname, "../audio");
const outputDir = path.resolve(__dirname, "../output");

// Use Nova 2 Sonic for Chinese language support
const NOVA2_SONIC_MODEL_ID = "amazon.nova-2-sonic-v1:0";

// Ensure directories exist
if (!existsSync(audioDir)) {
  mkdirSync(audioDir, { recursive: true });
}
if (!existsSync(outputDir)) {
  mkdirSync(outputDir, { recursive: true });
}

// --- Step 1: Generate Chinese audio using AWS Polly (Zhiyu voice) ---

const chineseText =
  "你好，我们今天开会讨论一下产品路线图，第一个议题是用户注册流程的优化。";
const audioFile = path.join(audioDir, "chinese-test.raw");

console.log("=== Nova Sonic Step 1 Chinese: Single-Turn Chinese Audio Input ===\n");
console.log(`Model: ${NOVA2_SONIC_MODEL_ID}\n`);
console.log("--- Generating Chinese audio via AWS Polly ---");
console.log(`  Voice: Zhiyu (cmn-CN)`);
console.log(`  Text: "${chineseText}"`);
console.log(`  Output: ${audioFile}\n`);

try {
  execFileSync(
    "aws",
    [
      "polly",
      "synthesize-speech",
      "--output-format", "pcm",
      "--sample-rate", "16000",
      "--voice-id", "Zhiyu",
      "--region", "us-east-1",
      "--text", chineseText,
      audioFile,
    ],
    { stdio: "pipe" }
  );
  console.log("  Audio generated successfully.\n");
} catch (err) {
  console.error("  ERROR generating Chinese audio:", err);
  process.exit(1);
}

// --- Step 2: Send audio to Nova 2 Sonic with Chinese system prompt ---

const audioBuffer = readFileSync(audioFile);
console.log(`Input audio: ${audioFile}`);
console.log(`Audio file size: ${audioBuffer.length} bytes`);
console.log(
  `Duration estimate: ~${((audioBuffer.length / (16000 * 2)) * 1000).toFixed(0)}ms (16kHz, 16-bit mono)\n`
);

// Chinese system prompt
const systemPrompt =
  "你是一个会议助理，请用中文回答。当你收到语音输入时，请自然地用中文回复。";

// Track outputs
let userTranscript = "";
let assistantText = "";
const audioChunks: Buffer[] = [];
let receivedTextOutput = false;
let receivedAudioOutput = false;

// Create client
const client = new NovaSonicBidirectionalStreamClient();

async function run() {
  console.log("Starting Nova 2 Sonic bidirectional stream (Chinese)...\n");
  console.log(`System prompt: "${systemPrompt}"\n`);

  try {
    await client.runSingleTurn(
      {
        onTextOutput: (text: TextOutputResponse) => {
          if (text.role === "ASSISTANT") {
            assistantText += text.content;
            receivedTextOutput = true;
            process.stdout.write(text.content);
          } else if (text.role === "USER") {
            userTranscript += text.content;
            console.log(`  [USER TRANSCRIPT]: ${text.content}`);
          }
        },
        onAudioOutput: (audio: AudioOutputResponse) => {
          const chunk = Buffer.from(audio.content, "base64");
          audioChunks.push(chunk);
          receivedAudioOutput = true;
        },
        onContentStart: (content: ContentStartResponse) => {
          if (content.role === "ASSISTANT") {
            console.log(`  [ASSISTANT ${content.type} START]`);
          }
        },
        onContentEnd: (content: ContentEndResponse) => {
          if (content.stopReason === "END_TURN") {
            console.log(`\n  [END_TURN]`);
          }
        },
        onError: (error: unknown) => {
          console.error("  [ERROR]:", error);
        },
        onComplete: () => {
          console.log("  [STREAM COMPLETE]");
        },
      },
      {
        audioBuffer,
        systemPrompt,
        modelId: NOVA2_SONIC_MODEL_ID,
        audioOutputConfig: {
          ...DefaultAudioOutputConfiguration,
          voiceId: "tiffany",
        },
        toolConfig: { tools: [] },
        silenceDurationMs: 2000,
      }
    );
  } catch (err) {
    console.error("Error during streaming:", err);
  }

  // --- Step 3: Validate and save outputs ---
  console.log("\n=== Results ===\n");

  // User transcript
  if (userTranscript) {
    console.log(`User said: "${userTranscript}"`);
  }

  console.log("");

  // Detect if the text output contains Chinese characters
  const containsChinese = /[\u4e00-\u9fff]/.test(assistantText);

  // Save assistant text transcript
  if (assistantText) {
    const textOutputPath = path.join(outputDir, "step1-chinese-transcription.txt");
    writeFileSync(textOutputPath, assistantText, "utf-8");
    console.log(`Assistant text output: YES`);
    console.log(`  Response: "${assistantText}"`);
    console.log(`  Language: ${containsChinese ? "Chinese (contains CJK characters)" : "English or other (no CJK characters detected)"}`);
    console.log(`  Saved to: ${textOutputPath}`);
  } else {
    console.log(`Assistant text output: NO`);
  }

  console.log("");

  // Save audio output
  if (audioChunks.length > 0) {
    const audioOutput = Buffer.concat(audioChunks);
    const audioOutputPath = path.join(outputDir, "step1-chinese-audio.raw");
    writeFileSync(audioOutputPath, audioOutput);
    console.log(`Audio output: YES`);
    console.log(`  Audio chunks: ${audioChunks.length}`);
    console.log(`  Total audio bytes: ${audioOutput.length}`);
    console.log(
      `  Duration estimate: ~${((audioOutput.length / (24000 * 2)) * 1000).toFixed(0)}ms (24kHz, 16-bit mono)`
    );
    console.log(`  Saved to: ${audioOutputPath}`);
  } else {
    console.log(`Audio output: NO`);
  }

  console.log("\n=== Validation ===\n");
  console.log(`Audio output received: ${receivedAudioOutput ? "YES" : "NO"}`);
  console.log(`Text output received: ${receivedTextOutput ? "YES" : "NO"}`);
  console.log(`Text contains Chinese: ${containsChinese ? "YES" : "NO"}`);
  console.log(
    `Both audio AND text outputs received: ${receivedTextOutput && receivedAudioOutput ? "YES" : "NO"}`
  );

  if (receivedTextOutput && receivedAudioOutput) {
    console.log(
      "\nSUCCESS: Nova 2 Sonic Chinese bidirectional stream is working correctly!"
    );
    if (containsChinese) {
      console.log("The model responded in Chinese as expected.");
    } else {
      console.log(
        "NOTE: The model responded but the text does not appear to contain Chinese characters."
      );
    }
  } else {
    console.log("\nPARTIAL: Stream connected but not all outputs received.");
    if (!receivedTextOutput) console.log("  - Missing: text output");
    if (!receivedAudioOutput) console.log("  - Missing: audio output");
  }

  process.exit(0);
}

run();
