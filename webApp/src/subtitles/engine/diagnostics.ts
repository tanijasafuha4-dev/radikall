/**
 * 字幕链路的诊断记录（spec 第 7 节的指标 + 第一个里程碑要看的 iOS 数据）：
 * YAMNet 的下载 / 初始化时间和 WASM 内存，解码走的哪条路，分片、转写、翻译的耗时，跨域 / 网络错误。
 * 播放页的「诊断」里能看，「复制」得到一段纯文本，贴回来分析。
 */
import { ASR_YUAN_PER_SEC, chatYuan } from "../usage";
import { MEDIAPIPE_VERSION } from "../yamnetAssets";
import type { YamnetInitInfo } from "./yamnet";

interface Timed {
  ms: number;
}

interface DiagEvent {
  at: number;
  kind: string;
  text: string;
}

/** 报告里的事件：翻译以外的留最近 60 条，翻译的（每批「发出」「完成」两条）留最近 24 条。 */
const EVENTS_KEPT = 60;
const TRANSLATE_EVENTS_KEPT = 24;

const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const p90 = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
};
const fmtMs = (ms: number | null | undefined) => (ms == null ? "—" : ms >= 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
const fmtMB = (bytes: number | null | undefined) => (bytes == null ? "—" : `${(bytes / 1e6).toFixed(1)} MB`);

export class Diagnostics {
  readonly startedAt = Date.now();
  private readonly t0 = performance.now();
  env: Record<string, string> = {};
  yamnetInfo: YamnetInitInfo | null = null;
  yamnetError: string | null = null;
  yamnetLoadMs: number | null = null;
  yamnetClassify: { audioSec: number; ms: number }[] = [];
  wasmHeapBytes: number | null = null;
  decodes: { path: string; ms: number; audioSec: number }[] = [];
  decodeErrors: string[] = [];
  segmentBatches: { count: number; bytes: number; ms: number }[] = [];
  playlists: number[] = [];
  asr: { ms: number; bytes: number; audioSec: number }[] = [];
  asrErrors: string[] = [];
  translations: { ttftMs: number | null; totalMs: number; lines: number; promptTokens?: number; completionTokens?: number; cacheHitTokens?: number }[] = [];
  translateErrors: string[] = [];
  music = { yamnet: 0, quiet: 0, nonJapanese: 0, unscreened: 0, speech: 0, trimmedSec: 0 };
  /** 直接用官方逐字稿、没送转写的段。 */
  script = { views: 0, sec: 0 };
  firstJaMs: number | null = null;
  firstZhMs: number | null = null;
  /**
   * 每次从新位置开始处理（打开字幕、拖动到没处理过的地方）以后，那个位置往后 90 s 内第一句日文 / 中文出来用了多久。
   * 「从打开字幕算起」会被来回拖动搅乱（拖到歌里时本来就没有话），这个才是每次拖动的真实等待。
   */
  /** 现在的提前处理目标和范围（毫秒）。 */
  lead: { now: number; min: number; max: number; done: boolean } | null = null;
  /** 直播：播放位置落后最新的分片多少、已经处理到播放位置往后多少（毫秒）。 */
  live: { behindMs: number; aheadMs: number } | null = null;
  /** 转写 / 翻译用的是自定义服务：费用不按硅基流动的价格估算。 */
  customAsr = false;
  customMt = false;
  jumps: { position: number; t0: number; jaMs: number | null; zhMs: number | null }[] = [];
  glossaryNotes: string[] = [];
  memory: { at: number; jsHeap: number | null; wasmHeap: number | null }[] = [];
  /** 翻译事件最多（每批两条），单独存、只留最近的；其余事件另存，开头的 start / yamnet / screen 不会被它们挤掉。 */
  private events: DiagEvent[] = [];
  private translateEvents: DiagEvent[] = [];
  private droppedTranslateEvents = 0;

  constructor() {
    void this.collectEnv();
  }

  private elapsed(): number {
    return performance.now() - this.t0;
  }

  private async collectEnv(): Promise<void> {
    const nav = navigator as Navigator & { deviceMemory?: number; standalone?: boolean };
    this.env = {
      ua: navigator.userAgent,
      standalone: String(nav.standalone ?? window.matchMedia("(display-mode: standalone)").matches),
      secureContext: String(window.isSecureContext),
      cacheStorage: String("caches" in window),
      offlineAudioContext: String("OfflineAudioContext" in window || "webkitOfflineAudioContext" in window),
      cores: String(navigator.hardwareConcurrency ?? "?"),
      deviceMemory: nav.deviceMemory != null ? `${nav.deviceMemory} GB` : "（浏览器不提供）",
    };
    try {
      const estimate = await navigator.storage?.estimate?.();
      if (estimate != null) this.env.storage = `已用 ${fmtMB(estimate.usage)} / 配额 ${fmtMB(estimate.quota)}`;
    } catch {
      // 拿不到存储配额就算了。
    }
  }

  event(kind: string, text: string): void {
    const list = kind === "translate" ? this.translateEvents : this.events;
    list.push({ at: this.elapsed(), kind, text });
    if (list.length > (kind === "translate" ? TRANSLATE_EVENTS_KEPT : EVENTS_KEPT)) {
      list.shift();
      if (kind === "translate") this.droppedTranslateEvents++;
    }
  }

  timing(kind: "playlist", ms: number): void {
    if (kind === "playlist") this.playlists.push(ms);
  }

  segments(count: number, bytes: number, ms: number): void {
    this.segmentBatches.push({ count, bytes, ms });
  }

  startJump(position: number): void {
    this.jumps.push({ position, t0: performance.now(), jaMs: null, zhMs: null });
    if (this.jumps.length > 30) this.jumps.shift();
  }

  noteCue(kind: "ja" | "zh", cueStart: number): void {
    const now = performance.now();
    for (const jump of this.jumps) {
      if (cueStart < jump.position - 1_000 || cueStart >= jump.position + 90_000) continue;
      if (kind === "ja" && jump.jaMs == null) jump.jaMs = now - jump.t0;
      if (kind === "zh" && jump.zhMs == null) jump.zhMs = now - jump.t0;
    }
  }

  markFirst(kind: "ja" | "zh"): void {
    if (kind === "ja" && this.firstJaMs == null) this.firstJaMs = this.elapsed();
    if (kind === "zh" && this.firstZhMs == null) this.firstZhMs = this.elapsed();
  }

  sampleMemory(): void {
    const perf = performance as Performance & { memory?: { usedJSHeapSize: number } };
    this.memory.push({ at: this.elapsed(), jsHeap: perf.memory?.usedJSHeapSize ?? null, wasmHeap: this.wasmHeapBytes });
    if (this.memory.length > 120) this.memory.shift();
  }

  /** 播放页上的一行摘要。 */
  summary(): string[] {
    const asrMs = this.asr.map((a) => a.ms);
    const ttft = this.translations.map((t) => t.ttftMs).filter((v): v is number => v != null);
    const lines: string[] = [];
    if (this.yamnetInfo != null) {
      const downloaded = this.yamnetInfo.assets.some((a) => a.source === "network" && !(a.transferBytes != null && a.transferBytes < a.bytes * 0.05));
      lines.push(`音乐识别：${downloaded ? "下载 + " : "缓存 + "}初始化 ${fmtMs(this.yamnetLoadMs)}，WASM 内存 ${fmtMB(this.wasmHeapBytes)}`);
    } else if (this.yamnetError != null) {
      lines.push(`音乐识别失败：${this.yamnetError}`);
    }
    const yc = this.yamnetClassify;
    if (yc.length > 0) {
      const perMin = yc.reduce((s, c) => s + c.ms, 0) / Math.max(1, yc.reduce((s, c) => s + c.audioSec, 0) / 60);
      lines.push(`分类：每分钟音频 ${fmtMs(perMin)}；解码中位 ${fmtMs(median(this.decodes.map((d) => d.ms)))}（${this.decodes[0]?.path ?? "—"}）`);
    }
    if (this.live != null) lines.push(`直播：落后最新音频 ${(this.live.behindMs / 1000).toFixed(0)} s，字幕已到播放位置后 ${(this.live.aheadMs / 1000).toFixed(0)} s`);
    if (this.script.views > 0) lines.push(`官方逐字稿 ${this.script.views} 段（${Math.round(this.script.sec)} s，不花转写的钱）`);
    const trPart = this.translations.length > 0 ? `；翻译 ${this.translations.length} 批，首字中位 ${fmtMs(median(ttft))}` : "";
    lines.push(`转写 ${this.asr.length} 段，中位 ${fmtMs(median(asrMs))}${trPart}`);
    const ja = this.jumps.map((j) => j.jaMs).filter((v): v is number => v != null);
    const zh = this.jumps.map((j) => j.zhMs).filter((v): v is number => v != null);
    if (ja.length > 0) lines.push(`换位置后首句：日文中位 ${fmtMs(median(ja))}${zh.length > 0 ? `，中文中位 ${fmtMs(median(zh))}` : ""}（${this.jumps.length} 次）`);
    lines.push(`跳过的音乐段：YAMNet ${this.music.yamnet}，非日语 ${this.music.nonJapanese}；没人说话 ${this.music.quiet}；两头剪掉 ${Math.round(this.music.trimmedSec)} s${this.music.unscreened ? `；未经音乐识别 ${this.music.unscreened}` : ""}`);
    const errors = this.asrErrors.length + this.translateErrors.length + this.decodeErrors.length;
    if (errors > 0) lines.push(`错误 ${errors} 次（详见报告）`);
    return lines;
  }

  /** 简化版诊断报告（纯文本，复制排查用）。 */
  report(extra: Record<string, string> = {}): string {
    const out: string[] = [];
    const push = (s = "") => out.push(s);
    const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 160);
    const hasMt = this.translations.length > 0 || this.translateErrors.length > 0;

    push(`Radikall 字幕诊断 · ${new Date(this.startedAt).toISOString()} · 运行 ${fmtMs(this.elapsed())}`);
    if (this.env.standalone === "true") push("环境: PWA standalone");
    for (const k of ["audioRoute", "asr", "program"]) {
      if (extra[k]) push(`${k}: ${extra[k]}`);
    }
    if (hasMt && extra.mt) push(`mt: ${extra.mt}`);
    if (this.script.views > 0 && extra.script) push(`script: ${extra.script}`);

    push();
    push("[音频]");
    const yc = this.yamnetClassify;
    const yamnetState = this.yamnetError
      ? `失败（${oneLine(this.yamnetError)}）`
      : this.yamnetInfo != null
        ? `加载 ${fmtMs(this.yamnetLoadMs)}，分类 ${yc.length} 次（中位 ${fmtMs(median(yc.map((c) => c.ms)))}）`
        : "未加载";
    push(`  YAMNet: ${yamnetState}`);
    const segBytes = this.segmentBatches.reduce((s, b) => s + b.bytes, 0);
    const segCount = this.segmentBatches.reduce((s, b) => s + b.count, 0);
    push(`  解码中位 ${fmtMs(median(this.decodes.map((d) => d.ms)))}，列表 ${this.playlists.length} 次（中位 ${fmtMs(median(this.playlists))}），分片 ${segCount} 个 ${fmtMB(segBytes)}`);
    for (const e of this.decodeErrors.slice(-5)) push(`  解码错误：${oneLine(e)}`);

    push();
    push("[转写]");
    const asrSec = this.asr.reduce((s, a) => s + a.audioSec, 0);
    push(`  ${this.asr.length} 段 / ${asrSec.toFixed(0)} s，上传 ${fmtMB(this.asr.reduce((s, a) => s + a.bytes, 0))}，往返中位 ${fmtMs(median(this.asr.map((a) => a.ms)))}（p90 ${fmtMs(p90(this.asr.map((a) => a.ms)))}）`);
    if (this.live != null) push(`  直播: 落后 ${(this.live.behindMs / 1000).toFixed(1)} s，提前处理 ${(this.live.aheadMs / 1000).toFixed(1)} s`);
    if (this.lead != null) push(`  提前处理: ${(this.lead.now / 60_000).toFixed(1)} 分钟${this.lead.done ? "（已到结尾）" : ""}`);
    const skips = [
      this.music.yamnet ? `YAMNet 跳过 ${this.music.yamnet}` : "",
      this.music.quiet ? `静音 ${this.music.quiet}` : "",
      this.music.nonJapanese ? `非日语 ${this.music.nonJapanese}` : "",
      this.music.trimmedSec >= 1 ? `两头剪掉 ${this.music.trimmedSec.toFixed(0)} s` : "",
      this.music.unscreened ? `未识别 ${this.music.unscreened}` : "",
    ].filter(Boolean);
    if (skips.length > 0) push(`  跳过: ${skips.join("，")}`);
    for (const e of this.asrErrors.slice(-5)) push(`  错误：${oneLine(e)}`);

    if (hasMt) {
      push();
      push("[翻译]");
      const tr = this.translations;
      const inTok = tr.reduce((s, t) => s + (t.promptTokens ?? 0), 0);
      const outTok = tr.reduce((s, t) => s + (t.completionTokens ?? 0), 0);
      push(`  ${tr.length} 批 ${tr.reduce((s, t) => s + t.lines, 0)} 行，首字中位 ${fmtMs(median(tr.map((t) => t.ttftMs).filter((v): v is number => v != null)))}，完成中位 ${fmtMs(median(tr.map((t) => t.totalMs)))}`);
      push(`  tokens ${inTok} / ${outTok}${this.customMt ? "" : `（约 ¥${chatYuan({ prompt_tokens: inTok, completion_tokens: outTok, prompt_cache_hit_tokens: tr.reduce((s, t) => s + (t.cacheHitTokens ?? 0), 0) }, Date.now()).toFixed(3)}）`}`);
      for (const e of this.translateErrors.slice(-5)) push(`  错误：${oneLine(e)}`);
    }

    push();
    push(`[首句] 日文 ${fmtMs(this.firstJaMs)}${this.firstZhMs != null ? `，中文 ${fmtMs(this.firstZhMs)}` : ""}`);
    if (this.jumps.length > 0) {
      const jumpList = this.jumps.slice(-5).map((j) => {
        const clock = new Date(j.position).toLocaleTimeString("ja-JP", { timeZone: "Asia/Tokyo" });
        return `${clock} ${fmtMs(j.jaMs)}`;
      });
      push(`  换位置: ${jumpList.join(" · ")}`);
    }

    push();
    push("[事件]");
    const events = [...this.events, ...(hasMt ? this.translateEvents : [])]
      .filter((e) => e.kind !== "screen" && (hasMt || e.kind !== "mt"))
      .sort((a, b) => a.at - b.at)
      .slice(-25);
    for (const e of events) push(`  +${(e.at / 1000).toFixed(1)}s ${e.kind}: ${oneLine(e.text)}`);
    return out.join("\n");
  }
}

export type { Timed };
