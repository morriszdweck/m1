# M1

A private AI agent for your Mac or Linux computer that runs **Minico M2.1 1.7B** entirely on your computer, with a clean web interface in your browser.

- **Chat** with full Markdown: tables, code with highlighting and copy buttons, math, task lists.
- **Does things on your computer**: runs commands, reads and writes files, searches and reads the web, opens apps and links, sets reminders, uses the clipboard, and clicks around websites with [Betterwright](https://www.npmjs.com/package/betterwright).
- **Thinks as hard as you ask**: the effort slider beside the message box picks **Low**, **Medium** or **High**, how long it may think before it answers (it always thinks a little). The reasoning stays folded away; tap it to read it.
- **Text in, text out**: attach text files and documents (PDF, Word, code, CSV and more). No voice or pictures.
- **Three safety modes**: *Ask for Approval*, *Approve for Me* and *Full Auto*. Approve for Me needs the [Auto 150M](https://huggingface.co/ProCreations/auto-150m-3) classifier, which approves safe actions and asks you about the rest; picking it downloads Auto 150M first. Commands that could wipe data always ask.
- **Choose project**: the button under the message box ties a chat to one folder. The agent then works only there: file tools refuse paths outside it, and shell commands run in a sandbox that can write only inside the folder and can't read the rest of your home folder (`sandbox-exec` on macOS, [bubblewrap](https://github.com/containers/bubblewrap) on Linux; without bubblewrap, commands that name a path outside the folder are refused and every command asks you first). Recent projects are one click away.
- **Memory and For You**: it learns small facts about you, uses only the relevant ones (to keep prompts short) and suggests ideas based on them.
- **Routines** you can run with one click or on a schedule, and an **Activity** log of every action and who approved it.
- **Remote control** at [rc.mincoffical.codes](https://rc.mincoffical.codes): turn it on in Settings → Remote, scan the QR code, and use your chats, the model, routines and the rest from your phone or any browser. M1 dials out to a relay and everything is end-to-end encrypted (AES-256-GCM) with a key that only lives in the pairing link, so the relay sees scrambled data. Nothing on your computer listens to the network.
- **One-click downloads** inside the app, with a choice of model size (Smaller, Balanced, Best, or any GGUF quant in Settings). The app still routes each message itself.

Everything stays on your computer. The only network traffic is the one-time downloads and web searches you ask for.

## Install

On a Mac, download the app and drag it to Applications:

- [M1 for Apple silicon](https://github.com/morriszdweck/m1/releases/latest/download/M1-arm64.dmg)
- [M1 for Intel](https://github.com/morriszdweck/m1/releases/latest/download/M1-x64.dmg)

The app isn't notarized yet, so macOS blocks it the first time. Either install with the Terminal command below instead, or open System Settings → Privacy & Security, scroll down and click **Open Anyway**. On first launch it installs M1 (the same copy the command below installs) and shows the setup screen.

Or paste this into Terminal on macOS, or a terminal on Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/morriszdweck/m1/main/install.sh | bash
```

It installs a ready-to-run copy in `~/.m1` (no npm or build step, and a private copy of Node.js if you don't have one), adds **M1** to your app menu on Linux and a `m1` command, then opens the setup screen at <http://127.0.0.1:8270> (in the Mac app when it's installed). Pick what to download and a model size there; that's it.

Afterwards, open it from Applications, Spotlight or your app menu, or with `m1`. The Mac app is a window onto that same copy (`desktop/`), so it updates along with it. `m1 stop` stops it.

It keeps itself up to date: every push to `main` is published as a release, new versions download in the background and go in when nothing is running, and if one doesn't start the previous version comes back. Turn this off in Settings → General; `m1 update` gets the newest version right away.

Requirements: an Apple silicon Mac with macOS 14 or later, or a 64-bit Linux computer (see [Linux](#linux)), and about 4 GB of free space for everything (about 2.7 GB for chat only).

From a clone instead (it won't update itself; use `git pull`): double-click **M1.command** on macOS, run `scripts/start.sh`, or run `npm ci && npm run build && npm start` (Node.js 22 or newer).

## Linux

The same command installs it on Linux. It needs a 64-bit Intel, AMD or ARM computer with glibc 2.35 or newer (Ubuntu 22.04, Debian 12, Fedora 36 or later, and most distributions since 2022). It keeps its files in `~/.local/share/m1` (or `$XDG_DATA_HOME/m1`) and adds a `.desktop` entry to your app menu.

**Speed.** The AI engine picks the fastest build it can use:

- **Vulkan** when your graphics driver supports it (most AMD, Intel and NVIDIA GPUs with current drivers). Nothing extra to install.
- **CPU** otherwise. It works everywhere, just slower.
- **CUDA** for NVIDIA cards, if you ask for it with `M1_GPU=cuda m1` (driver 525 or newer). It downloads about 600 MB more.

`M1_GPU=vulkan` or `M1_GPU=cpu` picks one of the others; then remove and reinstall the AI engine in Settings → Downloads. If the GPU build can't start a model, M1 restarts it on the CPU by itself.

**Optional extras.** Everything works without these. They add the clipboard, document conversion and reminder pop-ups. On Ubuntu and Debian (other distributions have the same packages, with `libnotify` in place of `libnotify-bin`):

```bash
sudo apt install wl-clipboard xclip libnotify-bin pandoc
```

**Not yet on Linux:** the Web helper's browser needs an x86_64 computer, and the safety helper uses the CPU version of PyTorch.

## What gets downloaded

| Part | What it is | Size |
| --- | --- | --- |
| AI engine | [llama.cpp](https://github.com/ggml-org/llama.cpp) server, latest release | ~30 MB |
| Brain | [Minico M2.1 1.7B](https://huggingface.co/Mincofficial/Minico-M2.1-1.7B-GGUF) by Mincofficial (Q8_0; Q6_K and Q4_K_M in Settings) | 1.9 GB |
| Safety helper | Auto 150M, run with Python through `uv`; runs only while it checks actions | ~1.1 GB (none if Liquid Agent already has it) |
| Dictation | Parakeet TDT-CTC 110M (int8 ONNX) through sherpa-onnx, fetched the first time you tap the mic | ~200 MB |
| Web helper | Betterwright and its browser | ~250 MB |

Files live in `~/Library/Application Support/M1` on macOS and `~/.local/share/m1` on Linux. Settings → Downloads switches model sizes (the old size keeps answering until the new one is ready) and removes any part.

**Advanced: your own model.** Settings → Advanced → Brain model → **Use a model from Hugging Face** takes a link such as `https://huggingface.co/<org>/<model>-GGUF`. M1 reads the repository's GGUF list, groups split files, picks a size that should fit this computer, checks the GGUF header and chat template, and runs it on the same llama.cpp engine. A `blob` link to one `.gguf` file preselects that file. Public repositories work directly; for a gated or private one, accept its terms on Hugging Face and set `HF_TOKEN` (or `HUGGING_FACE_HUB_TOKEN`) before starting M1. Only text GGUF models are used here. Switch back to the built-in Minico M2.1 at any time. A model you add hasn't been tested with M1's tools, so while it answers, Full Auto works like Approve for Me and Auto 150M checks each action.

## How it works

```
browser ──HTTP/WebSocket──▶ server/ (Node, 127.0.0.1:8270)
                              ├─ llama-server  Brain          :8280  (Minico M2.1 or your GGUF)
                              ├─ guardian/     Auto 150M      :8776
                              ├─ dictation/    Parakeet 110M  :8778
                              └─ bridge/       Betterwright   :8777
```

- `server/agent.js` runs the agent loop. Minico M2.1 writes tool calls in its native XML format (`<tool_call>` `<function=name>` `<parameter=…>`) and its thinking in `<think>` tags (`server/think.js`); the effort slider goes to its chat template as `reasoning_effort` (low, medium, high), and steps of the current answer carry their thinking forward, as its template does. M1 writes the tools block and earlier calls itself, byte for byte what the template writes. Background jobs answer without thinking: M1 renders the prompt with the template and closes the thought itself (`server/llm.js`). Its sampling is the card's (temperature 0.6, top_p 0.95, min_p 0.05) and its KV cache is q8_0: only 7 of its 24 layers keep a full-length cache, so the 40K context takes about 300 MB. Each request starts with the same text as the one before it, so llama-server reuses its cached prompt instead of reading it again: the system prompt carries only the date (each user message ends with the time it was sent), a chat that has been offered tools keeps them, the point where older messages are cut moves only when it has to (its summary is written just before, so the system prompt changes once per cut), and a long run of steps shrinks its older steps several at a time. What M1 asks the brain in the background (chat titles, notes from what you said, idea cards, summaries) waits until a reply is done and stops the moment you send something, so it never holds up an answer. On 8 and 16 GB computers llama-server keeps at most 2 or 4 GB of set-aside prompts in RAM (`--cache-ram`), and Auto 150M and dictation only run once they're needed. A context guard keeps every request inside that 40K: the answer in progress shrinks its older steps when it gets long, older messages that no longer fit are summed up in the background (auto-compaction), and a prompt that still overflows is retried smaller instead of failing; `server/toolparser.js` reads that call format and the other common ones.
- `server/models.js` reads Hugging Face links, finds and groups GGUF files, picks a size for this computer and checks a model's header before it runs.
- `server/prompt.js` keeps prompts small: a short system prompt, only relevant memories, and older tool results trimmed to fit the context budget.
- `server/remote.js` is remote control: it keeps an outbound WebSocket to the relay (`relay/rc_relay.py`) and replays encrypted requests from paired browsers against the local server. `relay/site/` is the page at rc.mincoffical.codes, which loads the app from your computer through that tunnel.
- `web/` is a React app built with Vite into `web/dist`, which the server hosts.

The server only accepts requests from this computer, from its own page, carrying a token that changes every launch.

## Develop

```bash
npm ci
npm run dev        # rebuilds the UI and restarts the server on changes
npm run typecheck
npm test           # starts the server and checks its API
node scripts/bundle.mjs --build 1   # packs release/m1.tar.gz and latest.json, as CI does for releases
```

## License

[MIT + No Claude (MITNC-1.0)](LICENSE): MIT terms for everyone except Anthropic, PBC and its
affiliates, products and systems. Code published before December 20, 2026 stays available under the MIT License.
