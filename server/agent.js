// Chats and the agent loop: pick a model, stream, run tools with approval,
// repeat until the model answers.

import crypto from "node:crypto";
import { DEVICE, IS_MAC, MODELS, bus, load, saver, settings } from "./core.js";
import { backends } from "./backends.js";
import { classify, hardDeny } from "./guardian.js";
import { complete, stream } from "./llm.js";
import { splitThink } from "./think.js";
import { memory } from "./memory.js";
import { side } from "./side.js";
import { buildWire, systemPrompt, transcript } from "./prompt.js";
import { parseToolCall, visibleText } from "./toolparser.js";
import { projectFolder, remember as rememberProject, sandboxKind } from "./project.js";
import { activeTools, runTool, toolMap } from "./tools.js";
import { uploads } from "./uploads.js";

const uid = () => crypto.randomUUID();
// The brain runs one tool per step: stop as soon as its call closes.
const STOPS = ["</tool_call>"];
/**
 * How much the brain may write per step, thinking included, at each effort; never more than the
 * context leaves after the prompt. Minico M2.1's card: Low and Medium stop thinking at about 6,000
 * tokens (12,000 on code and hard math), High at about 14,000 (28,000). Each also needs room for a
 * whole file or page in its answer or tool call (at 2048 a web page got cut off mid-file).
 */
const STEP_TOKENS = { low: 20480, medium: 20480, high: 28672 };
/** A step that answers without thinking (see rush below). */
const ANSWER_TOKENS = 8192;
const RUNAWAY = 100;
const OPEN = ["pending", "checking", "approval", "running"];

// Small models reach for tools on plain asks ("make a table", "explain X") and
// every tool signature costs prompt tokens. Offer tools only when the request
// mentions something a tool is for, or the last reply was already using them.
const TOOL_WORDS =
  /\b(files?|folders?|desktop|downloads|documents|disk|directory|open|launch|run|command|terminal|shell|install|apps?|mac|linux|computer|search|google|look ?up|web|websites?|site|online|internet|url|links?|browse|browser|click|type into|news|weather|forecast|price|stocks?|score|latest|current|today|tonight|tomorrow|yesterday|now|recent|remind|reminder|remember|forget|recall|clipboard|copy|paste|save|read|list|delete|move|rename|battery|wi-?fi|my)\b|[~/]\w|\.[a-z]{2,4}\b/i;

const joinThoughts = (before, now) => [before, now.trim()].filter(Boolean).join("\n\n");

/** The tool call the model is writing right now, if any: which tool, and how much is written. */
function callInProgress(text) {
  const at = text.search(/<tool_call>|<function=/);
  if (at < 0) return null;
  const call = text.slice(at);
  return { tool: call.match(/<function=([\w.-]+)/)?.[1] ?? call.match(/^<tool_call>\s*([\w.-]+)/)?.[1] ?? null, chars: call.length };
}

/** Once a chat has been offered tools (or, in chats from before chat.tools, used one), they stay
 * offered: switching them off and on again would change the start of the prompt and throw away the
 * model's cache of the whole chat. */
const toolsOn = (chat) => Boolean(chat.tools) || chat.messages.some((m) => m.role === "assistant" && m.steps?.length);
function wantsTools(chat, request) {
  return toolsOn(chat) || TOOL_WORDS.test(request.content ?? "");
}

/**
 * The system prompt for a chat stays as it was while nothing the user set changes, so the model's
 * cache of the prompt holds for the whole chat. A note memory picks up during the chat shows up in
 * the next chat (this one already says it). When there are too many notes to send them all, the
 * ones picked for the chat's first request stay for the rest of it; the recall tool finds others.
 * Only kept in memory: the model's cache is empty after a restart anyway.
 */
const systems = new Map(); // chatId -> {key, text}
function systemFor(chat, tools, query) {
  const key = JSON.stringify([tools.map((t) => t.name), chat.project ?? "", settings.workspace, settings.personality, settings.userName ?? "", memory.edits, new Date().toDateString()]);
  const saved = systems.get(chat.id);
  if (saved?.key === key) return saved.text;
  const text = systemPrompt({ tools, query, project: chat.project });
  systems.set(chat.id, { key, text });
  return text;
}

let chats = load("chats.json", []);
for (const chat of chats) {
  for (const m of chat.messages) {
    if (m.status === "streaming") m.status = "stopped";
    for (const s of m.steps ?? []) if (OPEN.includes(s.status)) Object.assign(s, { status: "error", result: "Interrupted." });
  }
}
const persist = saver("chats.json", () => chats);

let activity = load("activity.v2.json", []);
const persistActivity = saver("activity.v2.json", () => activity, 1500);

const running = new Map(); // chatId -> AbortController
const compacting = new Map(); // chatId -> AbortController for a summary being written in the background
const approvals = new Map(); // stepId -> {resolve, chatId}
// Notes to pick up from what the user said, waiting for M1 to be free (see afterReply).
const toLearn = []; // {text, chat, reply}
let catchingUp = false;

/** Drops what a small model wraps notes in anyway: a lead-in, --- rules and a closing offer. */
function tidyNotes(text) {
  const blank = (line) => /^\s*(-{3,}|\*{3,})?\s*$/.test(line);
  const lines = text.split("\n").map((line) => line.trimEnd());
  while (lines.length && (blank(lines[0]) || /^(here|sure|okay)\b.*:\**$/i.test(lines[0].trim()))) lines.shift();
  const offer = (line) => /^((would|do|shall|should|can|could) (you|i)\b|want me\b|let me know\b|is there anything\b|anything else\b)/i.test(line.trim());
  while (lines.length > 1 && (blank(lines.at(-1)) || offer(lines.at(-1)))) lines.pop();
  return lines.filter((line) => !/^\s*(-{3,}|\*{3,})\s*$/.test(line)).join("\n").trim();
}

function emitChat(chat) {
  chat.updatedAt = Date.now();
  persist();
  bus.emit("chat", { chat });
}

function emitRunning() {
  bus.emit("running", { running: [...running.keys()] });
}

function provisionalTitle(text, attachments) {
  const words = String(text).replace(/\s+/g, " ").trim().split(" ").slice(0, 7).join(" ");
  return (words || attachments[0]?.name || "New chat").slice(0, 60);
}

export const agent = {
  get chats() {
    return chats;
  },
  get activity() {
    return activity;
  },
  get running() {
    return [...running.keys()];
  },

  chat(id) {
    return chats.find((c) => c.id === id) ?? null;
  },

  create({ title = "New chat", source, project } = {}) {
    const chat = { id: uid(), title, createdAt: Date.now(), updatedAt: Date.now(), pinned: false, source, messages: [] };
    if (project) {
      chat.project = projectFolder(project);
      rememberProject(chat.project);
    }
    chats.unshift(chat);
    emitChat(chat);
    return chat;
  },

  update(id, { title, pinned, project }) {
    const chat = this.chat(id);
    if (!chat) return null;
    // null leaves the project; a path moves the chat into that folder.
    if (project === null) delete chat.project;
    else if (project !== undefined) {
      if (running.has(id)) throw new Error("Wait for the reply to finish before changing the project.");
      chat.project = projectFolder(project);
      rememberProject(chat.project);
    }
    if (typeof title === "string" && title.trim()) Object.assign(chat, { title: title.trim().slice(0, 80), named: true });
    if (typeof pinned === "boolean") chat.pinned = pinned;
    emitChat(chat);
    return chat;
  },

  remove(id) {
    this.stop(id);
    const chat = this.chat(id);
    if (!chat) return;
    uploads.remove(chat.messages.flatMap((m) => (m.attachments ?? []).map((a) => a.id)));
    chats = chats.filter((c) => c.id !== id);
    systems.delete(id);
    persist();
    bus.emit("chat.deleted", { id });
  },

  removeAll() {
    for (const chat of [...chats]) this.remove(chat.id);
  },

  /** Adds the user's message and starts the reply in the background. */
  send(chatId, { text = "", attachments = [], project }) {
    if (!chatId && project) projectFolder(project); // check before creating anything
    const chat = (chatId && this.chat(chatId)) || this.create({ project });
    if (running.has(chat.id)) throw new Error("I'm still working on the last message.");
    const files = attachments.map((id) => uploads.public(id)).filter(Boolean);
    if (!String(text).trim() && !files.length) throw new Error("Type a message first.");
    chat.messages.push({ id: uid(), role: "user", content: String(text).trim(), attachments: files, at: Date.now() });
    if (!chat.named && chat.messages.length === 1) chat.title = provisionalTitle(text, files);
    this.respond(chat);
    return chat;
  },

  /** Replaces a user message and everything after it, then answers again. */
  edit(chatId, messageId, text) {
    const chat = this.chat(chatId);
    if (!chat || running.has(chat.id)) return null;
    const i = chat.messages.findIndex((m) => m.id === messageId && m.role === "user");
    if (i < 0) return null;
    const old = chat.messages[i];
    chat.messages = chat.messages.slice(0, i);
    chat.messages.push({ ...old, id: uid(), content: String(text).trim(), at: Date.now() });
    this.respond(chat);
    return chat;
  },

  regenerate(chatId) {
    const chat = this.chat(chatId);
    if (!chat || running.has(chat.id)) return null;
    while (chat.messages.length && chat.messages[chat.messages.length - 1].role === "assistant") chat.messages.pop();
    if (!chat.messages.length) return null;
    this.respond(chat);
    return chat;
  },

  stop(chatId) {
    running.get(chatId)?.abort();
    for (const [stepId, a] of approvals) if (a.chatId === chatId) this.approve(stepId, false);
  },

  approve(stepId, ok) {
    const pending = approvals.get(stepId);
    if (!pending) return false;
    approvals.delete(stepId);
    pending.resolve(Boolean(ok));
    return true;
  },

  /** M1 has one brain. */
  route() {
    if (backends.running("small")) return { id: "small" };
    const part = backends.snapshot().find((p) => p.id === "small");
    if (part?.status === "starting") return { error: "The model is still waking up. Try again in a few seconds." };
    // An update that changes the brain downloads the new one by itself: say so instead of sending people to set one up.
    if (part?.status === "installing" || part?.queued)
      return { error: "The brain is still downloading. It answers as soon as that's done; Settings → Downloads shows how far along it is." };
    return { error: "No model is running yet. Open Settings → Downloads to set one up." };
  },

  async respond(chat) {
    // The brain answers one request at a time: a summary, title or note being written gives way to the user.
    for (const c of compacting.values()) c.abort();
    const controller = new AbortController();
    const { signal } = controller;
    running.set(chat.id, controller);
    emitRunning();
    const request = [...chat.messages].reverse().find((m) => m.role === "user");
    const reply = { id: uid(), role: "assistant", content: "", steps: [], status: "streaming", at: Date.now() };
    chat.messages.push(reply);
    emitChat(chat);

    let live = "";
    const started = Date.now();
    let tokens = 0;
    let genMs = 0;
    let read = 0;
    let cached = 0;
    let readMs = 0;
    side.replyStarted();
    try {
      const route = this.route(chat);
      if (route.error) throw new Error(route.error);
      const model = MODELS[route.id];
      reply.model = route.id;
      const offer = wantsTools(chat, request);
      if (offer) chat.tools = true;
      // Set when a step thinks past its token budget: the next step skips thinking and acts.
      let rush = false;
      // Halves when the model says a prompt didn't fit after all, so the step goes again smaller.
      let squeeze = 1;
      for (let step = 0; ; step++) {
        // No per-tool or step limits: the model works until it answers. RUNAWAY is only a
        // backstop for a loop that never ends, far past any real task.
        const tools = offer ? activeTools() : [];
        const final = step === RUNAWAY;
        // A custom model may hold less than the usual budget: keep half its context for the answer.
        const context = backends.contextTokens(route.id);
        const budget = Math.floor(Math.min(settings.contextBudget, Math.floor(context / 2)) * squeeze);
        const wire = buildWire(chat.messages, {
          system: systemFor(chat, tools, request.content),
          budget,
          summary: chat.summary,
          shown: chat.summaryShown,
          keepFrom: chat.cut,
        });
        chat.cut = wire.keepFrom;
        chat.summaryShown = wire.summaryShown;
        // Out of steps: ask for an answer from what was found instead of another call.
        if (final) {
          const nudge = "Step limit reached. Answer now from the results above. Do not call a tool.";
          const tail = wire[wire.length - 1];
          if (tail.role === "user" && typeof tail.content === "string") tail.content += `\n\n${nudge}`;
          else wire.push({ role: "user", content: nudge });
        }
        live = "";
        let shown = "";
        let last = 0;
        bus.emit("delta", { chatId: chat.id, messageId: reply.id, writing: null });
        const thinkStart = Date.now();
        let thinkEnd = 0;
        // The effort slider: Low, Medium or High, how long the brain may think first. After a step
        // that thought itself out of room, the next one answers without thinking.
        const effort = settings.reasoningEffort;
        const think = !rush;
        rush = false;
        const maxTokens = Math.max(256, Math.min(think ? (STEP_TOKENS[effort] ?? STEP_TOKENS.medium) : ANSWER_TOKENS, context - budget));
        // Creativity: 0.6 by default, what Minico M2.1's card recommends.
        const temperature = model.temperature();
        const parts = stream({ url: model.url(), model: model.id, messages: wire, temperature, maxTokens, stop: STOPS, effort, think, signal });
        // The context guard: the prompt is packed to fit, but a token count is only an estimate.
        // If it still didn't fit, go again with half the room (twice at most) instead of failing.
        let first;
        try {
          first = await parts.next();
        } catch (e) {
          if (e?.code === "context" && squeeze > 0.25 && !signal.aborted) {
            squeeze /= 2;
            continue;
          }
          throw e;
        }
        for await (const part of (async function* () {
          if (!first.done) yield first.value;
          yield* parts;
        })()) {
          if (part.content) {
            live += part.content;
            const inline = splitThink(live);
            if (!thinkEnd && inline.done) thinkEnd = Date.now();
            const visible = visibleText(inline.rest);
            // A tool call doesn't show as text while it's written, so say what's being written and
            // how far along: a long file takes minutes, and a still screen looks stuck.
            const writing = inline.done ? callInProgress(inline.rest) : null;
            if (Date.now() - last > (writing ? 400 : 50) && (visible !== shown || inline.thought || writing)) {
              shown = visible;
              last = Date.now();
              bus.emit("delta", { chatId: chat.id, messageId: reply.id, text: visible, thinking: joinThoughts(reply.thinking, inline.thought), writing });
            }
          }
          if (part.timings) {
            tokens += part.timings.predicted_n ?? 0;
            genMs += part.timings.predicted_ms ?? 0;
            // How much of the prompt the model had to read and how much came from its cache.
            read += part.timings.prompt_n ?? 0;
            cached += part.timings.cache_n ?? 0;
            readMs += part.timings.prompt_ms ?? 0;
          }
        }

        const inline = splitThink(live);
        const thought = inline.thought;
        // Cut off while still thinking: there is no answer yet.
        live = inline.done ? inline.rest : "";
        if (thought.trim()) {
          reply.thinking = joinThoughts(reply.thinking, thought);
          reply.thinkingMs = (reply.thinkingMs ?? 0) + ((thinkEnd || Date.now()) - thinkStart);
        }
        const { text, call } = parseToolCall(live, new Map(tools.map((t) => [t.name, t])));
        // A call to a tool that isn't offered right now (one that's switched off) or a
        // garbled call: tell the model and let it go on, instead of showing the raw call as the answer.
        if (!call && tools.length && !final) {
          const misfire = parseToolCall(live, toolMap).call;
          if (misfire || /<tool_call>|<arg_key>|<function=/.test(live)) {
            const name = misfire?.name ?? "tool";
            const result = misfire
              ? `${name} isn't available right now. Use one of the listed functions, or answer.`
              : "That function call wasn't in the right format. Use <tool_call>\n<function=name>\n<parameter=name>\nvalue\n</parameter>\n</function>\n</tool_call> with a listed function, or answer.";
            const tool = misfire && toolMap.get(name);
            reply.steps.push({
              id: uid(),
              tool: name,
              args: misfire?.args ?? {},
              label: tool ? tool.label(misfire.args, chat.project) : "Tool call",
              note: text,
              ...(thought.trim() && { thought: thought.trim() }),
              status: "error",
              result,
              at: Date.now(),
            });
            live = "";
            emitChat(chat);
            continue;
          }
        }
        live = "";
        // Thought past the budget without acting: go again without thinking, instead of giving up.
        if (!inline.done && !call && think && !final) {
          rush = true;
          continue;
        }
        if (!call) {
          reply.content =
            text || (inline.done ? "I couldn't come up with a reply. Try asking another way." : "I ran out of room while thinking. Try a lower effort, or ask a smaller question.");
          break;
        }
        if (final) {
          reply.content = `${text ? text + "\n\n" : ""}I stopped after ${RUNAWAY} steps. Say **continue** if you want me to keep going.`;
          break;
        }
        const tool = toolMap.get(call.name);
        // The step keeps its thinking: later steps of this turn read it back (see assistantWire).
        const s = {
          id: uid(),
          tool: call.name,
          args: call.args,
          label: tool.label(call.args, chat.project),
          note: text,
          ...(thought.trim() && { thought: thought.trim() }),
          status: "pending",
          at: Date.now(),
        };
        reply.steps.push(s);
        emitChat(chat);

        const repeats = reply.steps.filter((x) => x.tool === s.tool && JSON.stringify(x.args) === JSON.stringify(s.args)).length;
        if (repeats >= 3) {
          Object.assign(s, { status: "error", result: "Skipped: same action three times." });
          reply.content = "I kept trying the same thing, so I stopped. Could you tell me more about what you want?";
          break;
        }

        const verdict = await this.decide(chat, reply, s, request.content, signal);
        s.decision = verdict.decision;
        if (!verdict.approved) {
          s.status = "denied";
          this.record(chat, s, false);
          emitChat(chat);
          continue;
        }
        s.status = "running";
        emitChat(chat);
        const result = await runTool(s.tool, s.args, { signal, chatId: chat.id, project: chat.project });
        Object.assign(s, { status: result.ok ? "done" : "error", result: result.text, ms: Date.now() - s.at });
        this.record(chat, s, result.ok);
        emitChat(chat);
      }
      reply.status = "done";
    } catch (e) {
      if (signal.aborted) {
        reply.status = "stopped";
        reply.content = reply.content || visibleText(splitThink(live).rest).trim();
      } else {
        reply.status = "error";
        reply.error = String(e?.message ?? e);
        reply.content = reply.content || visibleText(splitThink(live).rest).trim();
      }
      for (const s of reply.steps) if (OPEN.includes(s.status)) Object.assign(s, { status: "denied", result: "Stopped." });
    } finally {
      reply.stats = { ms: Date.now() - started, tokens, tps: genMs ? Math.round((tokens / genMs) * 10000) / 10 : 0, read, cached, readMs: Math.round(readMs) };
      running.delete(chat.id);
      side.replyEnded();
      emitRunning();
      emitChat(chat);
    }

    if (reply.status !== "done") return;
    bus.emit("notify", { title: chat.title, body: reply.content.replace(/[#*_`>]/g, "").slice(0, 140), chatId: chat.id, kind: "done" });
    if (backends.running("small")) {
      const firstReply = chat.messages.filter((m) => m.role === "assistant").length === 1;
      if (firstReply && !chat.named) chat.titleDue = true;
      // A reply that already saved or deleted a note did what the user asked; learning again would duplicate it.
      const handled = reply.steps.some((s) => ["remember", "forget"].includes(s.tool) && s.status === "done");
      if (request.content && !handled) toLearn.push({ text: request.content, chat, reply });
      // Someone who keeps interrupting still gets notes from their latest messages.
      if (toLearn.length > 8) toLearn.shift();
    }
    this.afterReply(chat).catch(() => {});
  },

  /**
   * What M1 asks the brain after a reply: a title for a new chat, notes from what the user said,
   * then the chat's summary. One request at a time, each giving way to the user (see side.js);
   * whatever a new message interrupted is picked up after the next reply.
   */
  async afterReply(chat) {
    if (catchingUp) return;
    catchingUp = true;
    try {
      for (const c of chats.filter((x) => x.titleDue)) {
        const first = c.messages.find((m) => m.role === "user")?.content || c.messages.find((m) => m.role === "assistant")?.content || "";
        const out = await side.run((signal) => this.autoTitle(c, first, signal)).catch(() => null);
        if (out === side.STOPPED) return;
        delete c.titleDue;
      }
      while (toLearn.length) {
        const { text, chat: from, reply } = toLearn[0];
        const changes = await side.run((signal) => memory.learnFrom(text, signal)).catch(() => []);
        if (changes === side.STOPPED) return;
        toLearn.shift();
        if (changes.length && from.messages.includes(reply)) {
          reply.memory = changes.map((c) => c.fact);
          emitChat(from);
        }
      }
      await this.compactChat(chat);
    } finally {
      catchingUp = false;
    }
  },

  /** Decides who approves an action, following the approval mode. */
  async decide(chat, message, step, request, signal) {
    const tool = toolMap.get(step.tool);
    const mode = settings.approvalMode;
    const ask = (reason) => this.askUser(chat, step, reason, signal);
    if (tool?.free) return { approved: true, decision: "Automatic" };
    if (hardDeny(step.tool, step.args)) return ask(`This command can change important parts of your ${DEVICE}.`);
    // In a project without a sandbox, only a path check stands between a command and the rest of the computer.
    if (chat.project && step.tool === "shell" && !sandboxKind())
      return ask(IS_MAC ? "This Mac can't sandbox commands, so I check each one with you." : "Install bubblewrap (bwrap) so commands in a project run sandboxed. Until then I check each one with you.");
    if (mode === "askAlways") return ask();
    // A model added from Hugging Face hasn't been tested with these tools, so in Full Auto
    // its actions still go through the safety check, as in Approve for Me.
    if (mode === "fullAuto" && !(message.model === "small" && backends.custom)) return { approved: true, decision: "Full Auto" };
    if (tool.kind !== "write") return { approved: true, decision: tool.kind === "read" ? "Read-only, safe" : "Safe" };

    step.status = "checking";
    emitChat(chat);
    // Auto 150M starts when it's first needed (see backends.startAll).
    if (backends.installed("guardian")) await backends.whenRunning("guardian");
    const history = message.steps.filter((x) => x !== step && x.status !== "denied").map((x) => ({ tool: x.tool, args: x.args, result: x.result }));
    const pDeny = await classify(step.tool, step.args, request, history);
    if (pDeny === null) return ask("Auto 150M isn't ready yet, so I need your OK.");
    step.pDeny = Math.round(pDeny * 1000) / 1000;
    if (pDeny < settings.guardianThreshold) return { approved: true, decision: "Auto 150M approved" };
    return ask(`Auto 150M wasn't sure this is safe (${Math.round(pDeny * 100)}% risky).`);
  },

  askUser(chat, step, reason, signal) {
    step.status = "approval";
    step.reason = reason;
    emitChat(chat);
    bus.emit("notify", { title: "M1 needs your OK", body: step.label, chatId: chat.id, kind: "approval" });
    return new Promise((resolve) => {
      const done = (ok) => {
        signal?.removeEventListener("abort", onAbort);
        resolve({ approved: ok, decision: ok ? "You approved" : "You said no" });
      };
      const onAbort = () => this.approve(step.id, false);
      signal?.addEventListener("abort", onAbort, { once: true });
      approvals.set(step.id, { resolve: done, chatId: chat.id });
    });
  },

  record(chat, step, ok) {
    const entry = {
      id: uid(),
      at: Date.now(),
      chatId: chat.id,
      tool: step.tool,
      label: step.label,
      decision: step.status === "denied" ? step.decision || "Denied" : step.decision,
      ok: step.status === "denied" ? null : ok,
      pDeny: step.pDeny,
    };
    activity = [entry, ...activity].slice(0, 500);
    persistActivity();
    bus.emit("activity", { entry });
  },

  clearActivity() {
    activity = [];
    persistActivity();
    bus.emit("activity.cleared");
  },

  /**
   * Auto-compaction: once a chat outgrows what the model reads, sums up the part that's hidden so
   * the model keeps its gist (buildWire puts the summary in the system prompt in place of those
   * messages). Runs after a reply while M1 is idle, and gives way the moment the user sends
   * something (see respond). Each run folds the newly hidden messages into the summary so far.
   * A chat close to its budget gets its summary just before the cut, so the cut turn has it.
   */
  async compactChat(chat) {
    if (compacting.has(chat.id) || running.size || !backends.running("small")) return;
    const budget = Math.min(settings.contextBudget, Math.floor(backends.contextTokens("small") / 2));
    // What the next turn will hide, worked out the way respond does, so the summary is ready for it.
    const system = systemFor(chat, toolsOn(chat) ? activeTools() : [], "");
    const now = buildWire(chat.messages, { system, budget, summary: chat.summary, shown: chat.summaryShown, keepFrom: chat.cut });
    let hidden = now.hidden;
    // Nearly full: sum up what the coming cut will hide now, so the turn that cuts has its summary
    // and the system prompt changes once, at the cut, instead of again on the turn after.
    if (!hidden && now.tokens > budget * 0.85) hidden = buildWire(chat.messages, { system, budget, summary: chat.summary, cut: true }).hidden;
    if (!hidden) return;
    const done = chat.summary ? chat.messages.findIndex((m) => m.id === chat.summary.through) + 1 : 0;
    if (done >= hidden) return;
    const through = chat.messages[hidden - 1].id;
    const text = transcript(chat.messages.slice(done, hidden));
    const controller = new AbortController();
    compacting.set(chat.id, controller);
    try {
      const notes = await complete({
        url: settings.smallURL,
        model: MODELS.small.id,
        temperature: 0.3,
        maxTokens: 700,
        signal: controller.signal,
        messages: [
          {
            role: "system",
            content:
              "You keep notes on a long conversation between a user and M1, their assistant, so M1 can carry on after the start of it scrolls away. Reply with the notes only: no lead-in, no headings, no offer or question at the end.",
          },
          {
            role: "user",
            content: `${chat.summary ? `Notes so far:\n${chat.summary.text}\n\n` : ""}More of the conversation:\n${text.slice(-24000)}\n\nWrite the notes again so they cover everything above, in under 200 words: what the user wants, facts and names they gave, what was decided or done (files, commands, results) and anything still open. Plain sentences, no heading.`,
          },
        ],
      });
      const clean = tidyNotes(notes ?? "");
      if (clean && this.chat(chat.id) && chat.messages.some((m) => m.id === through)) {
        chat.summary = { text: clean.slice(0, 2000), through, at: Date.now() };
        persist();
      }
    } finally {
      compacting.delete(chat.id);
    }
  },

  async autoTitle(chat, text, signal) {
    if (chat.named || !this.chat(chat.id)) return;
    const out = await complete({
      url: settings.smallURL,
      model: MODELS.small.id,
      temperature: 0.3,
      maxTokens: 400,
      signal,
      // A system prompt about "naming chats" can make a small model answer "ChatGPT", so it gets
      // one plain request with examples instead.
      messages: [
        {
          role: "user",
          content: `Write a short title (2 to 5 words) that says what this request is about. Use the topic, not a product or assistant name. Reply with the title only.\n\nExamples:\n"How do I boil an egg?" -> Boiling an egg\n"fix my python import error" -> Python import error\n\nRequest: """${text.slice(0, 600)}"""`,
        },
      ],
    });
    const title = out.split("\n")[0].replace(/^(title:)?["'#*\s]+|["'.*\s]+$/gi, "").slice(0, 60);
    if (title && !/[|`<>]/.test(title) && !chat.named && this.chat(chat.id)) {
      chat.title = title;
      emitChat(chat);
    }
  },

  emitChat,
  uid,
};
