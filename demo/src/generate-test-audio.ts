/**
 * Generate test audio files using AWS Polly.
 * Produces PCM 16-bit, 16kHz, mono .raw files suitable for Nova Sonic input.
 */

import { execSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const audioDir = path.resolve(__dirname, "../audio");

// Ensure audio directory exists
if (!existsSync(audioDir)) {
  mkdirSync(audioDir, { recursive: true });
}

interface TestPhrase {
  filename: string;
  text: string;
}

const testPhrases: TestPhrase[] = [
  {
    filename: "meeting-start.raw",
    text: "Hello, let us start the meeting. I would like to discuss the project timeline and deliverables for next quarter.",
  },
  {
    filename: "auth-discussion.raw",
    text: "I think we should focus on the authentication module first, then move to the API integration.",
  },
  {
    filename: "simple-greeting.raw",
    text: "Hello, how are you today? Can you tell me about the weather?",
  },
];

console.log("Generating test audio files using AWS Polly...\n");
console.log(`Output directory: ${audioDir}\n`);

for (const phrase of testPhrases) {
  const outputPath = path.join(audioDir, phrase.filename);
  console.log(`Generating: ${phrase.filename}`);
  console.log(`  Text: "${phrase.text}"`);

  try {
    execSync(
      `aws polly synthesize-speech ` +
        `--output-format pcm ` +
        `--sample-rate 16000 ` +
        `--voice-id Matthew ` +
        `--region us-east-1 ` +
        `--text "${phrase.text}" ` +
        `"${outputPath}"`,
      { stdio: "pipe" }
    );

    console.log(`  Done: ${outputPath}\n`);
  } catch (err) {
    console.error(`  ERROR generating ${phrase.filename}:`, err);
    process.exit(1);
  }
}

console.log("All test audio files generated successfully!");
console.log(`Files available in: ${audioDir}`);
