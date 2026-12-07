#!/usr/bin/env python3
"""Gemini bridge for the WA call lab.

Imports the registered Google AI Studio connector helper
(~/workspace/custom-connectors/custom.google-ai-studio/bin/client.py) so the
API key is handled entirely by the connector's Secure Vault surrogate flow —
the key is never read, printed or stored by this lab.

Subcommands (all print ONE JSON object on stdout):
  transcribe --wav PATH [--model M]
      -> {"text": "..."}            (speech-to-text via generateContent)
  reply --prompt TEXT --system TEXT [--history JSON] [--model M]
      -> {"text": "..."}            (chat reply via connector generate_text)
  tts --text TEXT --out PATH.pcm [--model M] [--voice NAME]
      -> {"bytes": N, "mimeType": "audio/L16;rate=24000", "model": M}
         writes raw 16-bit PCM (no header) to --out
On failure: {"error": "...", "http_status": N} and exit code 1.
"""
import argparse
import base64
import json
import sys

sys.path.insert(0, "/home/hatch/workspace/custom-connectors/custom.google-ai-studio/bin")
import client as gclient  # noqa: E402  (the connector helper)

TRANSCRIBE_MODEL_DEFAULT = "gemini-3.5-flash-lite"
REPLY_MODEL_DEFAULT = "gemini-3.5-flash-lite"
TTS_MODELS = [
    "gemini-2.5-flash-preview-tts",
    "gemini-3.1-flash-tts-preview",
    "gemini-3.8-flash-tts",
]

TRANSCRIBE_PROMPT = (
    "Transcribe the speech in this audio exactly, word for word. "
    "Output only the transcript text — no labels, no quotes, no commentary. "
    "If there is no intelligible speech, output nothing."
)


def fail(msg, status=None):
    print(json.dumps({"error": str(msg), "http_status": status}))
    sys.exit(1)


def extract_text(data):
    try:
        parts = data["candidates"][0]["content"]["parts"]
        return "".join(p.get("text", "") for p in parts).strip()
    except (KeyError, IndexError, TypeError):
        return None


def cmd_transcribe(args):
    with open(args.wav, "rb") as f:
        audio_b64 = base64.b64encode(f.read()).decode()
    body = {
        "contents": [{
            "parts": [
                {"text": TRANSCRIBE_PROMPT},
                {"inlineData": {"mimeType": "audio/wav", "data": audio_b64}},
            ]
        }]
    }
    result = gclient.call(
        "POST", f"/v1beta/models/{args.model}:generateContent", body=body, http_timeout=90
    )
    if result["http_status"] != 200 or not result["data"]:
        fail(result.get("error", "transcription failed"), result["http_status"])
    text = extract_text(result["data"])
    if text is None:
        fail("unexpected transcription response shape", 200)
    print(json.dumps({"text": text}))


def cmd_reply(args):
    history = []
    if args.history:
        try:
            history = json.loads(args.history)
        except json.JSONDecodeError as exc:
            fail(f"bad --history JSON: {exc}")
    result = gclient.generate_text(
        args.prompt, model=args.model, system=args.system, history=history
    )
    if result.get("http_status") != 200 or result.get("text") is None:
        fail(result.get("error", "reply generation failed"), result.get("http_status"))
    print(json.dumps({"text": result["text"].strip()}))


def cmd_tts(args):
    models = [args.model] if args.model else TTS_MODELS
    last_error = None
    for model in models:
        body = {
            "contents": [{"parts": [{"text": args.text}]}],
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "speechConfig": {
                    "voiceConfig": {
                        "prebuiltVoiceConfig": {"voiceName": args.voice}
                    }
                },
            },
        }
        result = gclient.call(
            "POST", f"/v1beta/models/{model}:generateContent", body=body, http_timeout=90
        )
        if result["http_status"] != 200 or not result["data"]:
            last_error = (result.get("error", "tts failed"), result["http_status"])
            continue
        try:
            parts = result["data"]["candidates"][0]["content"]["parts"]
            inline = next(p["inlineData"] for p in parts if "inlineData" in p)
        except (KeyError, IndexError, StopIteration):
            last_error = ("unexpected TTS response shape", 200)
            continue
        raw = base64.b64decode(inline["data"])
        with open(args.out, "wb") as f:
            f.write(raw)
        print(json.dumps({
            "bytes": len(raw),
            "mimeType": inline.get("mimeType", ""),
            "model": model,
        }))
        return
    fail(last_error[0] if last_error else "tts failed",
         last_error[1] if last_error else None)


def main():
    p = argparse.ArgumentParser(description="WA call lab Gemini bridge")
    sub = p.add_subparsers(dest="cmd", required=True)

    t = sub.add_parser("transcribe")
    t.add_argument("--wav", required=True)
    t.add_argument("--model", default=TRANSCRIBE_MODEL_DEFAULT)

    r = sub.add_parser("reply")
    r.add_argument("--prompt", required=True)
    r.add_argument("--system", default=None)
    r.add_argument("--history", default=None)
    r.add_argument("--model", default=REPLY_MODEL_DEFAULT)

    s = sub.add_parser("tts")
    s.add_argument("--text", required=True)
    s.add_argument("--out", required=True)
    s.add_argument("--model", default=None)
    s.add_argument("--voice", default="Kore")

    args = p.parse_args()
    if args.cmd == "transcribe":
        cmd_transcribe(args)
    elif args.cmd == "reply":
        cmd_reply(args)
    else:
        cmd_tts(args)


if __name__ == "__main__":
    main()
