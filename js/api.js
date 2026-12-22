// Ligação ao servidor INGENIII (INGENIII.Contas): conta, licença, transcrição e redação.
// As chaves da IA ficam só no servidor. Aqui guarda-se apenas a sessão da conta.
//
// REGRA DE PRIVACIDADE — o que sai do telemóvel: os áudios (para transcrição) e o texto de
// buildPrompt() (ai.js). O servidor passa-os à IA e não os guarda.
// Cada pedido leva também um identificador aleatório deste dispositivo e um nome genérico
// (ex.: "iPhone · Safari"), para o limite de dispositivos por assinatura.

import { toWavParts } from './audio.js';
import { collapseRepeats } from './ai.js';
import { t } from './i18n.js';

/** Endereço do servidor INGENIII.Contas (função "api" no Supabase). */
export const API = 'https://urvduocbsublqdjpvecj.supabase.co/functions/v1';
export const PRODUTO = 'scribe';
/** Máximo de áudio por ata, em segundos (o servidor aplica o mesmo limite). */
export const MAX_AUDIO = 60 * 60;
/** Máximo de caracteres do texto enviado para a redação (o servidor aplica o mesmo limite). */
export const MAX_TEXTO = 300_000;
const PART_SECONDS = 120;

export class ApiError extends Error {
  constructor(code, message) { super(message); this.code = code; }
  get isSession() { return this.code === 'sessao'; }
}

// ===================================================================== dispositivo
/** Identificador aleatório deste dispositivo (fica guardado na app). */
export function deviceId() {
  let id = null;
  try { id = localStorage.getItem('dispositivo'); } catch { }
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id || '')) {
    id = crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    try { localStorage.setItem('dispositivo', id); } catch { }
  }
  return id;
}

/** Nome genérico do dispositivo, para a lista das Definições. */
function deviceName() {
  const ua = navigator.userAgent;
  const so = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ? 'iPad'
    : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  const nav = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return [so, nav].filter(Boolean).join(' · ');
}

const deviceHeaders = () => ({ 'X-Dispositivo': deviceId(), 'X-Dispositivo-Nome': encodeURIComponent(deviceName()) });

// ===================================================================== sessão
const SESSION_KEY = 'conta';
const readSession = () => { try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch { return null; } };
const writeSession = s => s ? localStorage.setItem(SESSION_KEY, JSON.stringify(s)) : localStorage.removeItem(SESSION_KEY);

export const hasSession = () => !!readSession()?.refresh;
export const accountEmail = () => readSession()?.email || '';

function storeSession(j) {
  writeSession({ email: j.email, refresh: j.refresh_token, access: j.access_token, expires: j.expires_at });
}

function clearSession() {
  const s = readSession();
  writeSession(s?.email ? { email: s.email } : null); // o email fica para a próxima entrada
}

export async function requestCode(email) {
  await call('POST', '/api/entrar', { json: { email }, auth: false });
}

export async function signIn(email, codigo) {
  storeSession(await call('POST', '/api/confirmar', { json: { email, codigo }, auth: false }));
}

export async function signOut() {
  const s = readSession();
  if (s?.access) fetch(API + '/api/sair', { method: 'POST', headers: { Authorization: `Bearer ${s.access}`, ...deviceHeaders() } }).catch(() => { });
  clearSession();
}

let refreshing = null;
async function accessToken() {
  const s = readSession();
  if (!s?.refresh) throw new ApiError('sessao', t('err.session'));
  if (s.access && Date.now() / 1000 < s.expires - 60) return s.access;
  // Um só pedido de renovação de cada vez (o token de renovação só pode ser usado uma vez)
  refreshing ??= (async () => {
    try {
      let resp;
      try {
        resp = await fetch(API + '/api/renovar', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: s.refresh })
        });
      } catch { throw new ApiError('rede', t('err.network')); }
      if (resp.status === 401) { clearSession(); throw new ApiError('sessao', t('err.session')); }
      if (!resp.ok) throw await toError(resp);
      storeSession(await resp.json());
    } finally { refreshing = null; }
  })();
  await refreshing;
  return readSession().access;
}

// ===================================================================== pedidos
async function call(method, path, { json, form, auth = true, signal } = {}) {
  const headers = {};
  if (auth) Object.assign(headers, { Authorization: `Bearer ${await accessToken()}` }, deviceHeaders());
  let body;
  if (json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  let resp;
  try { resp = await fetch(API + path, { method, headers, body, signal }); }
  catch (e) {
    if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
    throw new ApiError('rede', t('err.network'));
  }
  if (!resp.ok) throw await toError(resp);
  return resp.json();
}

/** Converte a resposta de erro do servidor numa mensagem curta. */
async function toError(resp) {
  let j = {};
  try { j = await resp.json(); } catch { }
  const code = j.erro || '';
  if (code === 'sessao') clearSession();
  const day = d => (d || '').split('-').reverse().join('/');
  const msg = {
    sessao: () => t('err.session'),
    email: () => t('login.badEmail'),
    codigo: () => t('login.badCode'),
    muitos_pedidos: () => t('login.tooMany'),
    sem_assinatura: () => t(j.estado === 'pagamento_falhado' ? 'err.paymentFailed' : 'err.noSub'),
    limite: () => j.teste ? t('err.trialLimit', j.limite) : t('err.limit', j.limite, day(j.renova)),
    repeticoes: () => t('err.repeat'),
    duracao: () => t('err.duration', MAX_AUDIO / 60),
    ocupado: () => t('err.busy'),
    audio: () => t('err.audioServer'),
    texto: () => t('err.tooLong'),
    dispositivos: () => j.maximo === 1 ? t('err.device1') : t('err.devices', j.maximo),
    dispositivo: () => t('err.update')
  }[code];
  const e = new ApiError(code || 'servidor', msg ? msg() : t('err.server'));
  e.retryAfter = parseInt(resp.headers.get('retry-after') || '', 10);
  e.status = resp.status;
  return e;
}

const sleep = (ms, signal) => new Promise((res, rej) => {
  const id = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(id); rej(new DOMException('cancelled', 'AbortError')); }, { once: true });
});

/** Tenta de novo quando o serviço está ocupado (503). */
async function withRetry(fn, { signal, onStatus }) {
  const waits = [5, 15, 30, 60];
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (!(e instanceof ApiError) || e.status !== 503 || i >= waits.length) throw e;
      const secs = Math.min(60, Math.max(3, Number.isFinite(e.retryAfter) ? e.retryAfter : waits[i]));
      onStatus?.(t('status.busy', secs));
      await sleep(secs * 1000, signal);
      onStatus?.('');
    }
  }
}

// ===================================================================== licença
export const license = () => call('GET', `/api/licenca?produto=${PRODUTO}`);
export const portal = async () => (await call('POST', '/api/portal', { json: { produto: PRODUTO } })).url;
export const removeDevice = id => call('POST', '/api/dispositivos/remover', { json: { produto: PRODUTO, dispositivo: id } });

// ===================================================================== IA
/** Transcreve um áudio, em partes WAV de 2 minutos. */
export async function transcribe(blob, visitId, mediaId, glossario, { signal, onStatus } = {}) {
  const texts = [];
  const parts = await toWavParts(blob, PART_SECONDS);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.mime !== 'audio/wav') throw new ApiError('audio', t('err.audioRead'));
    const j = await withRetry(() => {
      const form = new FormData();
      form.append('ficheiro', p.blob, 'nota.wav');
      form.append('visita', visitId);
      form.append('parte', `${mediaId}-${i}`);
      form.append('glossario', glossario || '');
      return call('POST', '/api/scribe/transcrever', { form, signal });
    }, { signal, onStatus });
    const x = (j.texto || '').trim();
    if (x) texts.push(x);
  }
  return collapseRepeats(texts.join(' '));
}

/** Pede a redação e espera que fique pronta. Devolve o texto (JSON) da ata. */
export async function writeAta(visitId, texto, { signal, onStatus } = {}) {
  const { id } = await withRetry(() => call('POST', '/api/scribe/ata', { json: { visita: visitId, texto }, signal }), { signal, onStatus });
  const limit = Date.now() + 20 * 60_000;
  let netErrors = 0;
  while (true) {
    await sleep(3000, signal);
    let j;
    try { j = await call('GET', `/api/scribe/ata/estado?id=${encodeURIComponent(id)}`, { signal }); }
    catch (e) {
      if (e instanceof ApiError && e.code === 'rede' && ++netErrors < 10) continue;
      throw e;
    }
    if (j.estado === 'pronto') return j.texto || '';
    if (j.estado === 'erro' || Date.now() > limit) throw new ApiError('ia', t('err.ai'));
  }
}
