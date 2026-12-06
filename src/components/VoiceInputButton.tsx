"use client";

import { LoaderCircle, Mic, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { MAX_VOICE_BYTES, MAX_VOICE_MS, VOICE_RECORDING_TYPES } from "@/lib/voice";
import type { Key } from "@/lib/i18n/dictionary";
import { useI18n } from "./I18nProvider";

type Phase = "idle" | "opening" | "recording" | "transcribing";

interface Recording {
  controller: AbortController;
  stream?: MediaStream;
  recorder?: MediaRecorder;
  timer?: number;
}

function releaseMicrophone(recording: Recording) {
  if (recording.timer !== undefined) window.clearTimeout(recording.timer);
  recording.stream?.getTracks().forEach((track) => track.stop());
}

function permissionMessage(error: unknown): Key {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "SecurityError") return "voice.permission";
    if (error.name === "NotFoundError" || error.name === "NotReadableError") return "voice.device";
  }
  return "voice.error";
}

export function VoiceInputButton({ onTranscript }: { onTranscript: (text: string) => void }) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState<Key | null>(null);
  const active = useRef<Recording | null>(null);

  useEffect(() => () => {
    const recording = active.current;
    active.current = null;
    if (!recording) return;
    recording.controller.abort();
    releaseMicrophone(recording);
  }, []);

  function finish(recording: Recording, nextMessage: Key) {
    releaseMicrophone(recording);
    if (active.current !== recording) return;
    active.current = null;
    setPhase("idle");
    setMessage(nextMessage);
  }

  async function transcribe(recording: Recording, audio: Blob) {
    releaseMicrophone(recording);
    if (active.current !== recording) return;
    if (!audio.size) return finish(recording, "voice.noSpeech");
    if (audio.size > MAX_VOICE_BYTES) return finish(recording, "voice.tooLong");

    setPhase("transcribing");
    setMessage("voice.transcribing");
    try {
      const response = await fetch("/api/transcribe", {
        method: "POST",
        body: audio,
        cache: "no-store",
        credentials: "same-origin",
        signal: recording.controller.signal,
      });
      if (active.current !== recording) return;
      if (!response.ok) {
        const statusMessages: Partial<Record<number, Key>> = {
          413: "voice.tooLong",
          422: "voice.noSpeech",
          429: "voice.rate",
        };
        return finish(recording, statusMessages[response.status] ?? "voice.error");
      }
      const result = await response.json();
      if (active.current !== recording) return;
      if (typeof result.text !== "string" || !result.text.trim()) return finish(recording, "voice.noSpeech");
      onTranscript(result.text);
      finish(recording, "voice.added");
    } catch {
      finish(recording, "voice.error");
    }
  }

  async function toggle() {
    const current = active.current;
    if (current) {
      if (current.recorder?.state === "recording") current.recorder.stop();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setMessage("voice.unavailable");
      return;
    }

    const recording: Recording = { controller: new AbortController() };
    active.current = recording;
    setPhase("opening");
    setMessage("voice.opening");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recording.stream = stream;
      if (active.current !== recording) {
        releaseMicrophone(recording);
        return;
      }
      const mimeType = VOICE_RECORDING_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64_000 });
      recording.recorder = recorder;

      const chunks: Blob[] = [];
      recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
      recorder.onerror = () => finish(recording, "voice.error");
      recorder.onstop = () => {
        const contentType = (chunks[0]?.type || recorder.mimeType).split(";")[0];
        void transcribe(recording, new Blob(chunks, { type: contentType }));
      };
      recorder.start();
      recording.timer = window.setTimeout(() => {
        if (recorder.state === "recording") recorder.stop();
      }, MAX_VOICE_MS);
      setPhase("recording");
      setMessage("voice.listening");
    } catch (error) {
      finish(recording, permissionMessage(error));
    }
  }

  const recording = phase === "recording";
  const busy = phase === "opening" || phase === "transcribing";
  const label = t(recording ? "voice.stop" : "voice.start");

  return (
    <span className="relative inline-flex shrink-0 items-center">
      <button
        type="button"
        onClick={() => void toggle()}
        disabled={busy}
        aria-pressed={recording}
        aria-label={label}
        title={label}
        className={`grid h-10 w-10 shrink-0 place-items-center rounded-full transition disabled:opacity-60 ${recording ? "bg-danger text-white" : "bg-mint text-forest hover:shadow-card"}`}
      >
        {recording ? <Square className="h-3.5 w-3.5 fill-current" aria-hidden /> : busy ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden /> : <Mic className="h-4 w-4" aria-hidden />}
      </button>
      <span
        role="status"
        className={message ? "absolute bottom-full end-0 z-30 mb-2 w-[min(17rem,calc(100vw-3rem))] rounded-xl border border-line bg-paper px-3 py-2 text-xs leading-relaxed text-body shadow-card" : "sr-only"}
      >
        {message && t(message)}
      </span>
    </span>
  );
}
