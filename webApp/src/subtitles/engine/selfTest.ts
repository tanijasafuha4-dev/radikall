/**
 * 设置页「测试」（spec 第 8 节）：用内置的 6 秒日语（public/subtitles/test-ja.m4a，硅基流动 CosyVoice2 合成，不是广播录音）
 * 按现在的设置跑一遍转写和翻译，显示结果和耗时。key、余额、网络、跨域、自定义接口填没填对，一次都能看出来。约 ¥0.003。
 */
import type { ProgramEntry } from "../../types";
import type { Provider } from "../providers";
import { decodeMono16k, encodeWav16k, toMono16k } from "./audio";
import { ApiError, isHostedAsr, needsWavAsr, streamChat, transcribe } from "./siliconflow";
import { Glossary, buildPrompt, parseTranslations } from "./translator";
import { recordAsr, recordChat } from "../usage";

export const TEST_AUDIO_URL = "/subtitles/test-ja.m4a";
/** 测试音频的长度（秒），记账用。 */
const TEST_AUDIO_SECONDS = 6.12;

export type SelfTestStage = "audio" | "asr" | "mt";

export type SelfTestResult =
  | { ok: true; ja: string; asrMs: number; zh: string | null; ttftMs: number | null; totalMs: number | null }
  | { ok: false; stage: SelfTestStage; status?: number; network?: boolean; detail: string; ja?: string; asrMs?: number };

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function runSelfTest(asr: Provider, mt: Provider | null, signal?: AbortSignal, asrFallback?: Provider | null): Promise<SelfTestResult> {
  let audio: Uint8Array;
  try {
    const response = await fetch(TEST_AUDIO_URL, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    audio = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    return { ok: false, stage: "audio", detail: describe(error) };
  }

  let wavCache: Uint8Array | null = null;
  const payloadFor = async (p: Provider): Promise<{ bytes: Uint8Array; mime: "audio/mp4" | "audio/wav" }> => {
    if (!needsWavAsr(p)) return { bytes: audio, mime: "audio/mp4" };
    if (wavCache == null) {
      const decoded = await decodeMono16k(audio, async (ch, rate) => toMono16k(ch, rate));
      wavCache = encodeWav16k(decoded.pcm);
    }
    return { bytes: wavCache, mime: "audio/wav" };
  };

  let ja: string;
  let asrMs: number;
  try {
    const p = await payloadFor(asr);
    const result = await transcribe(asr, p.bytes, signal, asrFallback != null ? 1 : 3, p.mime);
    ja = result.text;
    asrMs = result.ms;
    recordAsr(asr.custom, TEST_AUDIO_SECONDS);
  } catch (error) {
    if (isHostedAsr(asr) && error instanceof ApiError && error.status === 422) {
      try {
        const decoded = await decodeMono16k(audio, async (ch, rate) => toMono16k(ch, rate));
        const fb = await transcribe(asr, encodeWav16k(decoded.pcm), signal, 3, "audio/wav", "?provider=glm");
        ja = fb.text;
        asrMs = fb.ms;
        recordAsr(asr.custom, TEST_AUDIO_SECONDS);
      } catch (fbError) {
        const api = fbError instanceof ApiError ? fbError : null;
        return { ok: false, stage: "asr", status: api?.kind === "http" ? api.status : undefined, network: api?.kind === "network", detail: describe(fbError) };
      }
    } else if (asrFallback != null) {
      try {
        const p = await payloadFor(asrFallback);
        const fb = await transcribe(asrFallback, p.bytes, signal, 3, p.mime);
        ja = fb.text;
        asrMs = fb.ms;
        recordAsr(asrFallback.custom, TEST_AUDIO_SECONDS);
      } catch (fbError) {
        const api = fbError instanceof ApiError ? fbError : null;
        return { ok: false, stage: "asr", status: api?.kind === "http" ? api.status : undefined, network: api?.kind === "network", detail: describe(fbError) };
      }
    } else {
      const api = error instanceof ApiError ? error : null;
      return { ok: false, stage: "asr", status: api?.kind === "http" ? api.status : undefined, network: api?.kind === "network", detail: describe(error) };
    }
  }
  if (ja === "") return { ok: false, stage: "asr", detail: "", asrMs };
  if (mt == null) return { ok: true, ja, asrMs, zh: null, ttftMs: null, totalMs: null };

  const program = { stationId: "TEST", title: "Radikall 字幕测试", description: "", performer: "", startAt: "", endAt: "", info: null, imageUrl: null, url: null } as unknown as ProgramEntry;
  const prompt = buildPrompt("Radikall", program, new Glossary(), [], [{ ja }]);
  try {
    const result = await streamChat(mt, prompt, 400, () => undefined, signal);
    recordChat(mt.custom, result.usage);
    const zh = parseTranslations(result.content, 1, true).get(1) ?? result.content.split("\n")[0]?.trim() ?? "";
    return { ok: true, ja, asrMs, zh, ttftMs: result.ttftMs, totalMs: result.totalMs };
  } catch (error) {
    const api = error instanceof ApiError ? error : null;
    return { ok: false, stage: "mt", status: api?.kind === "http" ? api.status : undefined, network: api?.kind === "network", detail: describe(error), ja, asrMs };
  }
}
