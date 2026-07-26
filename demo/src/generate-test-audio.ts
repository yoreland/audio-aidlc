/**
 * Generate test audio files using AWS Polly.
 * Produces PCM 16-bit, 16kHz, mono .raw files suitable for Nova Sonic input.
 */

import { execFileSync } from "node:child_process";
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

interface VoicedTestPhrase extends TestPhrase {
  voiceId: string;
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
  // Multi-turn meeting conversation (Step 2)
  {
    filename: "turn-1-agenda.raw",
    text: "Good morning everyone. Today we need to discuss three things: the API redesign, the testing strategy, and the release schedule for version 2.0.",
  },
  {
    filename: "turn-2-api.raw",
    text: "For the API redesign, I propose we switch to a REST-first approach with GraphQL as an optional layer. This would simplify our client SDKs.",
  },
  {
    filename: "turn-3-testing.raw",
    text: "Regarding testing, we should implement integration tests using containers. Bob will own the test infrastructure and Alice will write the acceptance criteria.",
  },
  {
    filename: "turn-4-schedule.raw",
    text: "Let's target the end of Q3 for the beta release. We'll need two weeks for the API migration and one week for testing. Any concerns?",
  },
];

// Multi-role conversation (Step 3) - uses different voices
const multiRolePhrases: VoicedTestPhrase[] = [
  {
    filename: "role-alice-turn-1.raw",
    voiceId: "Joanna",
    text: "Hi everyone, I'm Alice from the product team. I think we should prioritize the user onboarding flow for the next sprint. The current signup process has a 40 percent drop-off rate.",
  },
  {
    filename: "role-bob-turn-1.raw",
    voiceId: "Matthew",
    text: "Hey, I'm Bob from engineering. I agree the onboarding needs work. From a technical perspective, I can implement social login with Google and GitHub. That should reduce friction significantly.",
  },
  {
    filename: "role-alice-turn-2.raw",
    voiceId: "Joanna",
    text: "That sounds great Bob. Can you also look into adding a progress indicator? Users don't know how many steps are left. I'll handle the copy and UX design for the new flow.",
  },
  {
    filename: "role-bob-turn-2.raw",
    voiceId: "Matthew",
    text: "Sure thing. I'll estimate the social login integration at about one week. The progress indicator should be straightforward, maybe two days. Let's sync again on Thursday.",
  },
];

console.log("Generating test audio files using AWS Polly...\n");
console.log(`Output directory: ${audioDir}\n`);

for (const phrase of testPhrases) {
  const outputPath = path.join(audioDir, phrase.filename);
  console.log(`Generating: ${phrase.filename}`);
  console.log(`  Text: "${phrase.text}"`);

  try {
    execFileSync(
      "aws",
      [
        "polly",
        "synthesize-speech",
        "--output-format", "pcm",
        "--sample-rate", "16000",
        "--voice-id", "Matthew",
        "--region", "us-east-1",
        "--text", phrase.text,
        outputPath,
      ],
      { stdio: "pipe" }
    );

    console.log(`  Done: ${outputPath}\n`);
  } catch (err) {
    console.error(`  ERROR generating ${phrase.filename}:`, err);
    process.exit(1);
  }
}

// Generate multi-role phrases with different voices
console.log("\nGenerating multi-role audio files...\n");

for (const phrase of multiRolePhrases) {
  const outputPath = path.join(audioDir, phrase.filename);
  console.log(`Generating: ${phrase.filename} (voice: ${phrase.voiceId})`);
  console.log(`  Text: "${phrase.text}"`);

  try {
    execFileSync(
      "aws",
      [
        "polly",
        "synthesize-speech",
        "--output-format", "pcm",
        "--sample-rate", "16000",
        "--voice-id", phrase.voiceId,
        "--region", "us-east-1",
        "--text", phrase.text,
        outputPath,
      ],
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
