import type { PanelCaptureSource, PanelCaptureOptions } from "./panel-host.ts";

type Processor = new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> };

/**
 * Screen capture for a sandboxed panel: the app asks the browser (the panel's opaque origin may
 * not), the panel only ever receives the frames.
 */
export async function captureDisplay(opts: PanelCaptureOptions): Promise<PanelCaptureSource> {
  const media = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: opts.fps, max: opts.fps }, width: { ideal: opts.width }, height: { ideal: opts.height } } as MediaTrackConstraints,
    audio: false,
  });
  const track = media.getVideoTracks()[0];
  const stop = () => media.getTracks().forEach((t) => t.stop());
  try { (track as MediaStreamTrack & { contentHint: string }).contentHint = "motion"; } catch { /* ignore */ }
  const frameRate = track.getSettings().frameRate ?? null;
  const Processor = (window as unknown as { MediaStreamTrackProcessor?: Processor }).MediaStreamTrackProcessor;
  if (Processor) return { frames: new Processor({ track }).readable, frameRate, stop };

  // without MediaStreamTrackProcessor: one frame per repaint of a video element, so at most this
  // computer's display refresh rate
  const video = document.createElement("video");
  video.srcObject = media;
  video.muted = true;
  try { await video.play(); } catch (e) { stop(); throw e; }
  let live = true;
  const frames = new ReadableStream<VideoFrame>({
    start(controller) {
      const next = () => {
        if (!live) return;
        controller.enqueue(new VideoFrame(video, { timestamp: Math.round(performance.now() * 1000) }));
        video.requestVideoFrameCallback(next);
      };
      video.requestVideoFrameCallback(next);
      track.addEventListener("ended", () => { try { controller.close(); } catch { /* cancelled */ } });
    },
    cancel() { live = false; video.pause(); },
  }, { highWaterMark: 1 });
  return { frames, frameRate, stop };
}
