# Security policy

## Reporting a vulnerability

Do not open a public issue for a vulnerability that could expose microphone
audio, recovered transcripts, local replacement snippets, or code-signing
material. Use GitHub's private vulnerability reporting feature for the
repository.

Include the affected commit, platform, reproduction steps, impact, and whether
the issue requires Accessibility permissions.

## Security properties

- Speech audio and transcripts remain local by default. Audio leaves the device
  only when the user selects Groq or Gemini transcription or explicitly retries
  a cloud recording with a cloud provider.
- Gemini transcription sends audio after shortcut release with `store: false`.
  Recordings up to 4 MiB of WAV audio travel in the transcription request.
  For larger recordings Quill uses Google's Files API and requests file
  deletion immediately after the transcription attempt. Google
  documents that a file can remain for up to 48 hours if immediate deletion
  does not succeed. Google may use free-tier content to improve its products;
  paid-tier content is excluded under Google's current API terms.
- Live previews use local Fluid Speech Pro or Whisper. The overlay displays a
  short, provisional excerpt. No remote preview requests are made.
- Adding a cloud API key never selects or enables that provider automatically.
- Groq and Gemini API keys are stored by Windows Credential Manager or macOS
  Keychain. They are not serialized into `settings.json`, returned to the
  frontend after saving, placed in URLs, logs, tracing fields, or metrics.
  The native process caches read results per provider, including failures, so
  concurrent status/runtime checks do not reopen Keychain prompts. Saved keys
  remain ordinary strings in process memory until replacement, deletion, or
  exit; secure erasure is not guaranteed. Only a deliberate connection retry
  rereads a missing or inaccessible key. External vault edits require saving
  again in Quill or restarting the app.
  Passive status reads only cached metadata and never waits behind an OS prompt.
  Unchecked is distinct from missing. Quill reads saved keys on use or an
  explicit check. Startup does not test cloud connectivity.
- Provider error response bodies are never logged because they can echo audio
  transcripts or prompt content.
- Cloud speech passes through local voice-activity detection before upload.
  Groq segment confidence metadata is used to reject low-confidence non-speech
  output without matching or logging transcript phrases.
- Optional English cleanup uses deterministic local rules. It can make
  mistakes. Dictation inserts once without a separate review step. The
  previous Scribe shortcut and remote cleanup selections are inactive.
- For a changed transcript, one original is retained in memory until the next
  recording or for up to two minutes. Undo cleanup on macOS checks the original
  focused field, paste range and text using Accessibility before replacing it.
  Unsupported editors may only allow copying the original. Standard paste and
  explicit copying place text on the system clipboard, which can outlive
  Quill's temporary undo entry and be read by clipboard managers.
- Transcripts, cleanup source text, dictionary entry contents, and candidate
  dictionary suggestion pairs are never written to the on-disk log or metrics
  files; only counts, lengths, and error classes are recorded.
- Old style settings and downloaded cleanup models remain local on upgrade.
- Choosing Add persists a suggestion pair as a dictionary entry. Choosing
  Dismiss persists the pair in the local settings file so Quill does not offer
  it again; this dismissal history retains at most the 200 newest pairs and can
  be cleared from Dictionary settings. Neither action sends the pair off-device.
- Update artifacts must be signed before automatic update checks are enabled in
  production.
- Registry speech models use pinned Hugging Face revisions and SHA-256 digests.
  Downloads must match before installation; installed models must match the
  pinned size and digest before sidecar startup. Unknown model IDs are refused.
  This verifies artifact identity, not recognition accuracy or model safety;
  see [model verification](docs/model-verification.md).
- Windows uses a low-level keyboard hook to recognize the configured shortcut.
  Injected keystrokes are ignored.
- Recovery data is stored under the user-local application data directory and
  is deleted after a successful commit.
  If cloud transcription fails before producing text, Quill retains the audio
  checkpoint so the recording is not lost, even when routine audio checkpoints
  were disabled. The recovery banner identifies the failed provider without
  storing its response body.
