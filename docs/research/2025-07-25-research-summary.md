# Audio AI-DLC Research Summary - July 25, 2025

## Project Concept

- **Audio AI-DLC**: An AI-driven development lifecycle tool where an AI voice agent acts as a meeting facilitator
- Similar to AWS's AI-DLC methodology ([Henry Schein One goes AI-native](https://aws.amazon.com/blogs/industries/henry-schein-one-goes-ai-native-with-ai-product-discovery-and-strategy/))
- Core idea: AI proposes, humans decide -- but driven by voice/audio instead of text
- MVP: AI facilitator + 2 human participants in a local audio meeting (like Zoom but AI-hosted)

## MVP Design Decisions

- No RTC needed for MVP: two humans use local audio input with separate "speak" buttons
- Push-to-Talk interface: two buttons on a local web page to distinguish speakers
- No ASR/TTS pipeline: use end-to-end Audio-to-Audio model (not ASR->LLM->TTS)
- Need simultaneous text output for a "big screen" display showing meeting progress
- Meeting state machine: `OPENING -> COLLECTING -> DISCUSSING -> SUMMARIZING -> CLOSED`

## Model Evaluation: End-to-End Audio-to-Audio

### Candidates Evaluated

1. **OpenAI Realtime API** (gpt-realtime-2.1 / gpt-realtime-2.1-mini)
2. **AWS Nova Sonic** (amazon.nova-sonic-v1:0)
3. **ByteDance (Doubao)** - insufficient public documentation

### OpenAI Realtime API

- Native speech-to-speech, end-to-end
- Supports dual output: audio + text transcript simultaneously (key for big screen display)
- Function calling support (for driving meeting state machine)
- Push-to-talk mode supported (disable VAD, manual control)
- Out-of-band responses (can generate structured text without interrupting conversation)
- WebRTC (browser) or WebSocket connection
- Pricing:
  - gpt-realtime-2.1-mini: $10/M input tokens (audio), $20/M output tokens (audio)
  - gpt-realtime-2.1: $32/M input tokens (audio), $64/M output tokens (audio)
- Authentication: Simple Bearer token API key
- **Tested**: API key validated, ephemeral key creation, WebSocket connection, session created
- **Blocker**: Account has $0 balance (needs $5 top-up to activate)

### AWS Nova Sonic

- Native speech-to-speech, bidirectional streaming
- Supports transcript output
- Tool use support
- Uses HTTP/2 event-stream protocol via `InvokeModelWithBidirectionalStream` API
- Model confirmed accessible: amazon.nova-sonic-v1:0 in us-east-1
- **Tested with Bedrock API Key**: Text models work (Nova Lite returned "Hi.")
- **Blocker**: `invoke-with-bidirectional-stream` operation does NOT support API Key (Bearer Token) auth -- requires IAM credentials (SigV4)
- **IAM Role configured** in Kiro Web Agent Config (`arn:aws:iam::077090643075:role/kiro`) but credentials not injected in current sandbox session -- needs new session

### GPT Live vs Realtime API

- "GPT Live" (ChatGPT Advanced Voice Mode) is the consumer product -- cannot be used for development
- Realtime API is the developer interface to the same underlying model
- Same architecture and capabilities, but API gives full control (custom prompts, function calling, VAD control, transcript output)

## Architecture (MVP)

```
+--------------------------------------------------+
|  Local Web UI                                    |
|                                                  |
|  [Mic Person A - Push to Talk]  [Mic Person B]  |
|                                                  |
|  Speaker: AI Facilitator voice playback          |
|                                                  |
|  +--------------------------------------+        |
|  |  Big Screen: Meeting Progress        |        |
|  |  (real-time, driven by transcript+FC)|        |
|  +--------------------------------------+        |
+-------------------------+------------------------+
                          | WebRTC / WebSocket
+--------------------------v-----------------------+
|  OpenAI Realtime API (gpt-realtime-2.1-mini)     |
|  OR AWS Nova Sonic                               |
|                                                  |
|  - End-to-end voice conversation                 |
|  - Real-time transcript -> big screen            |
|  - Function Calling -> update meeting state      |
|  - Push-to-Talk mode                             |
+--------------------------------------------------+
```

## Tech Stack (Planned)

- Frontend: React + Web Audio API (recording)
- Backend: Node.js (TypeScript)
- Model: OpenAI Realtime API (primary) or AWS Nova Sonic (alternative)
- Code style: ESLint + Prettier

## Next Steps

1. Resolve auth: either top-up OpenAI $5 or verify AWS IAM Role in new Kiro session
2. Run end-to-end audio test with chosen model
3. Scaffold project structure
4. Implement MVP: push-to-talk + AI facilitator + meeting state machine + big screen display

## Key Links

- [AWS AI-DLC blog](https://aws.amazon.com/blogs/industries/henry-schein-one-goes-ai-native-with-ai-product-discovery-and-strategy/)
- [OpenAI Realtime API docs](https://platform.openai.com/docs/guides/realtime)
- [OpenAI Realtime WebRTC](https://platform.openai.com/docs/guides/realtime-webrtc)
- [AWS Nova Sonic samples](https://github.com/aws-samples/amazon-nova-samples/tree/main/speech-to-speech)
- [OpenAI pricing](https://platform.openai.com/docs/pricing)
