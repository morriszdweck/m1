// Streaming client for the local llama.cpp server (OpenAI-compatible API).
// The server runs with --reasoning-format none, so the brain's <think> block
// arrives inside the content and M1 splits it out itself (see think.js).

import { isLocal } from "./core.js";
import { backends } from "./backends.js";
import { splitThink } from "./think.js";

/** Sampling from Minico M2.1's card (temperature 0.6 comes from Creativity's default). */
const SAMPLING = { top_p: 0.95, top_k: 0, min_p: 0.05 };

async function post(url, body, signal) {
  let res;
  try {
    res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, signal, body: JSON.stringify(body) });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error("The model isn't answering. It may still be starting; try again in a moment.");
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let message = text;
    try {
      message = JSON.parse(text).error?.message ?? text;
    } catch {}
    // The agent shrinks the prompt and tries again when it sees this code (see agent.js).
    if (/context|exceed/i.test(message)) throw Object.assign(new Error("This chat got too long for the model. Start a new chat."), { code: "context" });
    throw new Error(`The model returned an error (HTTP ${res.status}). ${message}`.slice(0, 400));
  }
  return res;
}

/** The server-sent events of a streamed reply, parsed. */
async function* events(res) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        yield JSON.parse(data);
      } catch {}
    }
  }
}

/**
 * Streams a chat completion. Yields {content}, then {usage} and {timings} when the server reports
 * them. effort is Low, Medium or High, the levels in Minico M2.1's chat template. think: false
 * answers without thinking (quick jobs, and a step that thought itself out of room).
 */
export async function* stream({ url, model, messages, temperature = 0.6, maxTokens = 1024, stop, effort = "medium", think = true, signal }) {
  if (!isLocal(url)) throw new Error("Refusing a model address that isn't on this computer.");
  if (!think && !backends.custom) return yield* answerNow({ url, messages, temperature, maxTokens, stop, effort, signal });
  // A model from Hugging Face gets the usual switches; most templates read one or the other.
  const kwargs = backends.custom ? (think ? { enable_thinking: true, reasoning_effort: effort } : { enable_thinking: false }) : { reasoning_effort: effort };
  const res = await post(
    `${url}/chat/completions`,
    {
      model,
      messages,
      temperature,
      ...SAMPLING,
      max_tokens: maxTokens,
      stop,
      stream: true,
      stream_options: { include_usage: true },
      cache_prompt: true,
      chat_template_kwargs: kwargs,
    },
    signal,
  );
  for await (const event of events(res)) {
    const delta = event.choices?.[0]?.delta;
    if (delta?.reasoning_content) yield { reasoning: delta.reasoning_content };
    if (delta?.content) yield { content: delta.content };
    if (event.usage) yield { usage: event.usage };
    if (event.timings) yield { timings: event.timings };
  }
}

/**
 * Minico M2.1 has no thinking-off switch: its template always opens <think>, and llama-server's
 * enable_thinking: false still thinks. So M1 has the server write the prompt with the template,
 * closes the thought itself (<think></think>, the way the template writes earlier turns), and asks
 * for the rest as a plain completion. The reply is all answer.
 */
async function* answerNow({ url, messages, temperature, maxTokens, stop, effort, signal }) {
  const root = url.replace(/\/v1\/?$/, "");
  // The same effort line as the steps before it, so a retry reuses the model's cache of the prompt.
  const rendered = await (await post(`${root}/apply-template`, { messages, chat_template_kwargs: { reasoning_effort: effort } }, signal)).json();
  if (typeof rendered.prompt !== "string") throw new Error("The model didn't return its prompt.");
  const prompt = rendered.prompt.replace(/<think>\s*$/, "<think></think>");
  const res = await post(
    `${root}/completion`,
    { prompt, temperature, ...SAMPLING, n_predict: maxTokens, stop, stream: true, cache_prompt: true },
    signal,
  );
  for await (const event of events(res)) {
    if (event.content) yield { content: event.content };
    if (event.timings) yield { timings: event.timings };
    if (event.stop) return;
  }
}

/** Collects a whole completion as text, without the thinking. Small jobs don't think. */
export async function complete(options) {
  let text = "";
  // A plain system line keeps quick jobs in M1's voice when the caller gives none.
  const messages = options.messages[0]?.role === "system" ? options.messages : [{ role: "system", content: "You are M1, a private assistant." }, ...options.messages];
  for await (const part of stream({ think: false, ...options, messages })) if (part.content) text += part.content;
  return splitThink(text).rest.trim();
}
