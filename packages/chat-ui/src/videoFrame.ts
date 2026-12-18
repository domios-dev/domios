/** The frame a paused player is showing, as a PNG data URL the markup editor can draw on. */
export async function captureVideoFrame(video: HTMLVideoElement): Promise<string> {
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  try {
    const context = canvas.width && canvas.height ? canvas.getContext("2d") : null;
    if (!context) throw new Error("No frame to draw on yet");
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("The frame could not be read");
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error("The frame could not be read"));
      reader.readAsDataURL(blob);
    });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
