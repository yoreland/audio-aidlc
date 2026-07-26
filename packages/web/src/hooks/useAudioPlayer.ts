import { useRef, useCallback } from "react";

export function useAudioPlayer(sampleRate = 24000) {
  const contextRef = useRef<AudioContext | null>(null);
  const nextStartTimeRef = useRef(0);

  const getContext = useCallback(() => {
    if (!contextRef.current) {
      contextRef.current = new AudioContext({ sampleRate });
    }
    return contextRef.current;
  }, [sampleRate]);

  const playChunk = useCallback(
    (base64Pcm: string) => {
      const context = getContext();

      // Decode base64 to PCM bytes
      const binary = atob(base64Pcm);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }

      // Convert Int16 PCM to Float32
      const samples = bytes.length / 2;
      const audioBuffer = context.createBuffer(1, samples, sampleRate);
      const channelData = audioBuffer.getChannelData(0);
      const view = new DataView(bytes.buffer);

      for (let i = 0; i < samples; i++) {
        const int16 = view.getInt16(i * 2, true);
        channelData[i] = int16 / 32768;
      }

      // Schedule playback
      const source = context.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(context.destination);

      const currentTime = context.currentTime;
      const startTime = Math.max(currentTime, nextStartTimeRef.current);
      source.start(startTime);
      nextStartTimeRef.current = startTime + audioBuffer.duration;
    },
    [getContext, sampleRate]
  );

  const stop = useCallback(() => {
    if (contextRef.current) {
      contextRef.current.close();
      contextRef.current = null;
      nextStartTimeRef.current = 0;
    }
  }, []);

  const resume = useCallback(() => {
    const ctx = getContext();
    if (ctx.state === "suspended") {
      ctx.resume();
    }
  }, [getContext]);

  return { playChunk, stop, resume };
}
