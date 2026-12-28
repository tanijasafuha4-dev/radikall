import type { Env } from "./types";

const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const JA_ASR_PROMPT =
  "音声の日本語をそのまま正確に書き起こしてください。絶対に中国語など他言語に翻訳せず、聞こえた日本語のみを出力してください。（音楽）や無音などのト書き・説明も書かず、発話がない場合は何も出力しないでください。";

const googleModelCooldowns = new Map<string, number>();
let groqCooldownUntil = 0;

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function verifyPasscode(request: Request, env: Env): Response | null {
  const expected = env.SUBTITLE_PASSCODE?.trim() ?? "";
  if (expected === "") {
    return jsonError(503, "服务端未设置 SUBTITLE_PASSCODE");
  }
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  if (token === "" || !safeEqual(token, expected)) {
    return jsonError(401, "口令不正确");
  }
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function cleanAsrText(text: string): string {
  const cleaned = text.replace(/<thought>[\s\S]*?<\/thought>\s*/g, "").trim();
  return /^(?:[（(\[【](?:音楽|BGM|SE|効果音|拍手|笑い|無音|雑音|沈黙)[）)\]】]|無音|発話なし|音声なし)\.?$/i.test(cleaned)
    ? ""
    : cleaned;
}

async function readUpstreamError(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { message?: string; error?: { message?: string } };
    return body.message ?? body.error?.message ?? text.slice(0, 200);
  } catch {
    return text.slice(0, 200);
  }
}

type UpstreamAsrResult = { ok: true; text: string } | { ok: false; status: number; message: string };

const GOOGLE_TIMEOUT_MS = 12_000;
const GOOGLE_FALLBACK_TIMEOUT_MS = 10_000;
const GROQ_TIMEOUT_MS = 10_000;
const GLM_TIMEOUT_MS = 12_000;
/** 单次请求内 Google 串行降级的总耗时预算，避免多档连续超时把直播提前量打穿。 */
const GOOGLE_BUDGET_MS = 16_000;
const GLM_JA_PROMPT =
  "はい、こんばんは！今日もラジオをお聴きいただきありがとうございます。最近の出来事について、ゆっくりお話ししていきますね。";

async function transcribeViaGoogle(
  bytes: Uint8Array,
  mimeType: "audio/mp4" | "audio/wav",
  apiKey: string,
  env: Env,
  model: string,
  timeoutMs: number,
): Promise<UpstreamAsrResult> {
  const customBase = env.GOOGLE_ASR_BASE_URL?.trim().replace(/\/+$/, "") ?? "";
  try {
    if (customBase !== "") {
      const body = JSON.stringify({
        model,
        stream: false,
        temperature: 0,
        max_tokens: 512,
        reasoning_effort: "none",
        messages: [
          {
            role: "user",
            content: [
              { type: "input_audio", input_audio: { data: bytesToBase64(bytes), format: mimeType === "audio/wav" ? "wav" : "mp4" } },
              { type: "text", text: JA_ASR_PROMPT },
            ],
          },
        ],
      });
      const response = await fetch(`${customBase}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        return { ok: false, status: response.status, message: await readUpstreamError(response) };
      }
      const json = (await response.json()) as { choices?: { message?: { content?: string } }[] };
      return { ok: true, text: cleanAsrText(json.choices?.[0]?.message?.content ?? "") };
    }

    const thinkingConfig = /^gemini-[34]/i.test(model) ? { thinkingLevel: "minimal" } : { thinkingBudget: 0 };
    const body = JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { inline_data: { mime_type: mimeType, data: bytesToBase64(bytes) } },
            { text: JA_ASR_PROMPT },
          ],
        },
      ],
      generationConfig: { temperature: 0, maxOutputTokens: 512, thinkingConfig },
    });
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { ok: false, status: response.status, message: await readUpstreamError(response) };
    }
    const json = (await response.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return { ok: true, text: cleanAsrText((json.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("")) };
  } catch (error) {
    return { ok: false, status: 504, message: error instanceof Error ? error.message : String(error) };
  }
}

async function transcribeViaGlm(bytes: Uint8Array, mimeType: "audio/mp4" | "audio/wav", apiKey: string, env: Env): Promise<UpstreamAsrResult> {
  const model = env.GLM_ASR_MODEL?.trim() || "glm-asr-2512";
  const form = new FormData();
  form.append("file", new Blob([bytes as unknown as BlobPart], { type: mimeType }), mimeType === "audio/wav" ? "chunk.wav" : "chunk.m4a");
  form.append("model", model);
  form.append("stream", "false");
  form.append("prompt", GLM_JA_PROMPT);
  try {
    const response = await fetch("https://open.bigmodel.cn/api/paas/v4/audio/transcriptions", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(GLM_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { ok: false, status: response.status, message: await readUpstreamError(response) };
    }
    const json = (await response.json()) as { text?: string };
    return { ok: true, text: (json.text ?? "").trim() };
  } catch (error) {
    return { ok: false, status: 504, message: error instanceof Error ? error.message : String(error) };
  }
}

async function transcribeViaGroq(
  bytes: Uint8Array,
  mimeType: "audio/mp4" | "audio/wav",
  apiKey: string,
  env: Env,
  timeoutMs = GROQ_TIMEOUT_MS,
): Promise<UpstreamAsrResult> {
  const model = env.GROQ_ASR_MODEL?.trim() || "whisper-large-v3-turbo";
  const form = new FormData();
  form.append("file", new Blob([bytes as unknown as BlobPart], { type: mimeType }), mimeType === "audio/wav" ? "chunk.wav" : "chunk.m4a");
  form.append("model", model);
  form.append("language", "ja");
  form.append("temperature", "0");
  form.append("response_format", "json");
  try {
    const response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "user-agent": "Mozilla/5.0 (compatible; Radikall/1.0)",
      },
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { ok: false, status: response.status, message: await readUpstreamError(response) };
    }
    const json = (await response.json()) as { text?: string };
    return { ok: true, text: cleanAsrText(json.text ?? "") };
  } catch (error) {
    return { ok: false, status: 504, message: error instanceof Error ? error.message : String(error) };
  }
}

const shortModel = (model: string): string =>
  model.replace(/^gemini-/, "").replace(/-flash-lite$/, "-lite").replace(/-flash$/, "");

export function handleSubtitleModels(request: Request, env: Env): Response {
  const denied = verifyPasscode(request, env);
  if (denied != null) return denied;
  if (!(env.GOOGLE_API_KEY?.trim()) && !(env.GROQ_API_KEY?.trim()) && !(env.GLM_API_KEY?.trim())) {
    return jsonError(503, "服务端未配置 GOOGLE_API_KEY、GROQ_API_KEY 或 GLM_API_KEY");
  }
  return new Response(JSON.stringify({ object: "list", data: [{ id: "auto", object: "model" }] }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function handleSubtitleTranscriptions(request: Request, env: Env): Promise<Response> {
  const denied = verifyPasscode(request, env);
  if (denied != null) return denied;

  const googleKey = env.GOOGLE_API_KEY?.trim() ?? "";
  const groqKey = env.GROQ_API_KEY?.trim() ?? "";
  const glmKey = env.GLM_API_KEY?.trim() ?? "";
  if (googleKey === "" && groqKey === "" && glmKey === "") {
    return jsonError(503, "服务端未配置 GOOGLE_API_KEY、GROQ_API_KEY 或 GLM_API_KEY");
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return jsonError(400, "请求必须是 multipart/form-data");
  }
  const file = form.get("file");
  if (!(file instanceof Blob)) {
    return jsonError(400, "缺少音频文件 file");
  }
  if (file.size > MAX_AUDIO_BYTES) {
    return jsonError(413, "音频文件过大");
  }
  const name = "name" in file && typeof file.name === "string" ? file.name : "";
  const mimeType: "audio/mp4" | "audio/wav" = file.type.includes("wav") || name.endsWith(".wav") ? "audio/wav" : "audio/mp4";
  const bytes = new Uint8Array(await file.arrayBuffer());
  const prefer = new URL(request.url).searchParams.get("provider");

  const customModels = (env.GOOGLE_ASR_MODELS ?? "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  const rawModels = customModels.length > 0
    ? customModels
    : [
        env.GOOGLE_ASR_MODEL?.trim() || "gemini-3.5-flash-lite",
        env.GOOGLE_ASR_FALLBACK_MODEL?.trim() || "gemini-3.1-flash-lite",
        env.GOOGLE_ASR_FALLBACK_MODEL_2?.trim() || "gemini-3.6-flash",
        "gemini-3.5-flash",
      ];
  const googleTiers = rawModels
    .filter((model, idx, arr) => model !== "" && arr.indexOf(model) === idx)
    .map((model, idx) => ({ model, timeoutMs: idx === 0 ? GOOGLE_TIMEOUT_MS : GOOGLE_FALLBACK_TIMEOUT_MS }));

  const startedAt = Date.now();
  const colo = (request as Request & { cf?: { colo?: string } }).cf?.colo ?? "";
  const chain: string[] = [];
  let lastStatus = 502;
  let lastMessage = "转写服务暂时不可用";

  if (prefer !== "glm") {
    if (googleKey !== "") {
      let triedGoogle = 0;
      for (let i = 0; i < googleTiers.length; i++) {
        const { model, timeoutMs } = googleTiers[i];
        const isLastFallback = i === googleTiers.length - 1 && groqKey === "" && glmKey === "";
        if (!isLastFallback && Date.now() < (googleModelCooldowns.get(model) ?? 0)) {
          chain.push(`${shortModel(model)}:cool`);
          continue;
        }
        const elapsed = Date.now() - startedAt;
        if (triedGoogle > 0 && elapsed >= GOOGLE_BUDGET_MS) {
          chain.push("budget");
          break;
        }
        triedGoogle++;
        const budgetLeft = triedGoogle === 1 ? timeoutMs : Math.min(timeoutMs, Math.max(4_000, GOOGLE_BUDGET_MS - elapsed));
        const res = await transcribeViaGoogle(bytes, mimeType, googleKey, env, model, budgetLeft);
        if (res.ok) {
          return new Response(JSON.stringify({ text: res.text, provider: "google", model }), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          });
        }
        const cooldownMs = res.status === 404 ? 600_000 : res.status === 429 || res.status === 503 ? 60_000 : 15_000;
        googleModelCooldowns.set(model, Date.now() + cooldownMs);
        lastStatus = res.status;
        lastMessage = res.message;
        chain.push(`${shortModel(model)}:${res.status}`);
      }
    }

    if (groqKey !== "") {
      const groqModel = env.GROQ_ASR_MODEL?.trim() || "whisper-large-v3-turbo";
      if (Date.now() >= groqCooldownUntil || glmKey === "") {
        const groqTimeout = Math.min(GROQ_TIMEOUT_MS, Math.max(4_000, 20_000 - (Date.now() - startedAt)));
        const groq = await transcribeViaGroq(bytes, mimeType, groqKey, env, groqTimeout);
        if (groq.ok) {
          return new Response(JSON.stringify({ text: groq.text, provider: "groq", model: groqModel }), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          });
        }
        const cooldownMs = groq.status === 404 ? 600_000 : groq.status === 429 || groq.status === 503 ? 60_000 : 15_000;
        groqCooldownUntil = Date.now() + cooldownMs;
        lastStatus = groq.status;
        lastMessage = groq.message;
        const snippet = groq.message.replace(/\s+/g, " ").trim().slice(0, 32);
        chain.push(`Groq:${groq.status}${colo ? `@${colo}` : ""}${snippet && snippet !== "Forbidden" ? `(${snippet})` : ""}`);
      } else {
        chain.push("Groq:cool");
      }
    }

    if (glmKey === "") {
      return jsonError(lastStatus || 502, chain.length > 0 ? `${chain.join(" → ")} | ${lastMessage}` : lastMessage);
    }
  }

  if (mimeType !== "audio/wav") {
    const summary = chain.length > 0 ? chain.join(" → ") : "免费转写暂时不可用";
    return new Response(JSON.stringify({ error: { code: "need_wav_fallback", message: summary } }), {
      status: 422,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const fallback = await transcribeViaGlm(bytes, mimeType, glmKey, env);
  if (fallback.ok) {
    return new Response(JSON.stringify({ text: fallback.text, provider: "glm" }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return jsonError(fallback.status || 502, fallback.message);
}
