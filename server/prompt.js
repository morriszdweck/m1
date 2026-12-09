// Builds what Nanbeige actually sees: its own tools block and call format,
// tool results in tool turns, saved memory as a labeled block apart from the
// chat, and history packed newest-first into a budget.

import os from "node:os";
import { DEVICE, IS_MAC, PERSONALITIES, settings } from "./core.js";
import { memory } from "./memory.js";
import { pyJSON, signature } from "./tools.js";
import { uploads } from "./uploads.js";

/** Telling the model it's on Linux keeps its shell commands right for this computer. */
const MACHINE = IS_MAC ? "Mac" : "Linux computer";

const HOME = os.homedir();
const tilde = (f) => (f.startsWith(HOME) ? "~" + f.slice(HOME.length) : f);
const now = () =>
  new Date().toLocaleString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

/** A tool call in Nanbeige's own format (its template's "xml" one, which its card recommends). */
export const toolCall = (name, args) =>
  `<tool_call>\n<function=${name}>\n${Object.entries(args ?? {})
    .map(([k, v]) => `<parameter=${k}>\n${typeof v === "string" ? v : pyJSON(v)}\n</parameter>\n`)
    .join("")}</function>\n</tool_call>`;

function persona() {
  const name = settings.userName ? ` The user's name is ${settings.userName}.` : "";
  return `${PERSONALITIES[settings.personality] ?? ""}${name}`.trim();
}

/** The tools block exactly as Nanbeige's chat template writes it after the system message. */
function toolsBlock(tools) {
  return [
    "# Tools",
    "",
    "You may call one or more functions to assist with the user query.",
    "",
    "You are provided with function signatures within <tools></tools> XML tags:",
    "<tools>",
    ...tools.map(signature),
    "</tools>",
    "",
    "For each function call, output the function name and arguments within the following XML format:",
    "<tool_call>",
    "<function=example_function_name>",
    "<parameter=example_parameter_1>",
    "value_1",
    "</parameter>",
    "<parameter=example_parameter_2>",
    "This is the value for the second parameter",
    "that can span",
    "multiple lines",
    "</parameter>",
    "</function>",
    "</tool_call>",
  ].join("\n");
}

const TOOL_RULES = (device) =>
  `Call one function at a time, then wait for its result. Answer chat, math, writing, code and knowledge questions yourself; call a function only when the request needs the ${device}, files, the web or memory. Questions about this conversation need no function. After a result, answer as soon as you know enough. When the user asks you to remember something, save it with remember as a fact about them ("remember that I made you" → "Made M1."). Also use remember when they tell you a lasting fact about themself, and forget when they ask you to forget something.`;

export function systemPrompt({ tools, query, project }) {
  // Nanbeige's template puts its tools block after the system message, so M1's comes last here
  // and the prompt reads the way the model was trained on (M1 parses the calls itself).
  const system = [
    // Named outright: without it Nanbeige guesses a maker (it said Anthropic in testing).
    `You are M1, a private assistant made by Mincoffical, running locally on the user's ${MACHINE}.${memory.aboutYou()} ${persona()}`.trim(),
    "Use Markdown when it helps: headings, lists, tables, fenced code blocks with a language, and $...$ or $$...$$ for math.",
    project
      ? `Now: ${now()}. Project folder: ${tilde(project)}. You can only read, write and run commands inside this folder; relative paths start there.`
      : `Now: ${now()}. Workspace: ${tilde(settings.workspace)}`,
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

function userWire(message, { latest }) {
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
 * Each step goes back as the model wrote it: its call, then the result in a tool turn. Steps of
 * the turn being answered keep their thinking, as Nanbeige's template does (older turns drop it).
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
      content: `${step.note ? step.note + "\n\n" : ""}${toolCall(step.tool, step.args)}`,
      ...(latest && level === 0 && step.thought && { reasoning_content: step.thought }),
    });
    const result = resultOf(step);
    out.push({ role: "tool", content: latest && level === 0 ? result : short(result, 240) });
  }
  if (folded.length) out.push({ role: "assistant", content: `Earlier steps, shortened to save room:\n${folded.join("\n")}` });
  if (message.content?.trim()) out.push({ role: "assistant", content: message.content });
  return out;
}

/**
 * The turn being answered (the newest user message and everything after it), made to fit `room`
 * tokens. It goes in whole while it fits. A long run of steps shrinks oldest first: their thinking
 * and long results go, then they fold into one line each. Only then do the newest steps and the
 * user's attached files shrink. So a turn can't outgrow the context however many steps it takes.
 */
function fitTurn(turn, room) {
  const [user, ...replies] = turn;
  const steps = replies.flatMap((m) => (m.steps ?? []).filter((s) => DONE.includes(s.status)));
  const shrink = new Map();
  let smallFiles = false;
  const build = () => [
    ...(user ? [{ role: "user", content: userWire(user, { latest: !smallFiles }) }] : []),
    ...replies.flatMap((m) => (m.role === "user" ? [{ role: "user", content: userWire(m, { latest: true }) }] : assistantWire(m, { latest: true, shrink }))),
  ];
  let wire = build();
  const older = steps.slice(0, Math.max(0, steps.length - KEEP_WHOLE));
  for (const level of [1, 2]) {
    for (const step of older) {
      if (cost(wire) <= room) return { wire, compacted: shrink.size > 0 };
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
  return { wire, compacted: shrink.size > 0 || smallFiles };
}

/**
 * Packs a chat into the token budget. The turn being answered always goes in (see fitTurn); older
 * messages fill what's left, newest first. What doesn't fit is hidden, and a summary of it (made
 * by compactChat in agent.js while M1 is idle) stands in for it. The result is the messages for
 * the model; `hidden` on it says how many of the chat's messages didn't go in.
 */
export function buildWire(messages, { system, budget = settings.contextBudget, summary = null }) {
  let at = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") { at = i; break; }
  if (at < 0) at = 0;
  // Room is kept for the note about hidden messages and the summary, so adding them can't push
  // the prompt past the budget.
  const summaryCost = 60 + (summary ? estimate(summary.text) : 0);
  const { wire: current } = fitTurn(messages.slice(at), budget - estimate(system) - summaryCost);
  let used = estimate(system) + summaryCost + cost(current);
  const chunks = [];
  let from = at;
  for (let i = at - 1; i >= 0; i--) {
    const m = messages[i];
    const wire = m.role === "user" ? [{ role: "user", content: userWire(m, { latest: false }) }] : assistantWire(m, { latest: false });
    const c = cost(wire);
    if (used + c > budget) break;
    used += c;
    chunks.unshift(...wire);
    from = i;
  }
  // The kept history starts with a user message, or the model reads a reply without its question.
  while (from < at && messages[from].role !== "user") {
    chunks.splice(0, assistantWire(messages[from], { latest: false }).length);
    from++;
  }
  if (from > 0) {
    // How far the summary reaches: it's only used while it covers messages that are still there.
    const through = summary ? messages.findIndex((m) => m.id === summary.through) : -1;
    if (through >= 0) {
      system += `\nThe start of this chat is hidden to save room. What it said, in short:\n${summary.text}`;
      if (through < from - 1) system += "\nA few messages after that are hidden too. If the user refers to something you can't see, ask them about it.";
    } else {
      // Without this the model takes the first message it can see for the start of the chat.
      system += "\nThe start of this chat is hidden to save room. If the user refers to something you can't see, ask them about it.";
    }
  }
  const wire = [{ role: "system", content: system }, ...mergeSameRole([...chunks, ...current])];
  return Object.assign(wire, { hidden: from });
}

/** A plain transcript of messages for writing a summary: what was said, and one line per step. */
export function transcript(messages) {
  return messages
    .map((m) => {
      if (m.role === "user") return `User: ${userWire(m, { latest: false })}`;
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
