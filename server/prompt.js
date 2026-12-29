// Builds what Minico M2.1 actually sees: its own tools block and call format,
// tool results in tool turns, saved memory as a labeled block apart from the
// chat, and history packed newest-first into a budget. M1 writes the tools and
// earlier calls into the messages itself, byte for byte what the chat template
// writes from structured tools and tool_calls (so llama-server adds no grammar and
// M1 parses the calls itself); the template adds the "Reasoning effort" line.

import os from "node:os";
import { DEVICE, IS_MAC, PERSONALITIES, settings } from "./core.js";
import { memory } from "./memory.js";
import { pyJSON, signature } from "./tools.js";
import { uploads } from "./uploads.js";

/** Telling the model it's on Linux keeps its shell commands right for this computer. */
const MACHINE = IS_MAC ? "Mac" : "Linux computer";

const HOME = os.homedir();
const tilde = (f) => (f.startsWith(HOME) ? "~" + f.slice(HOME.length) : f);
// The prompt's start should stay the same from turn to turn so the model can reuse its cache of
// it: the system prompt carries only the date (it changes once a day), and each user message
// carries the time it was sent (which never changes once it's sent).
const today = () => new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
const sameDay = (a, b) => a.toDateString() === b.toDateString();
function sentAt(at) {
  const d = new Date(at);
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return sameDay(d, new Date()) ? `at ${time}` : `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })} at ${time}`;
}

/** A tool call in Minico M2.1's own format (its template's render_tool_calls). */
export const toolCall = (name, args) =>
  `<tool_call>\n<function=${name}>\n${Object.entries(args ?? {})
    .map(([k, v]) => `<parameter=${k}>\n${typeof v === "string" ? v : pyJSON(v)}\n</parameter>\n`)
    .join("")}</function>\n</tool_call>`;

function persona() {
  const name = settings.userName ? ` The user's name is ${settings.userName}.` : "";
  return `${PERSONALITIES[settings.personality] ?? ""}${name}`.trim();
}

/** The tools block exactly as Minico M2.1's chat template writes it after the system text. */
const toolsBlock = (tools) => `<tools>\n${tools.map(signature).join("\n")}\n</tools>`;

const TOOL_RULES = (device) =>
  `Call one function at a time, then wait for its result. Answer chat, math, writing, code and knowledge questions yourself; call a function only when the request needs the ${device}, files, the web or memory. Questions about this conversation need no function. After a result, answer as soon as you know enough. When the user asks you to remember something, save it with remember as a fact about them ("remember that I made you" → "Made M1."). Also use remember when they tell you a lasting fact about themself, and forget when they ask you to forget something.`;

export function systemPrompt({ tools, query, project }) {
  // The time is on each user message (see userWire), so the system prompt stays put all day.
  // The template puts its tools block after the system text, so M1's comes last here and the
  // prompt reads the way the model was trained on (M1 parses the calls itself).
  const system = [
    // Named outright, twice: the brain was trained to call itself Minico M2.1, and with the name and
    // the maker in one phrase it sometimes answered "I'm Mincoffical" (2 in 9 in testing; 0 like this).
    `You are M1, a private assistant running locally on the user's ${MACHINE}. Your name is M1; you were made by Mincoffical.${memory.aboutYou()} ${persona()}`.trim(),
    "Use Markdown when it helps: headings, lists, tables, fenced code blocks with a language, and $...$ or $$...$$ for math.",
    project
      ? `Today is ${today()}; each user message ends with the time it was sent. Project folder: ${tilde(project)}. You can only read, write and run commands inside this folder; relative paths start there.`
      : `Today is ${today()}; each user message ends with the time it was sent. Workspace: ${tilde(settings.workspace)}`,
    memory.promptBlock(query),
    tools.length ? TOOL_RULES(DEVICE) : "",
  ]
    .filter(Boolean)
    .join("\n");
  return tools.length ? `${system}\n\n${toolsBlock(tools)}` : system;
}

// ---- History packing ----

/** Roughly how many tokens text takes: about 4 characters each for English and code. */
const estimate = (content) => Math.ceil(String(content ?? "").length / 4);
const cost = (wire) => wire.reduce((n, w) => n + estimate(w.content) + estimate(w.reasoning_content), 0);

const DONE = ["done", "error", "denied"];
/** The newest steps of an answer stay whole for as long as anything else can shrink. */
const KEEP_WHOLE = 3;

function userWire(message, { latest, stamp = true }) {
  let text = message.content ?? "";
  for (const a of message.attachments ?? []) {
    if (a.kind === "text") {
      const body = uploads.text(a.id);
      const cap = latest ? 8000 : 600;
      text += `\n\n[File: ${a.name}]\n${body.length > cap ? body.slice(0, cap) + "\n…(cut)" : body}`;
    } else {
      text += `\n[file: ${a.name}]`;
    }
  }
  if (stamp && message.at) text += `\n\n[Sent ${sentAt(message.at)}]`;
  return text;
}

const short = (text, n) => (text.length <= n ? text : text.slice(0, n) + "…");
const resultOf = (step) => (step.status === "denied" ? "The user said no to this action. Don't retry it; tell the user." : String(step.result ?? ""));

/** One line for a step that was folded away to save room. */
function stepLine(step) {
  const args = Object.entries(step.args ?? {})
    .map(([k, v]) => `${k}=${short(JSON.stringify(v), 60)}`)
    .join(", ");
  const first = resultOf(step).trim().split("\n")[0] ?? "";
  return `- ${step.tool}(${args}): ${step.status}${first ? `, ${short(first, 100)}` : ""}`;
}

/**
 * Each step goes back as the model wrote it: its note and call, then the result in a tool turn.
 * Steps of the turn being answered keep their thinking, as the template does (older turns drop it).
 * The call follows the note directly, as the template writes it and the model writes it.
 * `shrink` maps a step to 1 (no thinking, result cut short) or 2 (folded into one line).
 */
function assistantWire(message, { latest, shrink }) {
  const out = [];
  const folded = [];
  for (const step of message.steps ?? []) {
    if (!DONE.includes(step.status)) continue;
    const level = shrink?.get(step) ?? 0;
    if (level === 2) {
      folded.push(stepLine(step));
      continue;
    }
    if (folded.length) out.push({ role: "assistant", content: `Earlier steps, shortened to save room:\n${folded.splice(0).join("\n")}` });
    out.push({
      role: "assistant",
      content: `${step.note ?? ""}${toolCall(step.tool, step.args)}`,
      ...(latest && level === 0 && step.thought && { reasoning_content: step.thought }),
    });
    const result = resultOf(step);
    out.push({ role: "tool", content: latest && level === 0 ? result : short(result, 240) });
  }
  if (folded.length) out.push({ role: "assistant", content: `Earlier steps, shortened to save room:\n${folded.join("\n")}` });
  if (message.content?.trim()) out.push({ role: "assistant", content: message.content });
  return out;
}

/** How far each step of the turn being answered was shrunk last time (see fitTurn). */
const shrunk = new WeakMap(); // step -> 1 | 2

/**
 * The turn being answered (the newest user message and everything after it), made to fit `room`
 * tokens. It goes in whole while it fits. A long run of steps shrinks oldest first: their thinking
 * and long results go, then they fold into one line each. Only then do the newest steps and the
 * user's attached files shrink. So a turn can't outgrow the context however many steps it takes.
 * A step stays as shrunk as it was the step before, and when more has to shrink it goes HEADROOM
 * further than needed: each change near the turn's start makes the model read the rest again, so
 * this way it happens every few steps instead of on every one.
 */
function fitTurn(turn, room) {
  const [user, ...replies] = turn;
  const steps = replies.flatMap((m) => (m.steps ?? []).filter((s) => DONE.includes(s.status)));
  const older = steps.slice(0, Math.max(0, steps.length - KEEP_WHOLE));
  const shrink = new Map(older.filter((s) => shrunk.has(s)).map((s) => [s, shrunk.get(s)]));
  let smallFiles = false;
  const build = () => [
    ...(user ? [{ role: "user", content: userWire(user, { latest: !smallFiles }) }] : []),
    ...replies.flatMap((m) => (m.role === "user" ? [{ role: "user", content: userWire(m, { latest: true }) }] : assistantWire(m, { latest: true, shrink }))),
  ];
  let wire = build();
  const done = () => {
    for (const [step, level] of shrink) shrunk.set(step, level);
    return { wire, compacted: shrink.size > 0 || smallFiles };
  };
  if (cost(wire) <= room) return done();
  const target = room - Math.floor(room * HEADROOM);
  for (const level of [1, 2]) {
    for (const step of older) {
      if (cost(wire) <= target) return done();
      if ((shrink.get(step) ?? 0) >= level) continue;
      shrink.set(step, level);
      wire = build();
    }
  }
  for (const step of steps.slice(older.length)) {
    if (cost(wire) <= room) break;
    shrink.set(step, 1);
    wire = build();
  }
  if (cost(wire) > room && user?.attachments?.length) {
    smallFiles = true;
    wire = build();
  }
  return done();
}

/**
 * Packs a chat into the token budget. The turn being answered always goes in (see fitTurn); older
 * messages fill what's left, newest first. What doesn't fit is hidden, and a summary of it (made
 * by compactChat in agent.js while M1 is idle) stands in for it. The result is the messages for
 * the model; `hidden` on it says how many of the chat's messages didn't go in, `keepFrom` is the
 * first one that did and `summaryShown` the summary it used (pass both back next time), and
 * `tokens` is about how big it is. `cut: true` packs it as if older messages had to be hidden now.
 */
/** When older messages have to be hidden, this much of the room is left free, so the next few
 * turns fit without hiding more. Each new cut changes the prompt's start, which costs a full
 * read of the prompt; leaving room makes cuts rare. */
const HEADROOM = 0.25;

export function buildWire(messages, { system, budget = settings.contextBudget, summary = null, shown, keepFrom = null, cut = false }) {
  let at = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") { at = i; break; }
  if (at < 0) at = 0;
  // Room is kept for the note about hidden messages and the summary, so adding them can't push
  // the prompt past the budget.
  const summaryCost = 60 + Math.max(summary ? estimate(summary.text) : 0, shown ? estimate(shown.text) : 0);
  const { wire: current } = fitTurn(messages.slice(at), budget - estimate(system) - summaryCost);
  const used = estimate(system) + summaryCost + cost(current);
  const older = (m) => (m.role === "user" ? [{ role: "user", content: userWire(m, { latest: false }) }] : assistantWire(m, { latest: false }));
  // The first message shown last time (keepFrom) stays first while everything after it fits, so
  // the prompt starts the same way and the model's cache of it holds. Otherwise the older messages
  // fill the room newest first, and if some have to be hidden anyway, only down to HEADROOM.
  let from = at;
  const keep = keepFrom ? messages.findIndex((m) => m.id === keepFrom) : -1;
  if (keep > 0 && keep < at && messages[keep].role === "user") {
    const c = messages.slice(keep, at).reduce((n, m) => n + cost(older(m)), 0);
    if (used + c <= budget) from = keep;
  }
  if (from === at) {
    const fill = (limit) => {
      let u = used;
      let f = at;
      for (let i = at - 1; i >= 0; i--) {
        u += cost(older(messages[i]));
        if (u > limit) break;
        f = i;
      }
      return f;
    };
    from = fill(budget);
    if (from > 0 || cut) from = fill(budget - Math.floor(budget * HEADROOM));
  }
  // The kept history starts with a user message, or the model reads a reply without its question.
  while (from < at && messages[from].role !== "user") from++;
  const chunks = messages.slice(from, at).flatMap(older);
  // A newer summary takes over when the hidden part grows, not before: swapping it in on another
  // turn would change the system prompt and make the model read the whole chat again.
  const use = from === keep && shown && messages.some((m) => m.id === shown.through) ? shown : summary;
  if (from > 0) {
    // How far the summary reaches: it's only used while it covers messages that are still there.
    const through = use ? messages.findIndex((m) => m.id === use.through) : -1;
    let note;
    if (through >= 0) {
      note = `\nThe start of this chat is hidden to save room. What it said, in short:\n${use.text}`;
      if (through < from - 1) note += "\nA few messages after that are hidden too. If the user refers to something you can't see, ask them about it.";
    } else {
      // Without this the model takes the first message it can see for the start of the chat.
      note = "\nThe start of this chat is hidden to save room. If the user refers to something you can't see, ask them about it.";
    }
    // The note belongs to M1's text, before the tools block the template would put last.
    const tools = system.indexOf("\n\n<tools>\n");
    system = tools >= 0 ? system.slice(0, tools) + note + system.slice(tools) : system + note;
  }
  const wire = [{ role: "system", content: system }, ...mergeSameRole([...chunks, ...current])];
  // keepFrom and summaryShown: pass them back next time (see above).
  return Object.assign(wire, {
    hidden: from,
    keepFrom: from > 0 && from < messages.length ? messages[from].id : null,
    summaryShown: from > 0 ? (use ?? null) : null,
    tokens: cost(wire),
  });
}

/** A plain transcript of messages for writing a summary: what was said, and one line per step. */
export function transcript(messages) {
  return messages
    .map((m) => {
      if (m.role === "user") return `User: ${userWire(m, { latest: false, stamp: false })}`;
      const steps = (m.steps ?? []).filter((s) => DONE.includes(s.status)).map(stepLine);
      return [...steps, m.content?.trim() ? `M1: ${m.content.trim()}` : ""].filter(Boolean).join("\n");
    })
    .filter(Boolean)
    .join("\n\n");
}

/** Joins back-to-back turns of the same role, except tool results, which stay one per call. */
function mergeSameRole(messages) {
  const out = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    // Steps that carry their own thinking stay apart, so each keeps its own.
    if (last && last.role === m.role && m.role !== "tool" && !last.reasoning_content && !m.reasoning_content) last.content = `${last.content}\n\n${m.content}`;
    else out.push({ ...m });
  }
  return out;
}
