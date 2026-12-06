import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/transcribe/route";
import { MAX_VOICE_BYTES } from "@/lib/voice";

const origin = "http://foodlink.test";
const waveHeader = new TextEncoder().encode("RIFF0000WAVE");

function request(body: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) {
  return new Request(`${origin}/api/transcribe`, {
    method: "POST",
    body,
    headers: { origin, host: "foodlink.test", "content-type": "audio/wav", ...headers },
  });
}

describe("voice transcription route", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function mockOpenAI(text: string) {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubEnv("FOODLINK_AI_MODE", "");
    const fetch = vi.fn().mockResolvedValue(Response.json({ text }));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it("transcribes an audio recording on the server and returns editable text", async () => {
    const fetch = mockOpenAI("  I’m hungry\nand tired.  ");
    const response = await POST(request(waveHeader));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "I’m hungry and tired." });
    expect(response.headers.get("cache-control")).toMatch(/no-store/);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(init.body.get("file")).toMatchObject({ name: "speech.wav", type: "audio/wav" });
  });

  it("does not send cross-site, non-audio, or oversized uploads to the provider", async () => {
    const fetch = mockOpenAI("This should not be called");
    expect((await POST(request(waveHeader, { origin: "https://another.example" }))).status).toBe(403);
    expect((await POST(request(waveHeader, { "content-type": "text/plain" }))).status).toBe(415);
    expect((await POST(request(new Uint8Array(12)))).status).toBe(400);
    expect((await POST(request(new Uint8Array(MAX_VOICE_BYTES + 1)))).status).toBe(413);
    expect(fetch).not.toHaveBeenCalled();
  });
});
