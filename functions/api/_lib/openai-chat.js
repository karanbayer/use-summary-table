// Minimal Anthropic-Messages <-> OpenAI-Chat-Completions translator for
// non-Anthropic EU models routed through Bayer's AI Gateway (/chat/completions),
// e.g. microsoft-foundry-eu/gpt-6-sol-2 or future google-vertex-eu/gemini-4-neon.
//
// Always calls /chat/completions with stream:false (fast on 30+ page labels,
// zero chunk-reassembly drift, and returns exact usage.costInUSD). Callers in
// HTTP relays wrap this call in SSE keepalives so proxies never idle-timeout.
//
// Duplicated across worker/src/openai-chat.js, server/lib/openai-chat.mjs,
// and functions/api/_lib/openai-chat.js (no shared bundler). Keep in sync.

export const ALLOWED_MODELS = new Set([
  "anthropic/claude-sonnet-5",
  "anthropic/claude-opus-5",
  "microsoft-foundry-eu/gpt-6-sol-2"
]);

const PROVIDER_MODEL_RE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*$/i;
const DEFAULT_MAX_COMPLETION_TOKENS = 16384;
const REASONING_TOKEN_HEADROOM = 8192;
const MAX_COMPLETION_TOKENS_CAP = 32768;

export function isValidProviderModel(model) {
  return typeof model === "string" && PROVIDER_MODEL_RE.test(model.trim());
}

/**
 * Checks whether `model` is allowed for this server: either in the built-in
 * ALLOWED_MODELS set or explicitly configured by the operator via env vars
 * (UST_EXTRACT_MODEL, QC_MODEL, UST_REMEDIATE_MODEL, or comma-separated ALLOWED_MODELS).
 */
export function isAllowedModel(model, env = null) {
  if (typeof model !== "string") return false;
  const trimmed = model.trim();
  if (!trimmed) return false;
  if (ALLOWED_MODELS.has(trimmed)) return true;
  if (!env || !isValidProviderModel(trimmed)) return false;

  const configured = [
    env.UST_EXTRACT_MODEL,
    env.QC_MODEL,
    env.UST_REMEDIATE_MODEL,
    ...(typeof env.ALLOWED_MODELS === "string" ? env.ALLOWED_MODELS.split(",") : [])
  ]
    .map(v => String(v || "").trim())
    .filter(Boolean);

  return configured.includes(trimmed);
}

/**
 * Non-Anthropic provider-prefixed models (e.g. microsoft-foundry-eu/*,
 * google-vertex-eu/*, openai/*) use the AI Gateway's OpenAI /chat/completions
 * endpoint; anthropic/* models use /v1/messages.
 */
export function isOpenAiModel(model) {
  if (typeof model !== "string") return false;
  const trimmed = model.trim();
  return trimmed.includes("/") && !trimmed.startsWith("anthropic/");
}

function resolveConfiguredModel(env, envKey, fallback) {
  const configured = String(env?.[envKey] || "").trim();
  if (!configured) return fallback;
  if (isValidProviderModel(configured)) return configured;
  console.error(
    `[openai-chat] Ignoring invalid ${envKey}="${configured}" (expected "provider/model"); falling back to "${fallback}"`
  );
  return fallback;
}

export function resolveExtractModel(env, fallback = "anthropic/claude-sonnet-5") {
  return resolveConfiguredModel(env, "UST_EXTRACT_MODEL", fallback);
}

export function resolveQcModel(env, fallback = "anthropic/claude-sonnet-5") {
  return resolveConfiguredModel(env, "QC_MODEL", fallback);
}

export function resolveRemediateModel(env, fallback = "anthropic/claude-opus-5") {
  return resolveConfiguredModel(env, "UST_REMEDIATE_MODEL", fallback);
}

function flattenTextBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : String(content);
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
    } else if (block && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block && block.type === "tool_result") {
      const inner = typeof block.content === "string"
        ? block.content
        : JSON.stringify(block.content ?? "");
      if (inner) parts.push(inner);
    }
  }
  return parts.join("\n\n");
}

/**
 * Converts an Anthropic /v1/messages request body into an OpenAI
 * /chat/completions request body (stream: false). Strips Anthropic-only fields
 * like cache_control and reserves reasoning-token headroom for thinking models.
 */
export function toOpenAiChatPayload(anthropicBody) {
  if (!anthropicBody || typeof anthropicBody !== "object") {
    throw new Error("Anthropic request body must be a JSON object");
  }
  const messages = [];
  const systemText = flattenTextBlocks(anthropicBody.system);
  if (systemText) {
    messages.push({ role: "system", content: systemText });
  }
  for (const msg of anthropicBody.messages || []) {
    if (!msg || !msg.role) continue;
    const role = msg.role === "assistant" ? "assistant" : "user";
    const text = flattenTextBlocks(msg.content);
    if (text) messages.push({ role, content: text });
  }

  const reqMax = Number(anthropicBody.max_tokens);
  const maxCompletionTokens = Number.isFinite(reqMax) && reqMax > 0
    ? Math.min(Math.max(Math.round(reqMax) + REASONING_TOKEN_HEADROOM, DEFAULT_MAX_COMPLETION_TOKENS), MAX_COMPLETION_TOKENS_CAP)
    : DEFAULT_MAX_COMPLETION_TOKENS;

  const payload = {
    model: String(anthropicBody.model || "").trim(),
    messages,
    max_completion_tokens: maxCompletionTokens,
    stream: false
  };

  if (Array.isArray(anthropicBody.tools) && anthropicBody.tools.length) {
    payload.tools = anthropicBody.tools.map(t => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description || "",
        parameters: t.input_schema || { type: "object", properties: {} }
      }
    }));
  }

  const tc = anthropicBody.tool_choice;
  if (tc && typeof tc === "object" && tc.type === "tool" && tc.name) {
    payload.tool_choice = { type: "function", function: { name: tc.name } };
  } else if (tc === "auto" || (tc && tc.type === "auto")) {
    payload.tool_choice = "auto";
  }

  return payload;
}

/**
 * Converts an OpenAI /chat/completions JSON response back into an Anthropic
 * message-shaped object ({ stop_reason, content, usage }). Validates JSON in
 * tool_call arguments so truncated/malformed replies trigger retry.
 */
export function fromOpenAiChatResponse(data) {
  const choice = data?.choices?.[0];
  if (!choice || !choice.message) {
    throw new Error("OpenAI Chat Completions response missing choices[0].message");
  }
  const msg = choice.message;
  const content = [];

  if (typeof msg.content === "string" && msg.content.trim()) {
    content.push({ type: "text", text: msg.content });
  }

  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i];
    const fn = tc?.function || {};
    const name = fn.name;
    if (!name) continue;
    let input = {};
    if (typeof fn.arguments === "string" && fn.arguments.trim()) {
      try {
        input = JSON.parse(fn.arguments);
      } catch (err) {
        throw new Error(`OpenAI tool_call returned incomplete JSON (${name}): ${err.message}`);
      }
    } else if (fn.arguments && typeof fn.arguments === "object") {
      input = fn.arguments;
    }
    content.push({
      type: "tool_use",
      id: tc.id || `toolu_${i + 1}`,
      name,
      input
    });
  }

  const finish = choice.finish_reason;
  const rawUsage = data.usage || {};
  const reasoningTokens = rawUsage.completion_tokens_details?.reasoning_tokens;

  if (finish === "length" && toolCalls.length === 0) {
    const reasonNote = typeof reasoningTokens === "number" ? ` (reasoning_tokens=${reasoningTokens})` : "";
    throw new Error(`Model hit max_completion_tokens before emitting tool_calls${reasonNote}`);
  }

  const stop_reason = finish === "length"
    ? "max_tokens"
    : (toolCalls.length ? "tool_use" : "end_turn");

  const inputTokens = Number(rawUsage.prompt_tokens) || 0;
  const outputTokens = Number(rawUsage.completion_tokens) || 0;
  const usage = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    inputTokens,
    outputTokens
  };
  if (typeof rawUsage.costInUSD === "number" && Number.isFinite(rawUsage.costInUSD)) {
    usage.costInUSD = rawUsage.costInUSD;
  }
  if (typeof reasoningTokens === "number" && Number.isFinite(reasoningTokens)) {
    usage.reasoningTokens = reasoningTokens;
  }

  return { stop_reason, content, usage };
}

/**
 * Sends a translated OpenAI Chat Completions request to Bayer AI Gateway and
 * returns an Anthropic-shaped message object.
 */
export async function callOpenAiChat({ chatUrl, accessToken, anthropicBody, signal }) {
  const payload = toOpenAiChatPayload(anthropicBody);
  const response = await fetch(chatUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${accessToken}`
    },
    body: JSON.stringify(payload),
    signal
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    let detail = "";
    try { detail = JSON.parse(errText)?.error?.message || ""; } catch (_) { /* not JSON */ }
    const err = new Error(`AI Gateway request failed (${response.status})${detail ? `: ${detail}` : ""}`);
    err.status = response.status;
    err.bodyText = errText;
    throw err;
  }

  const data = await response.json();
  return fromOpenAiChatResponse(data);
}
