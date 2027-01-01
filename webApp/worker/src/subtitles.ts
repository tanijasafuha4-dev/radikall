import type { Env } from "./types";

const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const JA_ASR_PROMPT = [
  "音声の日本語をそのまま正確に書き起こしてください。",
  "ルール：",
  "1. 絶対に中国語など他言語に翻訳せず、聞こえた日本語のみを出力する。",
  "2. 自然で標準的な現代日本語の漢字・送り仮名を用い、同音異義語や当て字の誤変換（例：「著しい」を「一じるしい」と書くなど）を避け、文脈に合う正しい表記にする。",
  "3. 句読点（、。）を適切に補う。",
  "4. （音楽）や無音などのト書き・説明・タグは書かず、発話がない場合は何も出力しない。",
].join("\n");

function buildAsrPrompt(context: string): string {
  return context === ""
    ? JA_ASR_PROMPT
    : `${JA_ASR_PROMPT}\n\n参考情報（出力には含めないこと。固有名詞の表記や文脈判断のみに使用）：\n${context}`;
}

const modelCooldowns = new Map<string, number>();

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
  const cleaned = text
    .replace(/<thought>[\s\S]*?<\/thought>\s*/g, "")
    .replace(/<(?:noise|silence|music|laughter|applause|inaudible|crosstalk)>/gi, "")
    .trim();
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
const PAID_TIMEOUT_MS = 12_000;
/** 单次请求内免费 Google 串行降级的总耗时预算，超时后尽快切入付费 Google。 */
const FREE_BUDGET_MS = 16_000;

async function transcribeViaGoogle(
  bytes: Uint8Array,
  mimeType: "audio/mp4" | "audio/wav",
  apiKey: string,
  env: Env,
  model: string,
  timeoutMs: number,
  prompt: string,
): Promise<UpstreamAsrResult> {
  const customBase = env.GOOGLE_ASR_BASE_URL?.trim().replace(/\/+$/, "") ?? "";
  try {
    if (customBase !== "") {
      const body = JSON.stringify({
        model,
        stream: false,
        temperature: 0,
        max_tokens: 512,
        reasoning_effort: /hydrogen/i.test(model) ? "low" : "none",
        messages: [
          {
            role: "user",
            content: [
              { type: "input_audio", input_audio: { data: bytesToBase64(bytes), format: mimeType === "audio/wav" ? "wav" : "mp4" } },
              { type: "text", text: prompt },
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

    // gemini-4-hydrogen 最低仅支持 low（传 minimal 会 400）；gemini-helium 与 3.x 支持 minimal。
    const thinkingConfig = /hydrogen/i.test(model)
      ? { thinkingLevel: "low" }
      : /^gemini-(?:[34]|helium|neon|carbon)/i.test(model)
        ? { thinkingLevel: "minimal" }
        : { thinkingBudget: 0 };
    const body = JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { inline_data: { mime_type: mimeType, data: bytesToBase64(bytes) } },
            { text: prompt },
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

const shortModel = (model: string): string =>
  model.replace(/^gemini-/, "").replace(/-flash-lite$/, "-lite").replace(/-flash$/, "");

function parseModelList(csv: string | undefined, defaults: string[]): string[] {
  const custom = (csv ?? "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  const raw = custom.length > 0 ? custom : defaults;
  return raw.filter((model, idx, arr) => model !== "" && arr.indexOf(model) === idx);
}

export function handleSubtitleModels(request: Request, env: Env): Response {
  const denied = verifyPasscode(request, env);
  if (denied != null) return denied;
  if (!(env.GOOGLE_API_KEY?.trim()) && !(env.GOOGLE_PAID_API_KEY?.trim())) {
    return jsonError(503, "服务端未配置 GOOGLE_API_KEY 或 GOOGLE_PAID_API_KEY");
  }
  return new Response(JSON.stringify({ object: "list", data: [{ id: "auto", object: "model" }] }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function handleSubtitleTranscriptions(request: Request, env: Env): Promise<Response> {
  const denied = verifyPasscode(request, env);
  if (denied != null) return denied;

  const freeKey = env.GOOGLE_API_KEY?.trim() ?? "";
  const paidKey = env.GOOGLE_PAID_API_KEY?.trim() ?? "";
  if (freeKey === "" && paidKey === "") {
    return jsonError(503, "服务端未配置 GOOGLE_API_KEY 或 GOOGLE_PAID_API_KEY");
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
  const rawContext = form.get("prompt");
  const prompt = buildAsrPrompt(typeof rawContext === "string" ? rawContext.trim().slice(0, 500) : "");

  const freeModels = parseModelList(env.GOOGLE_ASR_MODELS, [
    env.GOOGLE_ASR_MODEL?.trim() || "gemini-3.5-flash-lite",
    env.GOOGLE_ASR_FALLBACK_MODEL?.trim() || "gemini-3.1-flash-lite",
    env.GOOGLE_ASR_FALLBACK_MODEL_2?.trim() || "gemini-3.6-flash",
    "gemini-3.5-flash",
  ]);
  const paidModels = parseModelList(env.GOOGLE_PAID_ASR_MODELS, ["gemini-4-hydrogen", "gemini-helium"]);

  const startedAt = Date.now();
  const chain: string[] = [];
  let lastStatus = 502;
  let lastMessage = "转写服务暂时不可用";

  // 1) 免费 Google 梯队（默认 3.5-flash-lite → 3.1-flash-lite → 3.6-flash → 3.5-flash）
  if (freeKey !== "") {
    let triedFree = 0;
    for (let i = 0; i < freeModels.length; i++) {
      const model = freeModels[i];
      const coolKey = `free:${model}`;
      const isLast = i === freeModels.length - 1 && paidKey === "";
      if (!isLast && Date.now() < (modelCooldowns.get(coolKey) ?? 0)) {
        chain.push(`${shortModel(model)}:cool`);
        continue;
      }
      const elapsed = Date.now() - startedAt;
      if (triedFree > 0 && elapsed >= FREE_BUDGET_MS) {
        chain.push("budget");
        break;
      }
      triedFree++;
      const baseTimeout = i === 0 ? GOOGLE_TIMEOUT_MS : GOOGLE_FALLBACK_TIMEOUT_MS;
      const budgetLeft = triedFree === 1 ? baseTimeout : Math.min(baseTimeout, Math.max(4_000, FREE_BUDGET_MS - elapsed));
      const res = await transcribeViaGoogle(bytes, mimeType, freeKey, env, model, budgetLeft, prompt);
      if (res.ok) {
        return new Response(JSON.stringify({ text: res.text, provider: "google", model }), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        });
      }
      const cooldownMs = res.status === 404 ? 600_000 : res.status === 429 || res.status === 503 ? 60_000 : 15_000;
      modelCooldowns.set(coolKey, Date.now() + cooldownMs);
      lastStatus = res.status;
      lastMessage = res.message;
      chain.push(`${shortModel(model)}:${res.status}`);
    }
  }

  // 2) 付费 Google 梯队（默认 gemini-4-hydrogen → gemini-helium）
  if (paidKey !== "") {
    for (let i = 0; i < paidModels.length; i++) {
      const model = paidModels[i];
      const coolKey = `paid:${model}`;
      const isLast = i === paidModels.length - 1;
      if (!isLast && Date.now() < (modelCooldowns.get(coolKey) ?? 0)) {
        chain.push(`paid/${shortModel(model)}:cool`);
        continue;
      }
      const res = await transcribeViaGoogle(bytes, mimeType, paidKey, env, model, PAID_TIMEOUT_MS, prompt);
      if (res.ok) {
        return new Response(JSON.stringify({ text: res.text, provider: "google-paid", model, fallbackChain: chain.join(" → ") }), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        });
      }
      const cooldownMs = res.status === 404 ? 600_000 : res.status === 429 || res.status === 503 ? 60_000 : 15_000;
      modelCooldowns.set(coolKey, Date.now() + cooldownMs);
      lastStatus = res.status;
      lastMessage = res.message;
      chain.push(`paid/${shortModel(model)}:${res.status}`);
    }
  }

  return jsonError(lastStatus || 502, chain.length > 0 ? `${chain.join(" → ")} | ${lastMessage}` : lastMessage);
}
