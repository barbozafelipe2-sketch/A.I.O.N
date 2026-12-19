import {PrivateSecretScan} from "../chat/PrivateSecretScan.js";
import { GitHubConnection } from "./GitHubConnection.js";
import { Workspace } from "../chat/Workspace.js";
import { DailyBriefingPreference } from "../chat/DailyBriefingPreference.js";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {NativeSkillControl} from "./NativeSkillControl.js";
import {
  loadSettings,
  saveSettings,
  type NotificationPreferences,
  type UserSettings,
} from "./settings-client.js";

/**
 * Tela de configurações (Fase 08, F08-006 — completa o endpoint já
 * existente). Edita nome preferido, fuso, idioma e preferências de
 * notificação com a versão otimista do contrato: em conflito (409), a
 * tela recarrega em vez de sobrescrever. Avatar fica fora de propósito:
 * não há campo de avatar no contrato (decisão registrada no serviço).
 */

const secondary = "rounded-lg border border-slate-500 px-3 py-2 text-white hover:border-sky-300 focus-visible:outline-sky-300";
const inputClass = "block w-full rounded border border-slate-500 bg-slate-900 px-2 py-1 text-white";

const TIMEZONES = ["America/New_York", "America/Sao_Paulo", "America/Chicago", "America/Los_Angeles", "Europe/Lisbon", "Europe/London", "UTC"];
const LOCALES = ["pt-BR", "en-US", "es-ES"];

export function SettingsPane({ csrfToken, onSettings }: { csrfToken: string; onSettings?: (settings: UserSettings) => void }) {
  const [conflict,setConflict]=useState<UserSettings|null>(null);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable" | "saving">("loading");
  const [notice, setNotice] = useState("");
  const [name, setName] = useState("");
  const [timezone, setTimezone] = useState("America/New_York");
  const [locale, setLocale] = useState("pt-BR");
  const [runnerEnabled,setRunnerEnabled]=useState(false);
  const [prefs, setPrefs] = useState<NotificationPreferences>({});
  const flight = useRef<AbortController | null>(null);

  function apply(next: UserSettings) {
    setConflict(null);
    setSettings(next);
    onSettings?.(next);
    setName(next.preferredName);
    setTimezone(next.timezone);
    setLocale(next.locale);
    setPrefs(next.notificationPreferences ?? {});
    setRunnerEnabled(next.runnerEnabled);
  }

  async function load() {
    flight.current?.abort();
    const controller = new AbortController();
    flight.current = controller;
    setStatus("loading");
    const loaded = await loadSettings(controller.signal);
    if (controller.signal.aborted) return;
    if (!loaded) { setStatus("unavailable"); return; }
    apply(loaded);
    setStatus("ready");
  }

  useEffect(() => {
    void load();
    return () => flight.current?.abort();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || conflict || status === "saving") return;
    const cleanName = name.trim();
    if (!cleanName || cleanName.length > 80) { setNotice("Use um nome preferido de 1 a 80 caracteres."); return; }
    setStatus("saving");
    setNotice("");
    const result = await saveSettings(csrfToken, settings.version, {
      preferredName: cleanName,
      timezone,
      locale,
      runnerEnabled,
      notificationPreferences: {push:prefs.push??false,email:prefs.email??false},
    });
    if (result.ok) {
      apply(result.settings);
      setStatus("ready");
      setNotice("Configurações salvas.");
      return;
    }
    if (result.code === "VERSION_CHANGED") {
      const current=await loadSettings();
      setConflict(current);
      setStatus("ready");
      setNotice(current?"Outra sessão alterou suas preferências. Seu rascunho foi preservado.":"Não consegui consultar a versão atual. Seu rascunho foi preservado.");
      return;
    }
    setStatus("ready");
    setNotice("Não consegui salvar. Tente de novo.");
  }

  const toggle = (key: "push" | "email") => (
    <label className="flex items-center gap-2">
      <input
        type="checkbox"
        disabled={status==="saving"}
        checked={prefs[key] === true}
        onChange={(e) => setPrefs((old) => ({ ...old, [key]: e.target.checked }))}
      />
      {key === "push" ? "Permitir avisos push neste perfil" : "Notificações por e-mail"}
    </label>
  );

  return (
    <section aria-labelledby="settings-heading" className="w-full rounded-lg border border-slate-600 p-4 text-left">
      <h2 id="settings-heading" className="text-lg font-semibold">Configurações</h2>
      {status === "loading" && <p role="status">Carregando configurações…</p>}
      {status === "unavailable" && (
        <>
          <p role="status">Não consegui carregar suas configurações.</p>
          <button type="button" className={secondary} onClick={() => void load()}>Tentar de novo</button>
        </>
      )}
      {settings && status !== "loading" && status !== "unavailable" && (
        <form onSubmit={(e) => void submit(e)} className="mt-3 space-y-3">
          <label className="block">Nome preferido
            <input className={inputClass} required maxLength={80} value={name} disabled={status === "saving"} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="block">Fuso horário
            <select className={inputClass} value={timezone} disabled={status === "saving"} onChange={(e) => setTimezone(e.target.value)}>
              {[...new Set([settings.timezone, ...TIMEZONES])].map((tz) => <option key={tz} value={tz}>{tz}</option>)}
            </select>
          </label>
          <label className="block">Idioma
            <select className={inputClass} value={locale} disabled={status === "saving"} onChange={(e) => setLocale(e.target.value)}>
              {[...new Set([settings.locale, ...LOCALES])].map((loc) => <option key={loc} value={loc}>{loc}</option>)}
            </select>
          </label>
          <fieldset className="space-y-2">
            <legend className="font-medium">Notificações</legend>
            {toggle("email")}
            {toggle("push")}
            <p className="text-sm text-slate-300">Para receber avisos também é preciso autorizar este aparelho no painel de Notificações. Desmarcar e salvar suspende novos envios em todos os aparelhos, sem afetar os avisos internos.</p>
          </fieldset>
          <fieldset className="space-y-1">
            <legend className="font-medium">Runner Netlify</legend>
            <label className="flex min-h-11 items-center gap-2">
              <input type="checkbox" role="switch" aria-label="Runner Netlify" checked={runnerEnabled}
                disabled={status==="saving"} onChange={e=>setRunnerEnabled(e.target.checked)}/>
              {runnerEnabled?"Ligado":"Desligado"}
            </label>
            <p className="text-sm text-slate-300">Depois de salvar, escolha Min ou Max no chat. Ligar não inicia uma execução nem gasta créditos.</p>
          </fieldset>
          {notice && <p role="status" className="text-amber-300">{notice}</p>}
          {conflict&&<div className="space-y-2">
            <p>Versão salva · {conflict.preferredName} · {conflict.timezone} · {conflict.locale} · push {conflict.notificationPreferences.push?"sim":"não"} · e-mail {conflict.notificationPreferences.email?"sim":"não"} · Runner {conflict.runnerEnabled?"ligado":"desligado"}</p>
            <button type="button" className={secondary} onClick={()=>{apply(conflict);setNotice("");}}>Usar versão salva</button>
            <button type="button" className={secondary} onClick={()=>{setSettings(conflict);setConflict(null);setNotice("Revise seu rascunho e salve para substituir os campos exibidos.");}}>Manter rascunho</button>
          </div>}
          <button type="submit" className={secondary} disabled={status === "saving"||!!conflict}>
            {status === "saving" ? "Salvando…" : "Salvar configurações"}
          </button>
        </form>
      )}
      {settings && status !== "loading" && status !== "unavailable" && (
        <section aria-labelledby="daily-briefing-heading" className="mt-4 space-y-2 border-t border-slate-600 pt-4">
          <h3 id="daily-briefing-heading" className="font-medium">Briefing diário no chat</h3>
          <p className="text-sm text-slate-300">Esta preferência é separada. Salve outras alterações antes de configurá-la.</p>
          <DailyBriefingPreference csrfToken={csrfToken}/>
        </section>
      )}
      <GitHubConnection csrfToken={csrfToken}/>
      <Workspace csrfToken={csrfToken} showProviderStatus/>
      <NativeSkillControl csrfToken={csrfToken}/>
      <section aria-labelledby="privacy-heading" className="mt-4 space-y-2 border-t border-slate-600 pt-4">
        <h3 id="privacy-heading" className="font-medium">Privacidade</h3>
        <p className="text-sm text-slate-300">Revise seus dados antes de compartilhar ou exportar conteúdo.</p>
        <PrivateSecretScan csrfToken={csrfToken}/>
      </section>
    </section>
  );
}
