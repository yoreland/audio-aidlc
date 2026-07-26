/**
 * Step 1: Single-turn audio file input with Nova Sonic.
 *
 * Reads a PCM audio file, streams it to Nova Sonic via bidirectional streaming,
 * sends silence to trigger end-of-speech detection, and captures both text
 * transcript and audio output responses.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { NovaSonicBidirectionalStreamClient } from "./client.js";
import type {
  TextOutputResponse,
  AudioOutputResponse,
  ContentStartResponse,
  ContentEndResponse,
} from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const audioDir = path.resolve(__dirname, "../audio");
const outputDir = path.resolve(__dirname, "../output");

// Ensure output directory exists
if (!existsSync(outputDir)) {
  mkdirSync(outputDir, { recursive: true });
}

// Choose audio file to send
const audioFile = path.join(audioDir, "meeting-start.raw");

if (!existsSync(audioFile)) {
  console.error(`Audio file not found: ${audioFile}`);
  console.error(
    "Run 'npm run generate-audio' first to generate test audio files."
  );
  process.exit(1);
}

console.log("=== Nova Sonic Step 1: Single-Turn Audio Input ===\n");
console.log(`Input audio: ${audioFile}`);
console.log(`Output dir:  ${outputDir}\n`);

// Read the audio file
const audioBuffer = readFileSync(audioFile);
console.log(`Audio file size: ${audioBuffer.length} bytes`);
console.log(
  `Duration estimate: ~${((audioBuffer.length / (16000 * 2)) * 1000).toFixed(0)}ms (16kHz, 16-bit mono)\n`
);

// Track outputs
let userTranscript = "";
let assistantText = "";
const audioChunks: Buffer[] = [];
let receivedTextOutput = false;
let receivedAudioOutput = false;

// Create client
const client = new NovaSonicBidirectionalStreamClient();

async function run() {
  console.log("Starting Nova Sonic bidirectional stream...\n");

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
        systemPrompt:
          "You are a helpful and friendly meeting assistant. Respond naturally to what the user says. Keep your responses concise but informative.",
        toolConfig: { tools: [] },
        silenceDurationMs: 2000,
      }
    );
  } catch (err) {
    console.error("Error during streaming:", err);
  }

  // Save outputs
  console.log("\n=== Results ===\n");

  // User transcript
  if (userTranscript) {
    console.log(`User said: "${userTranscript}"`);
  }

  console.log("");

  // Save assistant text transcript
  if (assistantText) {
    const textOutputPath = path.join(outputDir, "step1-transcription.txt");
    writeFileSync(textOutputPath, assistantText, "utf-8");
    console.log(`Assistant text output: YES`);
    console.log(`  Response: "${assistantText}"`);
    console.log(`  Saved to: ${textOutputPath}`);
  } else {
    console.log(`Assistant text output: NO`);
  }

  console.log("");

  // Save audio output
  if (audioChunks.length > 0) {
    const audioOutput = Buffer.concat(audioChunks);
    const audioOutputPath = path.join(outputDir, "step1-audio.raw");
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
  console.log(
    `Both audio AND text outputs received: ${receivedTextOutput && receivedAudioOutput ? "YES" : "NO"}`
  );

  if (receivedTextOutput && receivedAudioOutput) {
    console.log(
      "\nSUCCESS: Nova Sonic bidirectional stream is working correctly!"
    );
    console.log("Both text transcription and audio response were received.");
  } else {
    console.log("\nPARTIAL: Stream connected but not all outputs received.");
    if (!receivedTextOutput) console.log("  - Missing: text output");
    if (!receivedAudioOutput) console.log("  - Missing: audio output");
  }

  process.exit(0);
}

run();
