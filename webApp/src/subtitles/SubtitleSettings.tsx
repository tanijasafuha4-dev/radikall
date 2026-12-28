/**
 * 设置页「字幕（Beta）」精简版：测试、用到的模型、云端托管口令配置、音乐识别模型缓存状态。
 */
import { useEffect, useRef, useState } from "react";
import type { LanguageCode } from "../types";
import { ChevronIcon } from "../nowPlaying/icons";
import { subtitleCopy } from "./copy";
import { normalizeKey } from "./keyFormat";
import { customReady, normalizeBaseUrl, resolveProviders } from "./providers";
import { pickYamnetVariant, YAMNET_BUILDS, YAMNET_CACHE, YAMNET_DOWNLOAD_BYTES, YAMNET_MODEL } from "./yamnetAssets";
import { SettingsRow } from "../sections/SettingsRow";
import { type CustomEndpoint, updateSubtitleSettings, useSubtitleSettings } from "./settings";

/** 「更多」：测试、模型、转写服务配置、音乐识别模型。 */
export function SubtitleMore({ language, yamnetCached }: { language: LanguageCode; yamnetCached: boolean | null }) {
  const copy = subtitleCopy(language);
  const settings = useSubtitleSettings();
  const [open, setOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.inert = !open;
  }, [open]);
  const custom = customReady(settings.customAsr) ? copy.asrGroup : "";
  return (
    <div className="subtitle-more">
      <button type="button" className="settings-row subtitle-more-head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className="settings-row-copy">
          <strong>{copy.moreTitle}</strong>
          <span>{custom !== "" ? copy.advancedInUse(custom) : copy.moreSubtitle}</span>
        </span>
        <ChevronIcon direction="down" size={18} />
      </button>
      <div ref={bodyRef} className="subtitle-advanced-body" data-open={open}>
        <div className="subtitle-advanced-inner">
          <SettingsRow title={copy.testTitle} subtitle={copy.testSubtitle} stack>
            <SubtitleTestField language={language} />
          </SettingsRow>
          <SettingsRow title={copy.modelsTitle} subtitle={copy.modelsSubtitle} stack>
            <SubtitleModels language={language} />
          </SettingsRow>
          <SettingsRow title={copy.advancedTitle} subtitle={custom !== "" ? copy.advancedInUse(custom) : copy.advancedSubtitle} stack>
            <SubtitleAdvanced language={language} />
          </SettingsRow>
          <SettingsRow title={copy.modelTitle} subtitle={copy.modelSubtitle(Math.round(YAMNET_DOWNLOAD_BYTES / 1e6))}>
            <span className="subtitle-model-state">{yamnetCached ? copy.modelCached : copy.modelNotCached}</span>
          </SettingsRow>
        </div>
      </div>
    </div>
  );
}

/** 音乐识别模型缓存了没有（设置页显示）。 */
export function useYamnetCached(enabled: boolean): boolean | null {
  const [cached, setCached] = useState<boolean | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    (async () => {
      try {
        const cache = await caches.open(YAMNET_CACHE);
        const hit = (await cache.match(YAMNET_BUILDS[pickYamnetVariant()].wasm.url)) != null && (await cache.match(YAMNET_MODEL.url)) != null;
        if (alive) setCached(hit);
      } catch {
        if (alive) setCached(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [enabled]);
  return cached;
}

type TestState = { kind: "idle" } | { kind: "running" } | { kind: "done"; ok: boolean; rows: { label: string; text: string }[]; detail?: string };

/** 「测试」：用内置的 6 秒日语按现在的转写设置跑一遍，显示结果和耗时。 */
function SubtitleTestField({ language }: { language: LanguageCode }) {
  const copy = subtitleCopy(language);
  const settings = useSubtitleSettings();
  const [state, setState] = useState<TestState>({ kind: "idle" });
  const seconds = (ms: number | null | undefined) => (ms == null ? "—" : (ms / 1000).toFixed(1));

  async function run() {
    const { asr, asrFallback } = resolveProviders(settings);
    if (asr == null) {
      setState({ kind: "done", ok: false, rows: [{ label: "", text: copy.needKey }] });
      return;
    }
    setState({ kind: "running" });
    try {
      const { runSelfTest } = await import("./engine/subtitleEngine");
      const result = await runSelfTest(asr, null, undefined, asrFallback);
      if (result.ok) {
        setState({ kind: "done", ok: true, rows: [{ label: copy.testJa(seconds(result.asrMs)), text: result.ja }] });
        return;
      }
      const reason = result.stage === "asr" && result.detail === ""
        ? copy.testEmpty
        : result.status === 401 || result.status === 403
          ? copy.testKey
          : result.status === 402
            ? copy.testBalance
            : result.network
              ? copy.testNetwork
              : null;
      const rows = result.ja != null ? [{ label: copy.testJa(seconds(result.asrMs)), text: result.ja }] : [];
      rows.push({ label: copy.testStage[result.stage], text: reason ?? result.detail });
      setState({ kind: "done", ok: false, rows, detail: reason != null && result.detail !== "" ? result.detail : undefined });
    } catch (error) {
      setState({ kind: "done", ok: false, rows: [{ label: copy.testStage.audio, text: (error as Error).message }] });
    }
  }

  return (
    <div className="subtitle-test">
      <button type="button" className="settings-button" disabled={state.kind === "running"} onClick={() => void run()}>
        {state.kind === "running" ? copy.testRunning : copy.testRun}
      </button>
      {state.kind === "done" ? (
        <div className={`subtitle-test-result ${state.ok ? "ok" : "bad"}`}>
          {state.rows.map((row) => (
            <p key={row.label + row.text}>
              {row.label ? <small>{row.label}</small> : null}
              <span>{row.text}</span>
            </p>
          ))}
          {state.detail ? <small className="subtitle-test-detail">{state.detail}</small> : null}
        </div>
      ) : null}
    </div>
  );
}

const EMPTY_ENDPOINT: CustomEndpoint = { baseUrl: "", apiKey: "", model: "" };

/** 转写服务配置（默认云端托管 + 口令）。 */
function SubtitleAdvanced({ language }: { language: LanguageCode }) {
  const copy = subtitleCopy(language);
  const [open, setOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.inert = !open;
  }, [open]);
  return (
    <div className="subtitle-advanced">
      <button type="button" className="subtitle-advanced-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {open ? copy.advancedHide : copy.advancedShow}
      </button>
      <div ref={bodyRef} className="subtitle-advanced-body" data-open={open}>
        <div className="subtitle-advanced-inner">
          <AsrEndpointFields language={language} />
        </div>
      </div>
    </div>
  );
}

type EndpointCheckState = { kind: "idle" } | { kind: "checking" } | { kind: "done"; ok: boolean; text: string };

function AsrEndpointFields({ language }: { language: LanguageCode }) {
  const copy = subtitleCopy(language);
  const settings = useSubtitleSettings();
  const saved = settings.customAsr;
  const [draft, setDraft] = useState<CustomEndpoint>(saved);
  const [check, setCheck] = useState<EndpointCheckState>({ kind: "idle" });
  const [reveal, setReveal] = useState(false);

  useEffect(() => {
    setDraft(saved);
  }, [saved]);

  const clean = (value: CustomEndpoint): CustomEndpoint => ({ baseUrl: normalizeBaseUrl(value.baseUrl), apiKey: normalizeKey(value.apiKey), model: value.model.trim() });
  const save = (value: CustomEndpoint) => updateSubtitleSettings({ customAsr: clean(value) });
  const edit = (patch: Partial<CustomEndpoint>) => {
    setDraft((value) => ({ ...value, ...patch }));
    setCheck({ kind: "idle" });
  };

  async function runCheck() {
    const value = clean(draft);
    setDraft(value);
    save(value);
    if (!customReady(value)) {
      setCheck({ kind: "done", ok: false, text: copy.endpointIncomplete });
      return;
    }
    setCheck({ kind: "checking" });
    try {
      const { checkEndpoint } = await import("./engine/subtitleEngine");
      const result = await checkEndpoint({ custom: true, ...value });
      setCheck(
        result.ok
          ? { kind: "done", ok: true, text: copy.endpointOk(result.ms) }
          : { kind: "done", ok: false, text: result.reason === "network" ? copy.endpointNetwork : copy.endpointHttp(result.status ?? 0, result.detail ?? "") },
      );
    } catch (error) {
      setCheck({ kind: "done", ok: false, text: (error as Error).message });
    }
  }

  const inUse = customReady(saved);
  const applyPreset = (baseUrl: string, model: string) => {
    const next = { ...draft, baseUrl, model };
    setDraft(next);
    save(next);
    setCheck({ kind: "idle" });
  };
  return (
    <fieldset className="subtitle-endpoint">
      <legend>
        {copy.asrGroup}
        <span className={`subtitle-endpoint-state ${inUse ? "on" : ""}`}>{inUse ? copy.endpointInUse : "未配置"}</span>
      </legend>
      <div className="subtitle-endpoint-actions">
        <button type="button" className="subtitle-key-reveal" onClick={() => applyPreset("/api/subtitles", "auto")}>
          云端托管 (口令)
        </button>
      </div>
      <label htmlFor="subtitle-asr-url">{copy.baseUrl}</label>
      <input
        id="subtitle-asr-url"
        className="subtitle-key-input"
        type="url"
        inputMode="url"
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        placeholder="/api/subtitles"
        value={draft.baseUrl}
        onChange={(event) => edit({ baseUrl: event.target.value })}
        onBlur={() => save(draft)}
      />
      <label htmlFor="subtitle-asr-key">{copy.endpointKey}</label>
      <div className="subtitle-key-row">
        <input
          id="subtitle-asr-key"
          className="subtitle-key-input"
          type={reveal ? "text" : "password"}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={draft.apiKey}
          onChange={(event) => edit({ apiKey: event.target.value })}
          onBlur={() => save(draft)}
        />
        <button type="button" className="subtitle-key-reveal" aria-pressed={reveal} onClick={() => setReveal((value) => !value)}>
          {reveal ? copy.keyHide : copy.keyReveal}
        </button>
      </div>
      <label htmlFor="subtitle-asr-model">{copy.model}</label>
      <input
        id="subtitle-asr-model"
        className="subtitle-key-input"
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        placeholder="auto"
        value={draft.model}
        onChange={(event) => edit({ model: event.target.value })}
        onBlur={() => save(draft)}
      />
      <div className="subtitle-endpoint-actions">
        <button type="button" className="settings-button" disabled={check.kind === "checking"} onClick={() => void runCheck()}>
          {check.kind === "checking" ? copy.checking : copy.check}
        </button>
        {draft.baseUrl || draft.apiKey || draft.model ? (
          <button
            type="button"
            className="subtitle-key-reveal"
            onClick={() => {
              setDraft(EMPTY_ENDPOINT);
              save(EMPTY_ENDPOINT);
              setCheck({ kind: "idle" });
            }}
          >
            {copy.endpointClear}
          </button>
        ) : null}
        {check.kind === "done" ? <span className={check.ok ? "ok" : "bad"}>{check.text}</span> : null}
      </div>
    </fieldset>
  );
}

/** 「用到的模型」：只展示当前转写服务和本地音乐识别模型。 */
function SubtitleModels({ language }: { language: LanguageCode }) {
  const copy = subtitleCopy(language);
  const settings = useSubtitleSettings();
  const where = (endpoint: CustomEndpoint) => {
    const cleanUrl = normalizeBaseUrl(endpoint.baseUrl);
    if (cleanUrl === "/api/subtitles") return "云端托管";
    try {
      return copy.modelCustom(new URL(cleanUrl).host);
    } catch {
      return copy.modelCustom(cleanUrl);
    }
  };
  const rows = [
    {
      label: copy.modelAsr,
      model: customReady(settings.customAsr) ? settings.customAsr.model.trim() : "—",
      by: customReady(settings.customAsr) ? where(settings.customAsr) : "未配置",
    },
    { label: copy.modelMusic, model: "YAMNet", by: copy.modelLocal },
  ];
  return (
    <dl className="subtitle-models">
      {rows.map((row) => (
        <div key={row.label}>
          <dt>{row.label}</dt>
          <dd>
            <code>{row.model}</code>
            <span>{row.by}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}
