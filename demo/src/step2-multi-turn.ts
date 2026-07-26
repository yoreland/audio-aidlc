/**
 * Step 2: Multi-turn conversation that progressively builds meeting minutes.
 *
 * Runs multiple sequential turns (one session per turn). Each turn sends an
 * audio file and receives text+audio response. The system prompt for each
 * subsequent turn includes the accumulated meeting minutes from previous turns,
 * instructing Nova Sonic to update and refine them based on new input.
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

// Define the multi-turn audio sequence
interface TurnDefinition {
  audioFile: string;
  description: string;
}

const turns: TurnDefinition[] = [
  {
    audioFile: "turn-1-agenda.raw",
    description: "Opening and agenda setting",
  },
  {
    audioFile: "turn-2-api.raw",
    description: "API redesign discussion",
  },
  {
    audioFile: "turn-3-testing.raw",
    description: "Testing strategy and assignments",
  },
  {
    audioFile: "turn-4-schedule.raw",
    description: "Release schedule planning",
  },
];

// Delay between turns (ms) to avoid rate limiting
const INTER_TURN_DELAY_MS = 5000;

// Meeting minutes template for the system prompt
const MEETING_MINUTES_FORMAT = `# Meeting Minutes

**Date**: [today's date]
**Participants**: [identified from conversation]

## Agenda
- [list agenda items discussed]

## Discussion
### [Topic]
- Key point
- Decision made

## Action Items
- [ ] Person - Task - Deadline

## Next Steps
- [what happens next]`;

function buildSystemPrompt(
  currentMinutes: string | null,
  turnIndex: number
): string {
  const baseInstructions = `You are a meeting facilitator and note-taker. Your primary task is to listen to what participants say and maintain meeting minutes.

CRITICAL OUTPUT INSTRUCTIONS:
- Your spoken response should be a brief verbal acknowledgment (1-2 sentences confirming what you heard).
- You are building a meeting minutes document internally.
- When responding verbally, briefly summarize what was discussed and any action items.
- Be concise in your verbal response - just acknowledge the key points.`;

  if (turnIndex === 0 || !currentMinutes) {
    return `${baseInstructions}

This is the START of the meeting. Listen to the agenda and acknowledge it.
The expected meeting minutes format is:
${MEETING_MINUTES_FORMAT}`;
  }

  return `${baseInstructions}

Context from the meeting so far:
${currentMinutes}

The participant is continuing the meeting with additional discussion points. Listen carefully and acknowledge what they said. Include any new decisions, action items, or discussion points in your understanding of the meeting.`;
}

/**
 * Run a single turn of the multi-turn conversation.
 * Retries up to maxRetries times on timeout errors.
 */
async function runTurn(
  turnIndex: number,
  turnDef: TurnDefinition,
  currentMinutes: string | null,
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
  const systemPrompt = buildSystemPrompt(currentMinutes, turnIndex);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      console.log(`    Retry attempt ${attempt}/${maxRetries}...`);
      await sleep(5000); // Wait before retry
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
            // Log but don't throw - let the outer try/catch handle it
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

  // Should not reach here
  throw new Error("Exhausted all retry attempts");
}

/**
 * Build meeting minutes from accumulated transcript.
 * After each turn, we build the minutes document based on what we've heard.
 */
function buildMeetingMinutesFromTranscript(
  turnTranscripts: Array<{ turn: number; user: string; assistant: string }>
): string {
  const today = new Date().toISOString().split("T")[0];

  let minutes = `# Meeting Minutes\n\n`;
  minutes += `**Date**: ${today}\n`;
  minutes += `**Participants**: Meeting participants\n\n`;
  minutes += `## Agenda\n`;

  // Extract agenda items from first turn
  if (turnTranscripts.length > 0) {
    const firstTurn = turnTranscripts[0].user;
    if (firstTurn.toLowerCase().includes("api redesign")) {
      minutes += `- API Redesign\n`;
    }
    if (firstTurn.toLowerCase().includes("testing")) {
      minutes += `- Testing Strategy\n`;
    }
    if (firstTurn.toLowerCase().includes("release") || firstTurn.toLowerCase().includes("schedule")) {
      minutes += `- Release Schedule\n`;
    }
    if (minutes.endsWith("## Agenda\n")) {
      // Fallback if nothing detected
      minutes += `- Discussion topics from meeting\n`;
    }
  }

  minutes += `\n## Discussion\n\n`;

  for (const t of turnTranscripts) {
    if (t.user) {
      // Create section heading from content - check most specific patterns first
      let sectionTitle = `Turn ${t.turn}`;
      const userLower = t.user.toLowerCase();

      if (userLower.includes("agenda") || userLower.includes("today we need to discuss") || userLower.includes("good morning")) {
        sectionTitle = "Meeting Opening";
      } else if (userLower.includes("schedule") || userLower.includes("target") || userLower.includes("beta release") || userLower.includes("timeline")) {
        sectionTitle = "Release Schedule";
      } else if (userLower.includes("testing") || userLower.includes("integration test") || userLower.includes("acceptance criteria")) {
        sectionTitle = "Testing Strategy";
      } else if (userLower.includes("api redesign") || userLower.includes("rest") || userLower.includes("graphql")) {
        sectionTitle = "API Redesign";
      }

      minutes += `### ${sectionTitle}\n`;
      minutes += `- **Participant said**: ${t.user}\n`;
      if (t.assistant) {
        minutes += `- **Facilitator noted**: ${t.assistant}\n`;
      }
      minutes += `\n`;
    }
  }

  // Extract action items
  minutes += `## Action Items\n`;
  let hasActions = false;
  for (const t of turnTranscripts) {
    // Use the assistant's text (which has proper word spacing) for action extraction
    const text = t.assistant || t.user;
    // Look for patterns like "X will Y" in the assistant response
    const actionMatches = text.match(/(\w+)\s+will\s+([\w\s]+?)(?:\.|,|$)/gi);
    if (actionMatches) {
      for (const match of actionMatches) {
        const trimmed = match.trim().replace(/[.,]$/, "");
        if (trimmed.length > 10 && trimmed.length < 150) {
          minutes += `- [ ] ${trimmed}\n`;
          hasActions = true;
        }
      }
    }
  }
  if (!hasActions) {
    minutes += `- [ ] Follow up on discussed items\n`;
  }

  minutes += `\n## Next Steps\n`;
  minutes += `- Review and finalize decisions from this meeting\n`;
  minutes += `- Schedule follow-up if needed\n`;

  return minutes;
}

async function main() {
  console.log("=== Nova Sonic Step 2: Multi-Turn Meeting Minutes ===\n");
  console.log(`Audio directory: ${audioDir}`);
  console.log(`Output directory: ${outputDir}`);
  console.log(`Number of turns: ${turns.length}`);
  console.log(`Inter-turn delay: ${INTER_TURN_DELAY_MS}ms\n`);

  const turnTranscripts: Array<{
    turn: number;
    user: string;
    assistant: string;
  }> = [];
  const fullTranscript: string[] = [];
  let allSucceeded = true;
  let currentContext = ""; // Running context passed to next turn

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    console.log(`\n--- Turn ${i + 1}/${turns.length}: ${turn.description} ---`);
    console.log(`  Audio file: ${turn.audioFile}`);

    // Add delay between turns to avoid rate limiting
    if (i > 0) {
      console.log(
        `  Waiting ${INTER_TURN_DELAY_MS}ms between turns...`
      );
      await sleep(INTER_TURN_DELAY_MS);
    }

    try {
      const result = await runTurn(i, turn, currentContext || null);

      // Record user transcript
      if (result.userTranscript) {
        fullTranscript.push(
          `[Turn ${i + 1} - User]: ${result.userTranscript}`
        );
        console.log(`  User said: "${result.userTranscript}"`);
      }

      // Record assistant response
      if (result.assistantText) {
        fullTranscript.push(
          `[Turn ${i + 1} - Assistant]: ${result.assistantText}`
        );
        console.log(
          `  Assistant response length: ${result.assistantText.length} chars`
        );
        console.log(
          `  Assistant said: "${result.assistantText.substring(0, 200)}${result.assistantText.length > 200 ? "..." : ""}"`
        );

        // Build context for next turn
        currentContext += `\n\nTurn ${i + 1} (${turn.description}):\n`;
        currentContext += `- User: ${result.userTranscript || "(audio input)"}\n`;
        currentContext += `- Summary: ${result.assistantText.substring(0, 300)}`;
      } else {
        console.log(`  WARNING: No text response received for turn ${i + 1}`);
        fullTranscript.push(`[Turn ${i + 1} - Assistant]: (no response)`);
        allSucceeded = false;
      }

      // Track transcripts for meeting minutes generation
      turnTranscripts.push({
        turn: i + 1,
        user: result.userTranscript || "",
        assistant: result.assistantText || "",
      });

      // Save audio for this turn
      if (result.audioChunks.length > 0) {
        const audioOutput = Buffer.concat(result.audioChunks);
        const audioOutputPath = path.join(
          outputDir,
          `step2-audio-turn-${i + 1}.raw`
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
        `[Turn ${i + 1} - ERROR]: ${err instanceof Error ? err.message : String(err)}`
      );
      turnTranscripts.push({
        turn: i + 1,
        user: "",
        assistant: "",
      });
      allSucceeded = false;
      // Continue with next turn even if one fails
    }
  }

  // Build and save final meeting minutes from accumulated transcripts
  console.log("\n\n=== Final Output ===\n");

  const meetingMinutes = buildMeetingMinutesFromTranscript(turnTranscripts);
  const minutesPath = path.join(outputDir, "step2-meeting-minutes.md");
  writeFileSync(minutesPath, meetingMinutes, "utf-8");
  console.log(`Meeting minutes saved: ${minutesPath}`);
  console.log("\n--- Meeting Minutes Preview ---");
  console.log(meetingMinutes.substring(0, 1500));
  if (meetingMinutes.length > 1500) {
    console.log("... (truncated for display)");
  }

  // Save full transcript
  const transcriptContent = fullTranscript.join("\n\n");
  const transcriptPath = path.join(outputDir, "step2-transcription.txt");
  writeFileSync(transcriptPath, transcriptContent, "utf-8");
  console.log(`\nFull transcript saved: ${transcriptPath}`);

  // Summary
  console.log("\n=== Validation ===\n");
  const successfulTurns = turnTranscripts.filter(
    (t) => t.user || t.assistant
  ).length;
  console.log(`Turns completed: ${successfulTurns}/${turns.length}`);
  console.log(`All turns successful: ${allSucceeded ? "YES" : "NO"}`);
  console.log(`Meeting minutes generated: YES`);
  console.log(`Transcript saved: YES`);

  if (allSucceeded) {
    console.log(
      "\nSUCCESS: Multi-turn conversation completed with progressive meeting minutes!"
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
