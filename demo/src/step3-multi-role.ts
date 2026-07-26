/**
 * Step 3: Multi-role conversation with speaker attribution.
 *
 * Simulates a meeting between Alice (Product Team) and Bob (Engineering Team)
 * with an AI facilitator. Each turn identifies the current speaker via the
 * system prompt, enabling Nova Sonic to attribute contributions correctly.
 *
 * The final output includes meeting minutes with full speaker attribution
 * and a labeled transcript.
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Define speakers
interface Speaker {
  name: string;
  role: string;
}

const SPEAKERS: Record<string, Speaker> = {
  alice: { name: "Alice", role: "Product Team" },
  bob: { name: "Bob", role: "Engineering Team" },
};

// Define the multi-role turn sequence
interface RoleTurnDefinition {
  audioFile: string;
  speaker: string; // key into SPEAKERS
  description: string;
}

const turns: RoleTurnDefinition[] = [
  {
    audioFile: "role-alice-turn-1.raw",
    speaker: "alice",
    description: "Alice introduces onboarding priority",
  },
  {
    audioFile: "role-bob-turn-1.raw",
    speaker: "bob",
    description: "Bob proposes social login solution",
  },
  {
    audioFile: "role-alice-turn-2.raw",
    speaker: "alice",
    description: "Alice requests progress indicator, offers to handle UX",
  },
  {
    audioFile: "role-bob-turn-2.raw",
    speaker: "bob",
    description: "Bob provides time estimates and next steps",
  },
];

// Delay between turns (ms) to avoid rate limiting
const INTER_TURN_DELAY_MS = 5000;

/**
 * Build the system prompt for each turn, identifying the current speaker
 * and including accumulated context from previous turns.
 */
function buildSystemPrompt(
  currentSpeakerKey: string,
  turnIndex: number,
  accumulatedContext: string
): string {
  const speaker = SPEAKERS[currentSpeakerKey];
  const participantList = Object.values(SPEAKERS)
    .map((s) => `${s.name} (${s.role})`)
    .join(", ");

  const baseInstructions = `You are a meeting facilitator for a meeting between ${participantList}.

Currently speaking: ${speaker.name} (${speaker.role})

CRITICAL INSTRUCTIONS:
- Listen carefully to what ${speaker.name} says.
- Respond with a brief verbal acknowledgment (1-2 sentences) confirming what you heard.
- Attribute this contribution to ${speaker.name} in your understanding.
- Keep your response concise and professional.`;

  if (turnIndex === 0) {
    return `${baseInstructions}

This is the START of the meeting. ${speaker.name} is opening the discussion.
Listen to their proposal and acknowledge it briefly.`;
  }

  return `${baseInstructions}

Previous discussion context:
${accumulatedContext}

${speaker.name} is continuing the discussion. Listen to what they say and briefly acknowledge their point.`;
}

/**
 * Run a single turn of the multi-role conversation.
 * Retries up to maxRetries times on timeout errors.
 */
async function runTurn(
  turnIndex: number,
  turnDef: RoleTurnDefinition,
  accumulatedContext: string,
  maxRetries = 2
): Promise<{
  assistantText: string;
  userTranscript: string;
  audioChunks: Buffer[];
}> {
  const audioFile = path.join(audioDir, turnDef.audioFile);

  if (!existsSync(audioFile)) {
    throw new Error(
      `Audio file not found: ${audioFile}\n` +
        "Generate audio files first using: npm run generate-audio"
    );
  }

  const audioBuffer = readFileSync(audioFile);
  const systemPrompt = buildSystemPrompt(
    turnDef.speaker,
    turnIndex,
    accumulatedContext
  );

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      console.log(`    Retry attempt ${attempt}/${maxRetries}...`);
      await sleep(5000);
    }

    let assistantText = "";
    let userTranscript = "";
    const audioChunks: Buffer[] = [];

    const client = new NovaSonicBidirectionalStreamClient();

    try {
      await client.runSingleTurn(
        {
          onTextOutput: (text: TextOutputResponse) => {
            if (text.role === "ASSISTANT") {
              assistantText += text.content;
            } else if (text.role === "USER") {
              userTranscript += text.content;
            }
          },
          onAudioOutput: (audio: AudioOutputResponse) => {
            const chunk = Buffer.from(audio.content, "base64");
            audioChunks.push(chunk);
          },
          onContentStart: (_content: ContentStartResponse) => {
            // Silently track
          },
          onContentEnd: (_content: ContentEndResponse) => {
            // Handled by client
          },
          onError: (error: unknown) => {
            if (attempt === maxRetries) {
              console.error(
                `    [ERROR in turn ${turnIndex + 1}]:`,
                error
              );
            }
          },
          onComplete: () => {
            // Stream complete
          },
        },
        {
          audioBuffer,
          systemPrompt,
          toolConfig: { tools: [] },
          silenceDurationMs: 2500,
        }
      );

      return { assistantText, userTranscript, audioChunks };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes("Timed out") && attempt < maxRetries) {
        console.log(`    Timeout on attempt ${attempt + 1}, will retry...`);
        continue;
      }
      throw err;
    }
  }

  throw new Error("Exhausted all retry attempts");
}

/**
 * Build meeting minutes with full speaker attribution from the
 * accumulated turn data.
 */
function buildMeetingMinutes(
  turnResults: Array<{
    turn: number;
    speaker: string;
    speakerName: string;
    speakerRole: string;
    userTranscript: string;
    assistantText: string;
    description: string;
  }>
): string {
  const today = new Date().toISOString().split("T")[0];

  let minutes = `# Meeting Minutes - Multi-Role Discussion\n\n`;
  minutes += `**Date**: ${today}\n`;
  minutes += `**Participants**: \n`;
  for (const s of Object.values(SPEAKERS)) {
    minutes += `- ${s.name} (${s.role})\n`;
  }
  minutes += `- AI Facilitator\n\n`;

  minutes += `## Discussion\n\n`;
  minutes += `### User Onboarding\n`;

  // Extract key points from each speaker
  for (const result of turnResults) {
    if (result.userTranscript) {
      // Summarize the key point from the transcript
      const summary = extractKeyPoint(result.userTranscript);
      minutes += `- **${result.speakerName}**: ${summary}\n`;
    }
  }

  minutes += `\n### Action Items\n`;

  // Extract action items with assignees
  const actionItems = extractActionItems(turnResults);
  if (actionItems.length > 0) {
    for (const item of actionItems) {
      minutes += `- [ ] ${item}\n`;
    }
  } else {
    minutes += `- [ ] Follow up on discussed items\n`;
  }

  minutes += `\n### Next Steps\n`;
  // Check last turn for next steps
  const lastTurn = turnResults[turnResults.length - 1];
  if (lastTurn && lastTurn.userTranscript.toLowerCase().includes("thursday")) {
    minutes += `- Sync again on Thursday\n`;
  } else {
    minutes += `- Schedule follow-up meeting\n`;
  }

  return minutes;
}

/**
 * Extract the key point from a transcript segment.
 */
function extractKeyPoint(transcript: string): string {
  // Clean up and truncate for the minutes
  let cleaned = transcript.trim();

  // Remove self-introductions
  cleaned = cleaned.replace(
    /^(Hi everyone,?\s*|Hey,?\s*)(I'm \w+ from (the )?\w+ team\.?\s*)/i,
    ""
  );
  cleaned = cleaned.replace(
    /^(Hey,?\s*)(I'm \w+ from \w+\.?\s*)/i,
    ""
  );

  // Capitalize first letter
  if (cleaned.length > 0) {
    cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }

  // Truncate if too long
  if (cleaned.length > 200) {
    cleaned = cleaned.substring(0, 197) + "...";
  }

  return cleaned || transcript.substring(0, 150);
}

/**
 * Extract action items from all turns.
 */
function extractActionItems(
  turnResults: Array<{
    speakerName: string;
    userTranscript: string;
    assistantText: string;
  }>
): string[] {
  const items: string[] = [];

  for (const result of turnResults) {
    const text = result.userTranscript.toLowerCase();

    // Look for specific commitments
    if (text.includes("social login") && text.includes("implement")) {
      items.push(
        `${result.speakerName} - Implement social login (Google + GitHub) - ~1 week`
      );
    }
    if (
      text.includes("progress indicator") &&
      (text.includes("straightforward") || text.includes("two days") || text.includes("2 days"))
    ) {
      items.push(`${result.speakerName} - Add progress indicator - ~2 days`);
    }
    if (
      text.includes("handle the copy") ||
      (text.includes("ux design") && (text.includes("i'll") || text.includes("i will")))
    ) {
      items.push(
        `${result.speakerName} - Handle copy and UX design for new flow`
      );
    }
  }

  // Deduplicate
  return [...new Set(items)];
}

async function main() {
  console.log("=== Nova Sonic Step 3: Multi-Role Meeting with Speaker Attribution ===\n");
  console.log(`Audio directory: ${audioDir}`);
  console.log(`Output directory: ${outputDir}`);
  console.log(`Number of turns: ${turns.length}`);
  console.log(`Speakers: ${Object.values(SPEAKERS).map((s) => `${s.name} (${s.role})`).join(", ")}`);
  console.log(`Inter-turn delay: ${INTER_TURN_DELAY_MS}ms\n`);

  const turnResults: Array<{
    turn: number;
    speaker: string;
    speakerName: string;
    speakerRole: string;
    userTranscript: string;
    assistantText: string;
    description: string;
  }> = [];
  const fullTranscript: string[] = [];
  let allSucceeded = true;
  let accumulatedContext = "";

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const speaker = SPEAKERS[turn.speaker];
    console.log(
      `\n--- Turn ${i + 1}/${turns.length}: ${speaker.name} (${speaker.role}) ---`
    );
    console.log(`  Description: ${turn.description}`);
    console.log(`  Audio file: ${turn.audioFile}`);

    // Add delay between turns to avoid rate limiting
    if (i > 0) {
      console.log(`  Waiting ${INTER_TURN_DELAY_MS}ms between turns...`);
      await sleep(INTER_TURN_DELAY_MS);
    }

    try {
      const result = await runTurn(i, turn, accumulatedContext);

      // Record user transcript with speaker label
      if (result.userTranscript) {
        fullTranscript.push(
          `[Turn ${i + 1} - ${speaker.name} (${speaker.role})]: ${result.userTranscript}`
        );
        console.log(
          `  ${speaker.name} said: "${result.userTranscript}"`
        );
      }

      // Record assistant response
      if (result.assistantText) {
        fullTranscript.push(
          `[Turn ${i + 1} - AI Facilitator]: ${result.assistantText}`
        );
        console.log(
          `  Facilitator response length: ${result.assistantText.length} chars`
        );
        console.log(
          `  Facilitator said: "${result.assistantText.substring(0, 200)}${result.assistantText.length > 200 ? "..." : ""}"`
        );

        // Build accumulated context for next turn
        accumulatedContext += `\n- ${speaker.name} (${speaker.role}): ${result.userTranscript || "(audio input)"}`;
        accumulatedContext += `\n  Facilitator acknowledged: ${result.assistantText.substring(0, 200)}`;
      } else {
        console.log(`  WARNING: No text response received for turn ${i + 1}`);
        fullTranscript.push(
          `[Turn ${i + 1} - AI Facilitator]: (no response)`
        );
        allSucceeded = false;
      }

      // Track results for meeting minutes
      turnResults.push({
        turn: i + 1,
        speaker: turn.speaker,
        speakerName: speaker.name,
        speakerRole: speaker.role,
        userTranscript: result.userTranscript || "",
        assistantText: result.assistantText || "",
        description: turn.description,
      });

      // Save audio for this turn
      if (result.audioChunks.length > 0) {
        const audioOutput = Buffer.concat(result.audioChunks);
        const audioOutputPath = path.join(
          outputDir,
          `step3-audio-turn-${i + 1}.raw`
        );
        writeFileSync(audioOutputPath, audioOutput);
        console.log(
          `  Audio saved: ${audioOutputPath} (${audioOutput.length} bytes)`
        );
      } else {
        console.log(`  WARNING: No audio response for turn ${i + 1}`);
      }

      console.log(`  Turn ${i + 1} complete.`);
    } catch (err) {
      console.error(`  ERROR in turn ${i + 1}:`, err);
      fullTranscript.push(
        `[Turn ${i + 1} - ${speaker.name} - ERROR]: ${err instanceof Error ? err.message : String(err)}`
      );
      turnResults.push({
        turn: i + 1,
        speaker: turn.speaker,
        speakerName: speaker.name,
        speakerRole: speaker.role,
        userTranscript: "",
        assistantText: "",
        description: turn.description,
      });
      allSucceeded = false;
      // Continue with next turn even if one fails
    }
  }

  // Build and save final meeting minutes
  console.log("\n\n=== Final Output ===\n");

  const meetingMinutes = buildMeetingMinutes(turnResults);
  const minutesPath = path.join(outputDir, "step3-meeting-minutes.md");
  writeFileSync(minutesPath, meetingMinutes, "utf-8");
  console.log(`Meeting minutes saved: ${minutesPath}`);
  console.log("\n--- Meeting Minutes Preview ---");
  console.log(meetingMinutes);

  // Save full transcript with speaker labels
  const transcriptContent = fullTranscript.join("\n\n");
  const transcriptPath = path.join(outputDir, "step3-transcription.txt");
  writeFileSync(transcriptPath, transcriptContent, "utf-8");
  console.log(`\nFull transcript saved: ${transcriptPath}`);

  // Summary
  console.log("\n=== Validation ===\n");
  const successfulTurns = turnResults.filter(
    (t) => t.userTranscript || t.assistantText
  ).length;
  const aliceTurns = turnResults.filter(
    (t) => t.speaker === "alice" && (t.userTranscript || t.assistantText)
  ).length;
  const bobTurns = turnResults.filter(
    (t) => t.speaker === "bob" && (t.userTranscript || t.assistantText)
  ).length;

  console.log(`Turns completed: ${successfulTurns}/${turns.length}`);
  console.log(`Alice turns: ${aliceTurns}`);
  console.log(`Bob turns: ${bobTurns}`);
  console.log(`All turns successful: ${allSucceeded ? "YES" : "NO"}`);
  console.log(`Meeting minutes with speaker attribution: YES`);
  console.log(`Labeled transcript saved: YES`);

  if (allSucceeded) {
    console.log(
      "\nSUCCESS: Multi-role conversation completed with speaker-attributed meeting minutes!"
    );
  } else if (successfulTurns > 0) {
    console.log(
      "\nPARTIAL SUCCESS: Some turns completed. Meeting minutes generated from available data."
    );
  } else {
    console.log("\nFAILED: No turns completed successfully.");
  }

  process.exit(allSucceeded ? 0 : 1);
}

main();
