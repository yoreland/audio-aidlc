/**
 * AudioWorklet processor for PCM audio capture.
 * Converts Float32 audio samples to Int16 PCM and posts to the main thread.
 */
class PcmProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      const channelData = input[0];
      // Convert Float32 to Int16 PCM
      const pcmBuffer = new ArrayBuffer(channelData.length * 2);
      const pcmView = new DataView(pcmBuffer);
      for (let i = 0; i < channelData.length; i++) {
        const sample = Math.max(-1, Math.min(1, channelData[i]));
        pcmView.setInt16(i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      }
      this.port.postMessage(pcmBuffer, [pcmBuffer]);
    }
    return true;
  }
}

registerProcessor("pcm-processor", PcmProcessor);
