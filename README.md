# Kettani Flow

A small personal take on voice dictation for Windows: a quiet pill at the bottom of the screen, two side mouse buttons (or any keys you pick), English plus Syrian and Saudi Arabic, and meeting notes when you say yes. The app itself is in English or Arabic. Everyone runs it on their own free Groq account, with their own key.

## Install

Download `Kettani-Flow-Setup-<version>.exe` from the [latest release](https://github.com/TFFy1/kettani-flow/releases/latest) and run it. It needs 64-bit Windows 10 or 11 and nothing else: the helper carries its own .NET runtime. The installer isn't code-signed, so Windows SmartScreen says "Windows protected your PC": click **More info**, then **Run anyway**.

After that it **updates itself**: about 30 seconds after it starts, and every 3 hours, it checks the releases here, downloads a new version in the background and installs it the next time Kettani Flow closes. To install right away, click the "Update ready" notification or tray > **Restart to update**. Tray > **Check for updates** checks on demand.

## Releasing a new version

1. Bump `"version"` in `package.json` (for example 0.4.0 to 0.4.1).
2. Push to `main`.

GitHub Actions (`.github/workflows/release.yml`) builds the installer on every push to `main`, and publishes a release only when that version has none yet. Every installed copy then picks it up within a few hours. Pushes that keep the same version are only built, as a check, and nobody gets them.

## Build from source

1. **Install and build** (once):
   ```
   npm install
   node node_modules/electron/install.js   # only if `npm start` says Electron failed to install
   npm run build:helper
   npm run check                            # confirms the helper, keys and models
   ```
2. **Install it as an app:** `npm run dist` builds `dist\Kettani-Flow-Setup-<version>.exe`. Run it once: it installs for your Windows user only (no admin prompt) into `%LOCALAPPDATA%\Programs\kettani-flow` and adds Kettani Flow to the Start menu, so you can open it any time by searching for it. Opening it plays a short launch animation; opening it while it is already running plays an "already running" version. It also starts by itself, quietly, when you sign in to Windows (turn that off with the tray's **Start with Windows** checkbox, or `"startWithWindows": false`). Uninstall from Windows Settings > Apps.

   The installed app keeps its settings and keys in `%APPDATA%\Kettani Flow\` (`config.json`, `keys.json`), not in this folder. The installer never contains any keys or settings.
3. **Add your own key.** The first time it opens, the **Settings** window asks for a Groq key: click **Get a free key** (console.groq.com > API Keys, free), copy the key, paste it, **Save**. Kettani Flow checks it with Groq (a free call that lists models) and keeps it encrypted with your Windows account, in `keys.json`. Nothing works until a Groq key is added, and every request then runs on your own account and its own free limits. Anthropic and Gemini keys go under **Other providers (optional)**; they are only needed if you switch a model to `claude-…` or `gemini-…`.

   Keys can also come from `config.json` (`groqApiKey`, `anthropicApiKey`, `geminiApiKey`), one-line `Groq.TOKEN` / `Anthropic.TOKEN` / `Gemini.TOKEN` files beside it, or the `GROQ_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` environment variables. A key added in the window comes first; the window says where each key came from.

   To work on the code instead, `npm start` runs it from this folder (settings and keys from this folder; it leaves the sign-in entry to the installed app).

Quit Wispr Flow while using Kettani Flow, or unbind its mouse shortcut, so the two don't both react to the same button.

## Controls

| Button | Idle | While listening |
|---|---|---|
| Side button 1 (`XButton1`, "back") | Start listening | Stop, transcribe, paste |
| Side button 2 (`XButton2`, "forward") | Press Enter | Stop, paste, then press Enter (send) |

Both buttons are swallowed, so browsers no longer go back or forward with them.

**Settings window.** It opens after the launch animation each time you open Kettani Flow (untick **Show this when Kettani Flow opens** to skip it), and from tray > **Settings…**. In it:

- **Change** next to Dictate or Send, then press the button or key you want: a side button, the middle button, or a key. Or pick it on the on-screen mouse and keyboard that open below (for a touch screen, a touchpad, or when the mouse or keyboard you want isn't connected): tap Ctrl, Alt, Shift or Win first to add them. A key that types (letters, digits, Space, Enter, ...) needs Ctrl, Alt or Win with it, and Ctrl+A/C/V/X/Y/Z are refused so copy and paste keep working. Picking the other action's button swaps the two. Left and right click can't be used. Esc cancels, and listening stops by itself after 45 seconds. Send can be turned off.
- **Language**: English or العربية. Every window, the pill, the tray and notifications switch at once, and Arabic lays out right to left. `"uiLanguage": "auto"` (the default) follows Windows.
- **Your API keys**: add, replace or remove your Groq key, and optional Anthropic or Gemini keys. The window only ever shows a key's last four characters.

In `config.json` the binds are `dictateButton` / `enterButton`: `"XButton1"`, `"XButton2"`, `"Middle"`, a key such as `"F9"` or `"Ctrl+Alt+K"`, or `"none"`.

Tray menu: Settings, language, paste last transcript, retry the last failed dictation, start or stop meeting notes, ask-about-meetings toggle, show last meeting summary, open notes folder, start with Windows, advanced settings (`config.json`) and reload, open the log, check for updates.

The pill always says what happened. Dim bars: the microphone is still opening. Moving bars: it hears you. A shake: it is still writing the last one. If a dictation ends without text, the pill says why for a few seconds (Groq limit reached, no connection, no words heard, ...). When Groq could not take a recording it is kept: click the notification, or tray > **Retry last failed dictation**, and the text is put on your clipboard.

## How a dictation works

1. On start, the helper reads the app you're in and the text around your cursor (never password fields).
2. Audio goes to Groq `whisper-large-v3` (or `transcribeFallbackModel` when that one's free daily limit is used up), with a short mixed Arabic/English prompt so it keeps each language in its own script.
3. A clean-up model (`formatModel`, default `openai/gpt-oss-120b` on Groq) removes filler and false starts, applies self-corrections, punctuates, keeps dialect as spoken (no conversion to MSA, no translation), writes English words in English letters (`الـ report`, `meeting`), and matches the app (casual in chat, paragraphs in email). If it fails or its daily limit is used up, `formatFallbackModel` (`qwen/qwen3.8-27b`) takes over, and after that the raw transcript is pasted.
4. Lines that are mostly Arabic get invisible right-to-left marks, so an English word inside an Arabic sentence stays where you said it, even in text boxes that default to left-to-right.
5. The text is pasted through the clipboard, and the text you had copied before is restored (a copied image is not).

Add names and terms you use often to `dictionary` in `config.json`; both Whisper and the clean-up model prefer those spellings.

History is kept in `%APPDATA%\Kettani Flow\history.jsonl` (raw and final text).

## Meeting notes

When Zoom, Teams, Slack, Discord, Webex, WhatsApp, Skype or Telegram (desktop), or a browser tab titled like Google Meet, Teams, Zoom or Webex holds the microphone for about 8 seconds, a small question appears above the pill: **Take notes for Google Meet?** Nothing is recorded unless you press **Take notes**. **Not now**, or no answer within 45 seconds, means no for the rest of that call (the tray can still start notes). After a yes, the pill shows **● Notes** with a timer, and:

- your microphone is recorded as **You**, and everything the computer plays as the other side;
- silence is cut out on your computer, and the speech is transcribed about two minutes at a time while the meeting runs. If Groq's limit is reached it waits and tries again, for up to 10 minutes after the call;
- the other side is split by voice: each stretch of speech gets a voice fingerprint (the open WeSpeaker ResNet34 model, run locally), and fingerprints that sound alike are grouped into **Speaker 1**, **Speaker 2**, and so on. Very short replies ("yes", "okay") join whichever voice they sound closest to;
- when the meeting ends, the start of the transcript is checked for names ("I'm Sara", "over to you, Khaled"), and a speaker is renamed only when the name is clear;
- about 20 seconds after the meeting app releases the mic, `notesModel` writes the notes: summary, decisions, action items with owners, open questions, details. On Groq's free tier a long meeting is summarized in parts and then merged.

When the notes are ready, a **summary panel** slides in at the bottom right (it does not take the keyboard from what you're typing in):

- **Notes** tab: the write-up, with a Copy button on each section;
- **Conversation** tab: the meeting as a chat, one color per person, your lines on the right, and each person's share of the talking at the top. Hover a message to copy just that one;
- **Copy notes**, **Copy conversation** and **Open file** buttons; Esc or × closes it.

Reopen it any time from the tray: **Show last meeting summary**. Notes are also saved with the full transcript to `Documents\Kettani Flow Notes\`.

You can also start and stop notes from the tray, or turn the question off there. Quitting during a meeting writes the notes first.

Without headphones the microphone also hears the other side; lines of yours that repeat what someone else said a moment earlier are dropped, but headphones still give a cleaner transcript.

If two people keep getting merged into one speaker, raise `speakerThreshold` a little (for example 0.5); if one person gets split into two, lower it (0.3).

## Models and cost

The model name picks the provider: `claude-…` → Anthropic, `gemini-…` → Google Gemini API, anything else → Groq.

| Setting | Default | Cost |
|---|---|---|
| `transcribeModel` | `whisper-large-v3` (Groq) | free: 100 requests/day, dictation only |
| `transcribeFallbackModel` | `whisper-large-v3-turbo` (Groq) | free: its own 100 requests/day |
| `meetingTranscribeModel` | `whisper-large-v3-turbo` (Groq) | same limit as the line above, and 30 minutes of audio per hour |
| `formatModel` | `openai/gpt-oss-120b` (Groq) | free: 100 requests/day, 8,000 tokens/min |
| `formatFallbackModel` | `qwen/qwen3.8-27b` (Groq) | free: its own 100 requests/day |
| `notesModel` | `openai/gpt-oss-120b` (Groq) | same limit as `formatModel` |

These limits were measured on a free account in December 2026, and each person has their own; Groq can change them (console.groq.com > Limits). In practice: about 200 dictations a day, fewer on days with long meetings. When both clean-up models are used up, the raw transcript is pasted.

Paid alternatives if you ever want them: `claude-haiku-5-5` for clean-up (slightly better Arabic punctuation, about 0.1 cents per dictation) and `claude-opus-5-5` for notes.

## Settings (`config.json`)

```json
{
  "dictateButton": "XButton1",
  "enterButton": "XButton2",
  "uiLanguage": "auto",
  "showControlsAtLaunch": true,
  "transcribeModel": "whisper-large-v3",
  "transcribeFallbackModel": "whisper-large-v3-turbo",
  "meetingTranscribeModel": "whisper-large-v3-turbo",
  "formatModel": "openai/gpt-oss-120b",
  "formatFallbackModel": "qwen/qwen3.8-27b",
  "notesModel": "openai/gpt-oss-120b",
  "dictionary": [],
  "maxDictationSeconds": 360,
  "sounds": true,
  "meetingAutoDetect": true,
  "meetingChunkSeconds": 120,
  "meetingEndGraceSeconds": 20,
  "speakerThreshold": 0.4,
  "startWithWindows": true,
  "notesFolder": ""
}
```

Set `formatModel` to `""` to paste Whisper's output without the clean-up pass.

## What leaves your computer

- Dictation audio → Groq. Transcript plus app name, window title and up to ~600 characters around the cursor → the clean-up model's provider (Groq by default).
- Meeting audio, only after you press **Take notes** → Groq. The meeting transcript → the notes model's provider (Groq by default), for the notes and for finding speaker names.
- Voice fingerprints are made and compared on your computer and never sent anywhere. The speaker model (26 MB) is downloaded once from Hugging Face on first start and checked against its SHA-256.
- When you add a key, one free "list models" call to that provider checks it. Keys are stored encrypted with your Windows account (Electron safeStorage) and are only sent to their own provider.
- Update checks: the installed app asks GitHub (github.com/TFFy1/kettani-flow releases) whether there is a new version, and downloads it from there.
- Nothing else; no analytics. The log (`%APPDATA%\Kettani Flow\kettani-flow.log`) stays on your computer and holds timings and errors, not what you dictate.

## Layout

```
src/main.js        windows, paste, tray, settings window, key checks, wiring
src/updater.js     self-updates from GitHub Releases (electron-updater)
src/settings.html  Settings: buttons (with an on-screen mouse and keyboard), language, API keys
src/keys.js        each person's own API keys, encrypted (keys.json)
src/binds.js       button and key binds: parse, check, label
src/i18n.js        every English and Arabic string
src/dictation.js   one dictation from button press to pasted text, with every failure path
src/prompt.html    the "Take notes?" question
src/speech.js      cuts silence out of meeting audio
src/log.js         log file
src/notch.html     the pill UI, mic recording, waveform, sounds
src/meeting.html   hidden recorder for meetings (mic + system audio)
src/meeting.js     meeting detection, chunk transcription, speakers, notes
src/diarize.js     voice fingerprints (local ONNX model) and grouping by voice
src/summary.html   the meeting summary panel
src/splash.html    the launch animation
src/assets/        the Kettani Flow logo (logo-mark.svg) and its PNG icons
src/fonts/         Bricolage Grotesque (all text, logo included) + IBM Plex Sans Arabic
src/transcribe.js  Groq Whisper call, backup model, limit tracking
src/format.js      clean-up pass; Groq / Gemini / Anthropic providers
src/bidi.js        right-to-left marks for mixed Arabic/English lines
helper/Program.cs  native helper: mouse and keyboard hooks, bind capture, paste/Enter keystrokes,
                   focused-text context, mic-in-use and window-title queries
```
