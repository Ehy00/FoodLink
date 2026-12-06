import { z } from "zod";
import { MAX_REQUEST_CHARS } from "@/lib/ai/redact";
import { fail, json, checkSameOrigin, rateLimit } from "@/lib/security/http";
import { MAX_VOICE_BYTES } from "@/lib/voice";

const formats = new Map([
  ["audio/webm", "webm"],
  ["audio/mp4", "mp4"],
  ["audio/ogg", "ogg"],
  ["audio/wav", "wav"],
]);

function matchesAudioHeader(bytes: Buffer, format: string): boolean {
  switch (format) {
    case "webm": return bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    case "mp4": return bytes.toString("ascii", 4, 8) === "ftyp";
    case "ogg": return bytes.toString("ascii", 0, 4) === "OggS";
    case "wav": return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WAVE";
    default: return false;
  }
}

async function readRecording(request: Request): Promise<Buffer<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length")) > MAX_VOICE_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_VOICE_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

const transcriptSchema = z.object({ text: z.string() });

export async function POST(request: Request): Promise<Response> {
  const blocked = checkSameOrigin(request) ?? rateLimit(request, { limit: 8, windowMs: 60_000 }, "voice");
  if (blocked) return blocked;

  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
  const format = formats.get(type);
  if (!format) return fail(415, "This recording format is not supported.");

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || process.env.FOODLINK_AI_MODE === "rules") return fail(503, "Voice input is unavailable.");

  let audio: Buffer<ArrayBuffer> | null;
  try {
    audio = await readRecording(request);
  } catch {
    return fail(400, "Could not read the recording.");
  }
  if (!audio) return fail(413, "The recording is too large.");
  if (!matchesAudioHeader(audio, format)) return fail(400, "Could not read the recording.");

  const form = new FormData();
  form.set("file", new Blob([audio], { type }), `speech.${format}`);
  form.set("model", "gpt-transcribe");
  form.set("response_format", "json");

  try {
    const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) return fail(502, "Voice transcription is temporarily unavailable.");

    const result = transcriptSchema.parse(await response.json());
    const text = result.text
      .replace(/[\u0000-\u001f\u007f<>]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_REQUEST_CHARS);
    if (!text) return fail(422, "No words were captured.");
    return json({ text });
  } catch {
    return fail(502, "Voice transcription is temporarily unavailable.");
  }
}
