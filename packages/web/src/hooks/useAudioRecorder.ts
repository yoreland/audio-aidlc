import { useState, useCallback, useRef } from "react";

export interface UseAudioRecorderOptions {
  onAudioChunk: (base64Chunk: string) => void;
  sampleRate?: number;
}

/**
 * Encode a PCM ArrayBuffer to a base64 string.
 */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const uint8Array = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < uint8Array.length; i++) {
    binary += String.fromCharCode(uint8Array[i]);
  }
  return btoa(binary);
}

export function useAudioRecorder({ onAudioChunk, sampleRate = 16000 }: UseAudioRecorderOptions) {
  const [isRecording, setIsRecording] = useState(false);
  const contextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  // Fallback refs for ScriptProcessorNode (browsers without AudioWorklet support)
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);

  const startRecording = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          sampleRate,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });

      const context = new AudioContext({ sampleRate });
      const source = context.createMediaStreamSource(stream);

      // Try AudioWorklet first, fall back to ScriptProcessorNode
      if (context.audioWorklet) {
        try {
          await context.audioWorklet.addModule("/pcm-processor.js");
          const workletNode = new AudioWorkletNode(context, "pcm-processor");

          workletNode.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
            const base64 = arrayBufferToBase64(event.data);
            onAudioChunk(base64);
          };

          source.connect(workletNode);
          workletNode.connect(context.destination);

          workletNodeRef.current = workletNode;
          sourceRef.current = source;
          contextRef.current = context;
          streamRef.current = stream;
          setIsRecording(true);
          return;
        } catch {
          // AudioWorklet not available, fall back to ScriptProcessorNode
        }
      }

      // Fallback: ScriptProcessorNode (deprecated but widely supported)
      const processor = context.createScriptProcessor(4096, 1, 1);

      processor.onaudioprocess = (event) => {
        const inputData = event.inputBuffer.getChannelData(0);
        const pcmBuffer = new ArrayBuffer(inputData.length * 2);
        const pcmView = new DataView(pcmBuffer);
        for (let i = 0; i < inputData.length; i++) {
          const sample = Math.max(-1, Math.min(1, inputData[i]));
          pcmView.setInt16(i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
        }
        const base64 = arrayBufferToBase64(pcmBuffer);
        onAudioChunk(base64);
      };

      source.connect(processor);
      processor.connect(context.destination);

      processorRef.current = processor;
      sourceRef.current = source;
      contextRef.current = context;
      streamRef.current = stream;
      setIsRecording(true);
    } catch (err) {
      console.error("Failed to start recording:", err);
    }
  }, [onAudioChunk, sampleRate]);

  const stopRecording = useCallback(() => {
    if (workletNodeRef.current) {
      workletNodeRef.current.disconnect();
      workletNodeRef.current = null;
    }
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (sourceRef.current) {
      sourceRef.current.disconnect();
      sourceRef.current = null;
    }
    if (contextRef.current) {
      contextRef.current.close();
      contextRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    setIsRecording(false);
  }, []);

  return { isRecording, startRecording, stopRecording };
}
