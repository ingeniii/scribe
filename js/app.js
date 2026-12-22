import { db, uid, requestPersistence } from './db.js';
import { t, applyI18n, setLang, getLang } from './i18n.js';
import { Recorder, formatDuration, encodeWav, audioDuration } from './audio.js';
import { buildPrompt, parseAta, hhmm } from './ai.js';
import * as api from './api.js';
import { generateDocx } from './docx.js';
import { generatePdf } from './pdf.js';
import { isNoteFile, readNote } from './notas.js';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ===================================================================== estado
const DEFAULT_SETTINGS = { glossario: '', theme: 'auto' };
// Campos das versões com chaves da IA no telemóvel: são apagados (as chaves ficam só no servidor)
const OBSOLETE = ['key', 'model', 'stt', 'sttProvider', 'writer', 'groqKey', 'groqModel', 'claudeKey', 'claudeModel'];
const cleanSettings = s => { for (const k of OBSOLETE) delete s[k]; return s; };
const DEFAULT_HEADER = { empresa: '', contactos: '', autor: '', textoFinal: 'A presente ata reflete o que foi observado e acordado.' };

const load = (k, def) => { try { return { ...def, ...JSON.parse(localStorage.getItem(k) || '{}') }; } catch { return { ...def }; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

const state = {
  settings: cleanSettings(load('settings', DEFAULT_SETTINGS)),
  header: load('header', DEFAULT_HEADER),
  media: [],            // { id, kind ('audio' | 'photo' | 'note'), data (ArrayBuffer), mime, ts, transcript | text, name }
  urls: new Map(),      // id -> object URL (miniaturas / reprodução)
  stack: ['s-home'],
  visit: null,          // visita aberta: { id, obra, data, presentes, notas, created, gen?, done? }
  pending: null,        // ata gerada à espera de revisão
  lastPdf: null,        // { blob, name }
  abort: null
};
save('settings', state.settings);

// ===================================================================== navegação
function show(id, { push = true } = {}) {
  document.querySelectorAll('.screen').forEach(s => { s.hidden = s.id !== id; });
  if (push && state.stack.at(-1) !== id) { state.stack.push(id); history.pushState({ id }, ''); }
  $('#btnBack').hidden = state.stack.length <= 1 || id === 's-progress' || id === 's-done';
  $('#btnSettings').hidden = id !== 's-home';
  $('#brand').hidden = id !== 's-home'; // logótipo só no início; nos outros ecrãs, o título
  $('#screenTitle').textContent = t($('#' + id).dataset.title);
  window.scrollTo(0, 0);
}

function back() {
  if (state.stack.length <= 1) return;
  state.stack.pop();
  const id = state.stack.at(-1);
  show(id, { push: false });
  if (id === 's-home') renderHome();
}

function home() {
  state.stack = ['s-home'];
  show('s-home', { push: false });
  renderHome();
}

window.addEventListener('popstate', () => { if (state.stack.length > 1 && !isBusy()) back(); });
$('#btnBack').onclick = () => history.length > 1 ? history.back() : back();
window.addEventListener('scroll', () => $('.topbar').classList.toggle('scrolled', scrollY > 4), { passive: true });

const isBusy = () => !$('#s-progress').hidden || !$('#recorder').hidden;

// ===================================================================== tema e idioma
const darkMQ = matchMedia('(prefers-color-scheme: dark)');

function applyTheme() {
  const pref = state.settings.theme;
  const root = document.documentElement;
  if (pref === 'auto') root.removeAttribute('data-theme'); else root.dataset.theme = pref;
  const dark = pref === 'dark' || (pref === 'auto' && darkMQ.matches);
  root.dataset.dark = dark ? '1' : '0';
  $('#brandImg').src = dark ? 'assets/emblem_dark.png' : 'assets/emblem_light.png';
  document.querySelectorAll('meta[name="theme-color"]').forEach(m => m.content = dark ? '#1B1C1E' : '#EFEFEC');
}
darkMQ.addEventListener?.('change', applyTheme);

$('#btnTheme').onclick = () => {
  const dark = document.documentElement.dataset.dark === '1';
  state.settings.theme = dark ? 'light' : 'dark';
  save('settings', state.settings);
  applyTheme();
};

function refreshTexts() {
  applyI18n();
  const cur = state.stack.at(-1);
  $('#screenTitle').textContent = t($('#' + cur).dataset.title);
  renderHome();
  if (!$('#s-visit').hidden) renderTimeline();
}

// ===================================================================== avisos
let toastTimer;
function toast(msg, ms = 3200) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// ===================================================================== visitas
// Várias visitas podem ficar guardadas por gerar (kv 'visits'); cada áudio/foto tem o visitId da sua.
// v.gen = ata já gerada, à espera de revisão; v.done = PDF criado (apaga-se ao voltar ao início).
async function getVisits() { return (await db.get('kv', 'visits')) || []; }

async function putVisit(v) {
  const vs = await getVisits();
  const i = vs.findIndex(x => x.id === v.id);
  if (i >= 0) vs[i] = v; else vs.push(v);
  await db.put('kv', vs, 'visits');
}

async function removeVisit(id) {
  for (const m of await visitMedia(id)) await db.del('media', m.id);
  await db.put('kv', (await getVisits()).filter(v => v.id !== id), 'visits');
}

async function visitMedia(id) { return (await db.all('media')).filter(m => m.visitId === id); }

/** Versão antiga (uma só visita, em 'draft'): passa para o formato de várias visitas. */
async function migrateVisits() {
  const vs = await getVisits();
  const draft = await db.get('kv', 'draft');
  const orphans = (await db.all('media')).filter(m => !m.visitId);
  if (orphans.length || draft?.obra) {
    const v = { id: uid(), obra: draft?.obra || '', data: draft?.data || today(), presentes: draft?.presentes || '',
                notas: draft?.notas || '', created: Date.now() };
    vs.push(v);
    for (const m of orphans) { m.visitId = v.id; await db.put('media', m); }
  }
  if (draft) await db.del('kv', 'draft');
  await db.put('kv', vs, 'visits');
}

/**
 * Visitas com PDF criado (os ficheiros já estão no PDF) e visitas vazias
 * (abriu-se "Nova ata" e voltou-se atrás sem escrever nem gravar nada) apagam-se.
 */
async function cleanupVisits() {
  if (draftDirty) await saveVisitFields(); // o que se acabou de escrever conta
  const media = await db.all('media');
  const recording = !$('#recorder').hidden;
  for (const v of await getVisits()) {
    const empty = !v.obra && !v.presentes && !v.notas && !v.gen && !media.some(m => m.visitId === v.id);
    if (v.done || (empty && !(recording && v.id === state.visit?.id))) await removeVisit(v.id);
  }
}

const fmtDay = d => (d || '').split('-').reverse().join('/');
/** Conteúdo para a IA: notas de voz ou ficheiros de notas. */
const isContent = m => m.kind === 'audio' || m.kind === 'note';
const canGenerate = (v, media) => !v.gen && !!v.obra && media.some(m => m.visitId === v.id && isContent(m));

// ===================================================================== início
async function renderHome() {
  await cleanupVisits();
  $('#noLoginNotice').hidden = api.hasSession();
  showInstall();

  const h = state.header;
  $('#headerSub').textContent = [h.empresa, h.autor].filter(Boolean).join(', ') || t('home.headerEmpty');

  // Visitas por gerar
  const media = await db.all('media');
  const visits = (await getVisits()).sort((x, y) => x.created - y.created);
  $('#pendingTitle').hidden = visits.length === 0;
  $('#pendingList').innerHTML = visits.map(v => {
    const mine = media.filter(m => m.visitId === v.id);
    const a = mine.filter(isContent).length;
    return `
    <li class="hist visit-item" data-id="${v.id}">
      <div class="hist-text">
        <strong>${esc(v.obra) || `<span class="muted">${t('visit.noObra')}</span>`}</strong>
        <small>${fmtDay(v.data)} · ${t('home.continueSub', a, mine.length - a)}</small>
        ${v.gen ? `<span class="tag">${t('visit.ready')}</span>` : ''}
      </div>
      <button class="icon-btn" data-act="media" aria-label="${t('media.save')}" title="${t('media.save')}" ${mine.length ? '' : 'hidden'}>
        <svg viewBox="0 0 24 24"><path d="M12 4v11M7 10l5 5 5-5"/><path d="M5 19h14"/></svg></button>
      <button class="icon-btn" data-act="delete" aria-label="${t('hist.delete')}" title="${t('hist.delete')}">
        <svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg></button>
    </li>`;
  }).join('');
  const ready = visits.filter(v => canGenerate(v, media)).length;
  $('#btnGenerateAll').hidden = ready === 0;
  $('#generateAllLabel').textContent = t('home.generateAll', ready);

  const atas = (await db.all('atas')).sort((x, y) => y.created - x.created);
  $('#historyEmpty').hidden = atas.length > 0;
  $('#historyList').innerHTML = atas.map(r => `
    <li class="hist" data-id="${r.id}">
      <div class="hist-text">
        <strong>${esc(r.obra)}</strong>
        <small>Ata n.º ${String(r.numero).padStart(3, '0')} · ${esc(r.data.split('-').reverse().join('/'))}</small>
      </div>
      <button class="icon-btn" data-act="share" aria-label="${t('hist.share')}" title="${t('hist.share')}">
        <svg viewBox="0 0 24 24"><path d="M12 3v12M7 8l5-5 5 5"/><path d="M5 13v7h14v-7"/></svg></button>
      <button class="icon-btn" data-act="delete" aria-label="${t('hist.delete')}" title="${t('hist.delete')}">
        <svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg></button>
    </li>`).join('');

  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  $('#installHint').hidden = standalone || !/iPhone|iPad/.test(navigator.userAgent);
}

$('#historyList').onclick = async e => {
  const li = e.target.closest('.hist');
  if (!li) return;
  const r = await db.get('atas', li.dataset.id);
  if (!r) return;
  const blob = new Blob([r.pdf], { type: 'application/pdf' });
  const act = e.target.closest('button[data-act]')?.dataset.act;
  if (act === 'share') sharePdf(blob, pdfName(r));
  else if (act === 'delete') { if (confirm(t('hist.deleteConfirm'))) { await db.del('atas', r.id); renderHome(); } }
  else previewPdf(blob, pdfName(r)); // toque na ata: pré-visualização dentro da app
};

$('#pendingList').onclick = async e => {
  const li = e.target.closest('.visit-item');
  if (!li) return;
  const v = (await getVisits()).find(x => x.id === li.dataset.id);
  if (!v) return;
  const act = e.target.closest('button[data-act]')?.dataset.act;
  if (act === 'media') exportMedia(v);
  else if (act === 'delete') { if (confirm(t('visit.deleteConfirm'))) { await removeVisit(v.id); renderHome(); } }
  else if (v.gen) openReviewFor(v);  // ata já gerada: vai direto à revisão
  else openVisit(v.id);
};

$('#btnNew').onclick = async () => {
  const v = { id: uid(), obra: '', data: today(), presentes: '', notas: '', created: Date.now() };
  await putVisit(v);
  await openVisit(v.id);
};
$('#btnGenerateAll').onclick = () => generateAll();
$('#btnHeader').onclick = () => openHeader();
$('#btnSettings').onclick = () => openSettings();

// ===================================================================== visita
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };

async function openVisit(id) {
  const draft = (await getVisits()).find(v => v.id === id);
  if (!draft) return home();
  state.visit = draft;
  $('#fObra').value = draft.obra || '';
  $('#fData').value = draft.data || today();
  $('#fPresentes').value = draft.presentes || '';
  $('#fNotas').value = draft.notas || '';
  $('details.more').open = !!(draft.presentes || draft.notas);

  const obras = [...new Set((await db.all('atas')).map(r => r.obra))].sort((a, b) => a.localeCompare(b, 'pt'));
  $('#obrasList').innerHTML = obras.map(o => `<option value="${esc(o)}">`).join('');

  state.media = await visitMedia(id);
  state.urls.forEach(u => URL.revokeObjectURL(u)); state.urls.clear();
  renderTimeline();
  show('s-visit');
}

const readDraft = () => ({
  obra: $('#fObra').value.trim(), data: $('#fData').value || today(),
  presentes: $('#fPresentes').value.trim(), notas: $('#fNotas').value.trim()
});
let draftTimer, draftDirty = false;
['#fObra', '#fData', '#fPresentes', '#fNotas'].forEach(s => $(s).addEventListener('input', () => {
  draftDirty = true;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveVisitFields, 400);
}));

/** Guarda os campos da visita aberta (obra, data, presentes, notas). */
async function saveVisitFields() {
  clearTimeout(draftTimer);
  draftDirty = false;
  if (!state.visit) return;
  const cur = (await getVisits()).find(v => v.id === state.visit.id) || state.visit;
  state.visit = { ...cur, ...readDraft() };
  await putVisit(state.visit);
}

/** Fotos ou áudios mudaram: uma ata já gerada deixa de corresponder à visita. */
async function invalidateGen() {
  if (!state.visit) return;
  const cur = (await getVisits()).find(v => v.id === state.visit.id);
  if (cur?.gen) { delete cur.gen; await putVisit(cur); state.visit = cur; }
}

$('#btnSaveVisit').onclick = async () => {
  await saveVisitFields();
  const empty = !state.visit.obra && !state.visit.presentes && !state.visit.notas && !state.media.length;
  if (!empty) toast(t('visit.saved'));
  home();
};
$('#btnVisitMedia').onclick = async () => { await saveVisitFields(); exportMedia(state.visit); };

function sortMedia(media) {
  const list = [...media].sort((a, b) => a.ts - b.ts);
  let n = 1;
  for (const m of list) m.photoNumber = m.kind === 'photo' ? n++ : undefined;
  return list;
}
const sortedMedia = () => sortMedia(state.media);

function urlFor(m) {
  if (!state.urls.has(m.id)) state.urls.set(m.id, URL.createObjectURL(new Blob([m.data], { type: m.mime })));
  return state.urls.get(m.id);
}

function renderTimeline() {
  const list = sortedMedia();
  $('#emptyTimeline').hidden = list.length > 0;
  $('#btnVisitMedia').hidden = list.length === 0;
  $('#timeline').innerHTML = list.map(m => `
    <li class="item" data-id="${m.id}">
      <div class="thumb">${m.kind === 'photo'
        ? `<img src="${urlFor(m)}" alt="">`
        : m.kind === 'note'
        ? '<svg viewBox="0 0 24 24"><path d="M6 3h9l4 4v14H6z"/><path d="M9 12h7M9 16h5"/></svg>'
        : '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0014 0M12 18v3"/></svg>'}</div>
      <div class="item-text">
        <strong>${m.kind === 'photo' ? t('visit.photoN', m.photoNumber) : m.kind === 'note' ? t('visit.note') : t('visit.audio')}</strong>
        <small>${hhmm(m.ts)}${m.duration ? ' · ' + formatDuration(m.duration) : ''}${m.kind === 'note' && m.name ? ' · ' + esc(m.name) : ''}</small>
      </div>
      ${m.kind === 'audio' ? `<button class="icon-btn play" data-act="play" aria-label="Play">
        <svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></button>` : ''}
      <button class="icon-btn" data-act="remove" aria-label="${t('visit.remove')}" title="${t('visit.remove')}">
        <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </li>`).join('');
}

const player = new Audio();
player.onended = () => document.querySelectorAll('.play.on').forEach(b => b.classList.remove('on'));

$('#timeline').onclick = async e => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = btn.closest('.item').dataset.id;
  const m = state.media.find(x => x.id === id);
  if (btn.dataset.act === 'play') {
    const playing = btn.classList.contains('on');
    player.pause();
    document.querySelectorAll('.play.on').forEach(b => b.classList.remove('on'));
    if (!playing) { player.src = urlFor(m); player.play(); btn.classList.add('on'); }
  } else if (confirm(t('visit.removeConfirm'))) {
    await db.del('media', id);
    state.media = state.media.filter(x => x.id !== id);
    await invalidateGen();
    renderTimeline();
  }
};

async function addMedia(kind, blob, ts, extra = {}) {
  const m = { id: uid(), visitId: state.visit?.id, kind, data: await blob.arrayBuffer(),
              mime: blob.type || (kind === 'audio' ? 'audio/mp4' : 'image/jpeg'), ts, ...extra };
  await db.put('media', m); // guardado já: não se perde se a app fechar
  await invalidateGen();
  state.media.push(m);
  renderTimeline();
}

$('#inCamera').onchange = async e => {
  for (const f of e.target.files) await addMedia('photo', f, Date.now());
  e.target.value = '';
};

$('#inFiles').onchange = async e => {
  for (const f of e.target.files) {
    const ts = timeFromName(f.name) ?? f.lastModified ?? Date.now();
    if (isNoteFile(f)) {
      let text = '';
      try { text = await readNote(f); } catch (err) { console.error(err); toast(t('err.noteRead', f.name), 5000); continue; }
      if (!text) { toast(t('err.noteEmpty', f.name), 5000); continue; }
      await addMedia('note', f, ts, { text, name: f.name, mime: f.type || 'text/plain' });
      continue;
    }
    const kind = f.type.startsWith('image') || /\.(jpe?g|png|heic)$/i.test(f.name) ? 'photo' : 'audio';
    await addMedia(kind, f, ts);
  }
  e.target.value = '';
};

/**
 * Hora a partir do nome do ficheiro, como na app Windows:
 * "WhatsApp Image 2026-10-29 at 10.15.32.jpeg", "00000012-PHOTO-2026-10-29-10-15-32.jpg",
 * "IMG_20261029_101532.jpg". Devolve null se o nome não tiver data.
 */
function timeFromName(name) {
  const m = name.match(/(\d{4})-?(\d{2})-?(\d{2})(?:\s+at\s+|[-_ T])(\d{1,2})[.\-:_]?(\d{2})[.\-:_]?(\d{2})/i);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return isNaN(d) || +m[1] < 2000 ? null : d.getTime();
}

// ===================================================================== gravação
// O áudio é guardado no telemóvel de 4 em 4 segundos enquanto se grava (chaves "rec:<início>:<n>").
// Se a app fechar ou bloquear a meio, a gravação é recuperada na próxima vez que for aberta.
const recorder = new Recorder();
let recTimer;

recorder.onSegment = (seg, i) => {
  db.put('kv', seg.buffer, `rec:${recorder.startedAt}:${String(i).padStart(5, '0')}`).catch(() => { });
};
recorder.onInterrupted = () => { if (!$('#recorder').hidden) finishRecording(true); };
recorder.onResumed = () => toast(t('rec.resumed'), 5000);

/** Segundos de áudio já na visita aberta. */
const visitAudioSeconds = () => state.media.filter(m => m.kind === 'audio').reduce((n, m) => n + (m.duration || 0), 0);

$('#btnRecord').onclick = async () => {
  if (!Recorder.supported()) return toast(t('rec.unsupported'), 5000);
  const remaining = api.MAX_AUDIO - visitAudioSeconds();
  if (remaining < 1) return toast(t('rec.limit', api.MAX_AUDIO / 60), 5000);
  player.pause();
  try { await recorder.start(); } catch { return toast(t('rec.noMic'), 5000); }
  // Para a recuperação saber a que visita pertence a gravação, se a app fechar a meio
  db.put('kv', state.visit?.id || '', `recmeta:${recorder.startedAt}`).catch(() => { });
  $('#recorder').hidden = false;
  $('#recTime').textContent = '0:00';
  recTimer = setInterval(() => {
    $('#recTime').textContent = formatDuration(recorder.seconds);
    // Máximo de áudio por ata: a gravação para sozinha
    if (recorder.seconds >= remaining && !finishing) finishRecording(false).then(() => toast(t('rec.limit', api.MAX_AUDIO / 60), 5000));
  }, 500);
};

$('#btnStop').onclick = () => finishRecording(false);

let finishing = false;
async function finishRecording(interrupted) {
  if (finishing) return;
  finishing = true;
  $('#btnStop').disabled = true;
  clearInterval(recTimer);
  const startedAt = recorder.startedAt;
  try {
    const r = await recorder.stop();
    if (r.duration >= 0.5) {
      await addMedia('audio', r.blob, r.startedAt, { duration: r.duration });
      if (interrupted) toast(t('rec.interrupted'), 5000);
    } else {
      toast(t('rec.empty'), 5000);
    }
    await deleteRecSegments(startedAt);
  } catch (e) {
    console.error(e);
    toast(t('rec.saveError') + ' ' + (e?.message || ''), 6000);
  } finally {
    // O ecrã de gravação fecha sempre, aconteça o que acontecer
    $('#recorder').hidden = true;
    $('#btnStop').disabled = false;
    finishing = false;
  }
}

async function deleteRecSegments(startedAt) {
  const keys = (await db.keys('kv')).filter(k => typeof k === 'string' && k.startsWith(`rec:${startedAt}:`));
  for (const k of keys) await db.del('kv', k);
  await db.del('kv', `recmeta:${startedAt}`);
}

/** Recupera gravações que ficaram a meio (app fechada ou bloqueada durante a gravação). */
async function recoverRecording() {
  try {
    const keys = (await db.keys('kv')).filter(k => typeof k === 'string' && k.startsWith('rec:')).sort();
    if (!keys.length) return;
    const groups = new Map();
    for (const k of keys) {
      const started = Number(k.split(':')[1]);
      if (!groups.has(started)) groups.set(started, []);
      groups.get(started).push(k);
    }
    const media = await db.all('media');
    for (const [started, ks] of groups) {
      if (!media.some(m => m.kind === 'audio' && m.ts === started)) {
        const segs = [];
        for (const k of ks) { const b = await db.get('kv', k); if (b) segs.push(new Int16Array(b)); }
        const samples = segs.reduce((n, x) => n + x.length, 0);
        if (samples > 8000) {
          const blob = encodeWav(segs);
          const vid = await db.get('kv', `recmeta:${started}`);
          const exists = vid && (await getVisits()).some(v => v.id === vid);
          await db.put('media', { id: uid(), visitId: exists ? vid : undefined, kind: 'audio', data: await blob.arrayBuffer(),
                                  mime: 'audio/wav', ts: started, duration: samples / 16000 });
          toast(t('rec.recovered'), 5000);
        }
      }
      for (const k of ks) await db.del('kv', k);
      await db.del('kv', `recmeta:${started}`);
    }
  } catch (e) { console.error(e); }
}

// ===================================================================== gerar
const norm = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** Numeração por obra e pendentes da ata anterior (incluindo atas geradas e ainda por rever). */
async function numberFor(v, ask) {
  const atas = (await db.all('atas')).filter(r => norm(r.obra) === norm(v.obra));
  const gens = (await getVisits()).filter(x => x.id !== v.id && x.gen && !x.done && norm(x.obra) === norm(v.obra))
    .map(x => ({ numero: x.gen.numero, ata: x.gen.ata }));
  let numero = Math.max(0, ...atas.map(r => r.numero), ...gens.map(g => g.numero)) + 1, replaceId = null;
  const sameDay = atas.find(r => r.data === v.data);
  if (ask && sameDay && confirm(t('replace.confirm', String(sameDay.numero).padStart(3, '0')))) { numero = sameDay.numero; replaceId = sameDay.id; }
  const previous = [...atas, ...gens].filter(r => r.numero < numero).sort((x, y) => y.numero - x.numero)[0];
  return { numero, replaceId, previous };
}

/** Gera a ata de uma visita e guarda-a na visita (v.gen), para não se perder se a app fechar. */
async function runVisit(v, num, signal, ui) {
  const timeline = sortMedia(await visitMedia(v.id));
  const audios = timeline.filter(m => m.kind === 'audio');
  const opts = { signal, onStatus: ui.status };

  // Máximo de áudio por ata (os ficheiros escolhidos não têm a duração guardada)
  let total = 0;
  for (const m of audios) {
    if (!m.duration) { m.duration = await audioDuration(new Blob([m.data], { type: m.mime })); await db.put('media', m); }
    total += m.duration || 0;
  }
  if (total > api.MAX_AUDIO) throw new api.ApiError('duracao', t('err.duration', api.MAX_AUDIO / 60));

  for (let i = 0; i < audios.length; i++) {
    const m = audios[i];
    if (!m.transcript) {
      ui.audio(i, audios.length);
      m.transcript = await api.transcribe(new Blob([m.data], { type: m.mime }), v.id, m.id, state.settings.glossario, opts);
      await db.put('media', m); // numa nova tentativa não volta a ser enviado
    }
    ui.audioDone(i);
  }
  ui.writing(0);
  // Redação: só a data, as transcrições, os marcadores das fotos, os pendentes anteriores e o glossário
  const prompt = buildPrompt(v.data, timeline, num.previous, state.settings.glossario);
  if (prompt.length > api.MAX_TEXTO) throw new api.ApiError('texto', t('err.tooLong'));
  const ata = parseAta(await api.writeAta(v.id, prompt, opts));
  const cur = (await getVisits()).find(x => x.id === v.id) || v;
  cur.gen = { ata, numero: num.numero, replaceId: num.replaceId };
  await putVisit(cur);
  return { visit: cur, timeline };
}

function renderSteps(labels) {
  $('#steps').innerHTML = labels.map((s, i) => `
    <li class="step" id="step${i}"><span class="step-icon"></span>
      <span class="step-text">${esc(s)}<small>${t('prog.waiting')}</small></span></li>`).join('');
  $('#progStatus').textContent = '';
  $('#btnCancel').hidden = false;
  $('#btnBatchDone').hidden = true;
}
function setStep(i, cls, sub) {
  const el = $('#step' + i);
  el.className = 'step ' + cls;
  el.querySelector('small').textContent = sub;
  el.querySelector('.step-icon').innerHTML = cls === 'done' ? '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>'
    : cls === 'error' ? '<svg viewBox="0 0 24 24"><path d="M12 7v6M12 17h.01"/></svg>' : '';
}

async function withWakeLock(fn) {
  let wakeLock;
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { }
  try { return await fn(); }
  finally { try { wakeLock?.release(); } catch { } }
}

// Gerar a ata da visita aberta: progresso detalhado e revisão logo a seguir
$('#btnGenerate').onclick = async () => {
  await saveVisitFields();
  const v = state.visit;
  if (!v.obra) { toast(t('err.noObra')); $('#fObra').focus(); return; }
  if (!state.media.some(isContent)) return toast(t('err.noAudio'));
  if (!api.hasSession()) return openLogin();

  const num = await numberFor(v, true);
  const audios = sortedMedia().filter(m => m.kind === 'audio');
  renderSteps([...audios.map((_, i) => t('prog.audio', i + 1)), t('prog.write')]);
  show('s-progress');

  state.abort = new AbortController();
  const signal = state.abort.signal;
  const w = audios.length;
  const ui = {
    audio: i => setStep(i, 'working', t('prog.working')),
    audioDone: i => setStep(i, 'done', t('prog.done')),
    writing: () => setStep(w, 'working', t('prog.working')),
    status: s => { $('#progStatus').textContent = s; }
  };
  try {
    await withWakeLock(async () => {
      const { visit, timeline } = await runVisit(v, num, signal, ui);
      setStep(w, 'done', t('prog.done'));
      state.visit = visit;
      state.pending = { ...visit.gen, visita: visit, timeline, visitId: visit.id };
      openReview();
    });
  } catch (e) {
    if (e?.name === 'AbortError') { back(); return; }
    console.error(e);
    alert(`${t('err.title')}\n\n${e.message || e}`);
    back();
    if (e?.isSession) openLogin();
  } finally { state.abort = null; }
};

// Gerar todas as visitas guardadas, uma a seguir à outra; cada uma fica pronta para rever
async function generateAll() {
  if (!api.hasSession()) return openLogin();
  const media = await db.all('media');
  const all = (await getVisits()).sort((x, y) => (x.data + x.created).localeCompare(y.data + y.created));
  const todo = all.filter(v => canGenerate(v, media));
  if (!todo.length) return;
  const skipped = all.filter(v => !v.gen && !canGenerate(v, media)).length;

  renderSteps(todo.map(v => `${v.obra} · ${fmtDay(v.data)}`));
  show('s-progress');
  state.abort = new AbortController();
  const signal = state.abort.signal;
  let ok = 0, failed = 0;

  await withWakeLock(async () => {
    for (let k = 0; k < todo.length; k++) {
      const ui = {
        audio: (i, n) => setStep(k, 'working', t('batch.audio', i + 1, n)),
        audioDone: () => { },
        writing: () => setStep(k, 'working', t('prog.write')),
        status: s => { $('#progStatus').textContent = s; }
      };
      try {
        setStep(k, 'working', t('prog.working'));
        await runVisit(todo[k], await numberFor(todo[k], false), signal, ui);
        setStep(k, 'done', t('batch.ready'));
        ok++;
      } catch (e) {
        if (e?.name === 'AbortError') { setStep(k, '', t('batch.cancelled')); break; }
        console.error(e);
        setStep(k, 'error', e.message || String(e));
        failed++;
        // Sem sessão, sem assinatura ou limite atingido: as visitas seguintes também falhariam
        if (['sessao', 'sem_assinatura', 'limite', 'dispositivos', 'dispositivo'].includes(e?.code)) break;
      }
    }
  });
  state.abort = null;

  const parts = [t('batch.summary', ok)];
  if (failed) parts.push(t('batch.failed', failed));
  if (skipped) parts.push(t('batch.skipped', skipped));
  $('#progStatus').textContent = parts.join(' ');
  $('#btnCancel').hidden = true;
  $('#btnBatchDone').hidden = false;
}
$('#btnBatchDone').onclick = () => home();

$('#btnCancel').onclick = () => state.abort?.abort();

// ===================================================================== revisão
/** Abre a revisão de uma ata já gerada (por exemplo, depois de "Gerar todas"). */
async function openReviewFor(v) {
  state.visit = v;
  state.media = await visitMedia(v.id);
  state.urls.forEach(u => URL.revokeObjectURL(u)); state.urls.clear();
  state.pending = { ...v.gen, visita: v, timeline: sortedMedia(), visitId: v.id };
  openReview();
}

function openReview() {
  const { ata, timeline } = state.pending;
  $('#reviewCheck').hidden = !ata.notasRevisao.length;
  $('#reviewCheckList').innerHTML = ata.notasRevisao.map(n => `<li>${esc(n)}</li>`).join('');

  const photos = timeline.filter(m => m.kind === 'photo');
  const leg = n => ata.fotografias.find(f => f.numero === n)?.legenda || '';
  const ta = (id, v, rows = 3) => `<textarea id="${id}" rows="${rows}">${esc(v)}</textarea>`;
  const inp = (id, v) => `<input id="${id}" value="${esc(v)}">`;

  const heard = timeline.filter(m => m.kind === 'audio')
    .map((m, i) => `<p class="small"><strong>${t('prog.audio', i + 1)} · ${hhmm(m.ts)}</strong><br>${esc(m.transcript || '')}</p>`).join('');

  $('#reviewForm').innerHTML = `
    <div class="card">
      <label class="field"><span>${t('review.tipo')}</span>${inp('rTipo', ata.tipo)}</label>
      <label class="field"><span>${t('review.objeto')}</span>${ta('rObjeto', ata.objeto, 2)}</label>
    </div>
    <div class="card"><h3>${t('review.obs')}</h3>
      ${ata.observacoes.map((o, i) => `
        <div class="pend">
          <span class="obs-n">${i + 1}.</span>
          <label class="field"><span>${t('review.tema')}</span>${inp('rTema' + i, o.tema)}</label>
          ${ta('rTexto' + i, o.texto, 5)}
        </div>`).join('')}
    </div>
    <div class="card"><h3>${t('review.pend')}</h3>
      ${ata.pendentes.map((p, i) => `
        <div class="pend">
          <label class="field"><span>${t('review.acao')}</span>${ta('rAcao' + i, p.acao, 2)}</label>
          <div class="grid2">
            <label class="field"><span>${t('review.resp')}</span>${inp('rResp' + i, p.responsavel)}</label>
            <label class="field"><span>${t('review.prazo')}</span>${inp('rPrazo' + i, p.prazo)}</label>
          </div>
        </div>`).join('') || '<p class="muted small">—</p>'}
    </div>
    ${photos.length ? `<div class="card"><h3>${t('review.fotos')}</h3>
      ${photos.map(p => `
        <div class="item" style="padding:0;border:0">
          <div class="thumb"><img src="${urlFor(p)}" alt=""></div>
          <div class="item-text">${ta('rLeg' + p.photoNumber, leg(p.photoNumber), 2)}</div>
        </div>`).join('')}
    </div>` : ''}
    <div class="card"><label class="field"><span>${t('review.next')}</span>${inp('rNext', ata.proximaVisita)}</label></div>
    <details class="card heard"><summary>${t('review.heard')}</summary>${heard}</details>`;
  show('s-review');
  // o ecrã de progresso não deve ficar no "voltar"
  state.stack = state.stack.filter(s => s !== 's-progress');
}

function readReview() {
  const { ata, timeline } = state.pending;
  const v = id => document.getElementById(id)?.value.trim() ?? '';
  ata.tipo = v('rTipo');
  ata.objeto = v('rObjeto');
  ata.observacoes.forEach((o, i) => { o.tema = v('rTema' + i); o.texto = v('rTexto' + i); });
  ata.pendentes.forEach((p, i) => { p.acao = v('rAcao' + i); p.responsavel = v('rResp' + i); p.prazo = v('rPrazo' + i); });
  for (const p of timeline.filter(m => m.kind === 'photo')) {
    const f = ata.fotografias.find(x => x.numero === p.photoNumber);
    if (f) f.legenda = v('rLeg' + p.photoNumber); else ata.fotografias.push({ numero: p.photoNumber, legenda: v('rLeg' + p.photoNumber) });
  }
  ata.proximaVisita = v('rNext');
  return ata;
}

/** Dados da revisão para o PDF ou o Word (o que está escrito nos campos neste momento). */
async function docInput() {
  const ata = readReview();
  const { numero, visita, timeline } = state.pending;
  return {
    numero, visita, ata,
    photos: timeline.filter(m => m.kind === 'photo').map(m => ({ photoNumber: m.photoNumber, blob: new Blob([m.data], { type: m.mime }) })),
    times: timeline.map(m => m.ts),
    header: state.header,
    logo: await logoDataUrl()
  };
}

/** Cria o PDF a partir da revisão (sem guardar nada). */
async function buildPdf() {
  const input = await docInput();
  return { pdf: await generatePdf(input), ata: input.ata };
}

/** Word: cria o .docx e abre a folha de partilha. Continua na revisão, para se poder criar também o PDF. */
$('#btnReviewWord').onclick = async () => {
  const btn = $('#btnReviewWord');
  btn.disabled = true;
  try {
    await saveReviewEdits();
    const blob = await generateDocx(await docInput());
    const { numero, visita } = state.pending;
    const name = pdfName({ numero, obra: visita.obra, data: visita.data }).replace(/\.pdf$/, '.docx');
    await shareFile(blob, name, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  } catch (e) {
    console.error(e);
    alert(`${t('err.title')}\n\n${e.message || e}`);
  } finally { btn.disabled = false; }
};

/** Guarda as edições da revisão na visita, para não se perderem se a app fechar. */
async function saveReviewEdits() {
  if (!state.pending?.visitId) return;
  const v = (await getVisits()).find(x => x.id === state.pending.visitId);
  if (v?.gen) { v.gen.ata = readReview(); await putVisit(v); }
}

$('#btnReviewPreview').onclick = async () => {
  const btn = $('#btnReviewPreview');
  btn.disabled = true;
  try {
    await saveReviewEdits();
    const { pdf } = await buildPdf();
    const { numero, visita } = state.pending;
    previewPdf(pdf, pdfName({ numero, obra: visita.obra, data: visita.data }), { draft: true });
  } catch (e) {
    console.error(e);
    alert(`${t('err.title')}\n\n${e.message || e}`);
  } finally { btn.disabled = false; }
};

$('#btnReviewEdit').onclick = async () => {
  await saveReviewEdits();
  openVisit(state.pending.visitId);
};

$('#btnMakePdf').onclick = async () => {
  const btn = $('#btnMakePdf');
  btn.disabled = true;
  try {
    const { pdf, ata } = await buildPdf();
    const { numero, replaceId, visita, visitId } = state.pending;
    const record = { id: replaceId || uid(), obra: visita.obra, data: visita.data, numero, ata, pdf: await pdf.arrayBuffer(), created: Date.now() };
    await db.put('atas', record);

    // Visita concluída: os ficheiros já estão no PDF. Ficam até se voltar ao início,
    // para ainda se poderem guardar as fotos e os áudios no telemóvel.
    const v = (await getVisits()).find(x => x.id === visitId);
    if (v) { v.done = true; delete v.gen; await putVisit(v); state.doneVisit = v; }

    state.lastPdf = { blob: pdf, name: pdfName(record) };
    $('#doneSub').textContent = t('done.sub', String(numero).padStart(3, '0'), visita.obra);
    state.stack = ['s-home'];
    show('s-done');
  } catch (e) {
    console.error(e);
    alert(`${t('err.title')}\n\n${e.message || e}`);
  } finally { btn.disabled = false; }
};

// ===================================================================== PDF: partilhar / abrir
const pdfName = r => `Ata ${String(r.numero).padStart(3, '0')} - ${r.obra.replace(/[\\/:*?"<>|]/g, '-')} - ${r.data}.pdf`;

async function shareFile(blob, name, type) {
  const file = new File([blob], name, { type });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  openPdf(blob, name); // sem partilha de ficheiros: descarrega
}
const sharePdf = (blob, name) => shareFile(blob, name, 'application/pdf');

function openPdf(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.target = '_blank';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

$('#btnShare').onclick = () => state.lastPdf && sharePdf(state.lastPdf.blob, state.lastPdf.name);
$('#btnOpenPdf').onclick = () => state.lastPdf && previewPdf(state.lastPdf.blob, state.lastPdf.name);
$('#btnDoneMedia').onclick = () => state.doneVisit && exportMedia(state.doneVisit);
$('#btnDoneHome').onclick = () => home();

// ===================================================================== pré-visualização do PDF
// O PDF é desenhado dentro da app (pdf.js), página a página, sem ser descarregado.
let pdfjsPromise;
function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = new Promise((resolve, reject) => {
      const sc = document.createElement('script');
      sc.src = 'vendor/pdf.min.js';
      sc.onload = () => { window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js'; resolve(window.pdfjsLib); };
      sc.onerror = () => { pdfjsPromise = null; reject(new Error(t('preview.error'))); };
      document.head.appendChild(sc);
    });
  }
  return pdfjsPromise;
}

let previewToken = 0;
async function previewPdf(blob, name, { draft = false } = {}) {
  state.previewPdf = { blob, name };
  const box = $('#pdfPages');
  box.innerHTML = `<p class="muted center">${t('preview.loading')}</p>`;
  $('#previewDraft').hidden = !draft;
  show('s-preview');
  const token = ++previewToken;
  try {
    const lib = await loadPdfJs();
    const doc = await lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
    if (token !== previewToken) return;
    box.innerHTML = '';
    const width = box.clientWidth || 360;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      if (token !== previewToken) return; // abriu-se outra ata entretanto
      const base = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: (width / base.width) * dpr });
      const c = document.createElement('canvas');
      c.className = 'pdf-page';
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      box.appendChild(c);
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    }
    doc.destroy();
  } catch (e) {
    console.error(e);
    if (token === previewToken) box.innerHTML = `<p class="muted center">${esc(t('preview.error'))}</p>`;
  }
}

$('#btnPreviewShare').onclick = () => state.previewPdf && sharePdf(state.previewPdf.blob, state.previewPdf.name);
$('#btnPreviewOpen').onclick = () => state.previewPdf && openPdf(state.previewPdf.blob, state.previewPdf.name);

// ===================================================================== guardar fotos e áudios
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/heif': 'heif', 'image/webp': 'webp',
              'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/mpeg': 'mp3',
              'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/aac': 'aac' };
const extFor = m => m.kind === 'note' ? (/\.docx$/i.test(m.name || '') ? 'docx' : 'txt')
  : EXT[(m.mime || '').split(';')[0]] || (m.kind === 'photo' ? 'jpg' : 'm4a');

/** Fotos e áudios de uma visita, com nomes legíveis: "Obra 2026-11-06 - Foto 01.jpg". */
async function exportMedia(v) {
  const list = sortMedia(await visitMedia(v.id));
  if (!list.length) return toast(t('media.none'));
  const base = `${(v.obra || t('visit.noObra')).replace(/[\\/:*?"<>|]/g, '-')} ${v.data}`;
  let a = 0, n = 0;
  const files = list.map(m => {
    const name = m.kind === 'photo'
      ? `${base} - ${t('media.photo')} ${String(m.photoNumber).padStart(2, '0')}.${extFor(m)}`
      : m.kind === 'note'
      ? `${base} - ${t('media.note')} ${String(++n).padStart(2, '0')}.${extFor(m)}`
      : `${base} - ${t('media.audio')} ${String(++a).padStart(2, '0')} (${hhmm(m.ts).replace(':', 'h')}).${extFor(m)}`;
    return new File([m.data], name, { type: m.mime || 'application/octet-stream' });
  });

  // iPhone: a folha de partilha permite "Guardar imagens" ou "Guardar em Ficheiros"
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); return; }
    catch (e) { if (e.name === 'AbortError') return; console.warn(e); }
  }
  // Sem partilha de ficheiros: descarrega um a um
  for (const f of files) {
    const url = URL.createObjectURL(f);
    const el = document.createElement('a');
    el.href = url; el.download = f.name;
    document.body.appendChild(el); el.click(); el.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    await new Promise(r => setTimeout(r, 400));
  }
}

// ===================================================================== cabeçalho da ata
let defaultLogo;
async function logoDataUrl() {
  const custom = await db.get('kv', 'logo');
  if (custom) return custom;
  if (!defaultLogo) {
    const b = await (await fetch('assets/logo_ata.png')).blob();
    defaultLogo = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(b); });
  }
  return defaultLogo;
}

async function openHeader() {
  const h = state.header;
  $('#hEmpresa').value = h.empresa; $('#hContactos').value = h.contactos;
  $('#hAutor').value = h.autor; $('#hFinal').value = h.textoFinal;
  $('#logoPreview').src = await logoDataUrl();
  $('#btnLogoReset').hidden = !(await db.get('kv', 'logo'));
  show('s-header');
}

$('#btnSaveHeader').onclick = () => {
  state.header = {
    empresa: $('#hEmpresa').value.trim(), contactos: $('#hContactos').value.trim(),
    autor: $('#hAutor').value.trim(), textoFinal: $('#hFinal').value.trim()
  };
  save('header', state.header);
  toast(t('saved'));
  history.back();
};

$('#inLogo').onchange = async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  // Reduz para no máximo 1200 px, mantendo a transparência
  const url = URL.createObjectURL(f);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const s = Math.min(1, 1200 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const data = c.toDataURL('image/png');
    await db.put('kv', data, 'logo');
    $('#logoPreview').src = data;
    $('#btnLogoReset').hidden = false;
  } finally { URL.revokeObjectURL(url); }
};

$('#btnLogoReset').onclick = async () => {
  await db.del('kv', 'logo');
  $('#logoPreview').src = await logoDataUrl();
  $('#btnLogoReset').hidden = true;
};

// ===================================================================== definições
function openSettings() {
  const s = state.settings;
  $('#sGlossary').value = s.glossario;
  markSeg('#segTheme', s.theme); markSeg('#segLang', getLang());
  show('s-settings');
  renderAccount();
}

function markSeg(sel, v) { document.querySelectorAll(sel + ' button').forEach(b => b.classList.toggle('on', b.dataset.v === v)); }

$('#segTheme').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  state.settings.theme = b.dataset.v; save('settings', state.settings);
  markSeg('#segTheme', b.dataset.v); applyTheme();
};
$('#segLang').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  setLang(b.dataset.v); markSeg('#segLang', b.dataset.v); refreshTexts();
};

function readSettingsForm() {
  return { ...state.settings, glossario: $('#sGlossary').value.trim() };
}

$('#btnSaveSettings').onclick = () => {
  state.settings = readSettingsForm();
  save('settings', state.settings);
  toast(t('saved'));
  history.back();
};

// ===================================================================== conta
let lic = null;

/** Cartão "Conta" das Definições: email, atas usadas no ciclo e botões. */
async function renderAccount() {
  const signed = api.hasSession();
  lic = null;
  $('#accEmail').textContent = signed ? api.accountEmail() : '';
  $('#accEmail').hidden = !signed;
  $('#accState').textContent = '';
  $('#btnSignIn').hidden = signed;
  $('#btnSignOut').hidden = !signed;
  $('#btnSubscribe').hidden = $('#btnManage').hidden = true;
  $('#accDevices').hidden = true;
  if (!signed) return;
  try {
    lic = await api.license();
    $('#accEmail').textContent = lic.email;
    if (lic.ativa && lic.bloqueado) {
      $('#accState').textContent = lic.dispositivos.maximo === 1 ? t('err.device1') : t('err.devices', lic.dispositivos.maximo);
    } else if (lic.ativa && lic.plano === 'teste') {
      $('#accState').textContent = t('acc.trial', lic.usadas, lic.limite, fmtDay((lic.fim || '').slice(0, 10)));
    } else if (lic.ativa) {
      $('#accState').textContent = lic.limite != null && lic.renova
        ? t('acc.usage', lic.usadas, lic.limite, fmtDay(lic.renova)) : '';
    } else {
      $('#accState').textContent = t(lic.estado === 'pagamento_falhado' ? 'err.paymentFailed' : 'acc.inactive') + (lic.aviso ? ` ${lic.aviso}.` : '');
    }
    $('#btnManage').hidden = !lic.gerir;
    $('#btnSubscribe').hidden = !lic.assinar;
    renderDevices(lic.dispositivos);
  } catch (e) {
    console.error(e);
    if (e?.isSession) return renderAccount();
    $('#accState').textContent = e.message || String(e);
  }
}

/** Dispositivos da assinatura, com a opção de desativar os outros. */
function renderDevices(d) {
  $('#accDevices').hidden = !d?.lista?.length;
  if (!d?.lista?.length) return;
  $('#accDevicesTitle').textContent = t('acc.devices', d.lista.length, d.maximo);
  $('#accDevicesList').innerHTML = d.lista.map(x => `
    <li class="hist" data-id="${esc(x.id)}">
      <div class="hist-text">
        <strong>${esc(x.nome || t('acc.deviceUnknown'))}</strong>
        <small>${x.atual ? t('acc.deviceThis') : t('acc.deviceSeen', fmtDay((x.visto || '').slice(0, 10)))}</small>
      </div>
      ${x.atual ? '' : `<button class="icon-btn" data-act="remove" aria-label="${t('acc.deviceRemove')}" title="${t('acc.deviceRemove')}">
        <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`}
    </li>`).join('');
}

$('#accDevicesList').onclick = async e => {
  const btn = e.target.closest('button[data-act="remove"]');
  if (!btn) return;
  const id = btn.closest('.hist').dataset.id;
  const nome = btn.closest('.hist').querySelector('strong').textContent;
  if (!confirm(t('acc.deviceRemoveConfirm', nome))) return;
  btn.disabled = true;
  try { await api.removeDevice(id); }
  catch (err) { toast(err.message || String(err), 5000); }
  renderAccount();
};

$('#btnSignIn').onclick = () => openLogin();
$('#btnSignOut').onclick = async () => { await api.signOut(); renderAccount(); };
$('#btnSubscribe').onclick = () => { if (lic?.assinar) window.open(lic.assinar, '_blank', 'noopener'); };
$('#btnManage').onclick = async () => {
  // A janela abre-se já (no iPhone, só um toque direto pode abrir uma janela nova)
  const w = window.open('', '_blank');
  try { const url = await api.portal(); if (w) w.location = url; else location.href = url; }
  catch (e) { w?.close(); toast(e.message || String(e), 5000); }
};
$('#noLoginNotice').onclick = () => openLogin();

// ===================================================================== instalar no telemóvel
// Só aparece no browser do telemóvel, enquanto a app não estiver instalada e o aviso não tiver sido fechado.
let installEvt = null;
const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/.test(navigator.userAgent);
const installClosed = () => { try { return localStorage.getItem('installHint') === '0'; } catch { return false; } };

function showInstall() {
  const el = $('#installNotice');
  let key = null;
  if (!installed() && !installClosed()) {
    if (installEvt) key = 'install.prompt';
    else if (isIOS) key = 'install.ios';
    else if (isAndroid) key = 'install.android';
  }
  el.hidden = !key;
  el.classList.toggle('notice-link', key === 'install.prompt');
  if (key) $('#installText').textContent = t(key);
}

addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; showInstall(); });
addEventListener('appinstalled', () => { installEvt = null; showInstall(); });
$('#installNotice').onclick = async () => {
  if (!installEvt) return;
  const e = installEvt; installEvt = null;
  await e.prompt();
  showInstall();
};
$('#installClose').onclick = ev => {
  ev.stopPropagation();
  try { localStorage.setItem('installHint', '0'); } catch { }
  showInstall();
};

// ===================================================================== entrar
let loginCodeStep = false;

function openLogin() {
  loginCodeStep = false;
  $('#lEmail').value = api.accountEmail();
  $('#lCode').value = '';
  $('#lEmailWrap').hidden = false;
  $('#lCodeWrap').hidden = true;
  $('#loginError').hidden = true;
  $('#btnLoginNext').textContent = t('login.continue');
  show('s-login');
  $('#lEmail').focus();
}

$('#btnLoginNext').onclick = async () => {
  const email = $('#lEmail').value.trim();
  const btn = $('#btnLoginNext');
  $('#loginError').hidden = true;
  btn.disabled = true;
  try {
    if (!loginCodeStep) {
      await api.requestCode(email);
      loginCodeStep = true;
      $('#lEmailWrap').hidden = true;
      $('#lCodeWrap').hidden = false;
      $('#lCodeLabel').textContent = t('login.code', email);
      btn.textContent = t('login.signIn');
      $('#lCode').focus();
    } else {
      await api.signIn(email, $('#lCode').value.trim());
      // Volta ao ecrã anterior; nas Definições, o cartão "Conta" atualiza-se
      window.addEventListener('popstate', () => { if (!$('#s-settings').hidden) renderAccount(); }, { once: true });
      history.back();
    }
  } catch (e) {
    console.error(e);
    $('#loginError').textContent = e.message || String(e);
    $('#loginError').hidden = false;
  } finally { btn.disabled = false; }
};

$('#btnLoginOther').onclick = () => {
  loginCodeStep = false;
  $('#lEmailWrap').hidden = false;
  $('#lCodeWrap').hidden = true;
  $('#loginError').hidden = true;
  $('#btnLoginNext').textContent = t('login.continue');
  $('#lEmail').focus();
};

// ===================================================================== cópia de segurança
// Um ficheiro .json com tudo o que está no telemóvel: atas (com PDF), visitas por gerar (com fotos
// e áudios), cabeçalho, logótipo e definições. A sessão da conta fica de fora.

const toB64 = buf => new Promise((res, rej) => {
  const fr = new FileReader();
  fr.onload = () => res(String(fr.result).split(',')[1] || '');
  fr.onerror = () => rej(fr.error);
  fr.readAsDataURL(new Blob([buf]));
});
const fromB64 = async b64 => (await fetch('data:application/octet-stream;base64,' + b64)).arrayBuffer();

$('#btnBackup').onclick = async () => {
  const btn = $('#btnBackup');
  btn.disabled = true;
  $('#backupResult').textContent = t('backup.working');
  try {
    if (draftDirty) await saveVisitFields();
    const settings = { ...state.settings };
    const atas = await db.all('atas');
    const visits = (await getVisits()).filter(v => !v.done);
    const media = (await db.all('media')).filter(m => visits.some(v => v.id === m.visitId));

    // O ficheiro é montado aos bocados (Blob), para não criar uma única string enorme
    const parts = [JSON.stringify({
      app: 'INGENIII Scribe', kind: 'backup', platform: 'mobile', version: 1, created: Date.now(),
      atasCount: atas.length, visitsCount: visits.length,
      settings, header: state.header, lang: getLang(), logo: (await db.get('kv', 'logo')) || null, visits
    }).slice(0, -1)];
    parts.push(',"atas":[');
    for (let i = 0; i < atas.length; i++) {
      const { pdf, ...rest } = atas[i];
      parts.push((i ? ',' : '') + JSON.stringify({ ...rest, pdf: await toB64(pdf) }));
    }
    parts.push('],"media":[');
    for (let i = 0; i < media.length; i++) {
      const { data, ...rest } = media[i];
      parts.push((i ? ',' : '') + JSON.stringify({ ...rest, data: await toB64(data) }));
    }
    parts.push(']}');

    const name = `Scribe - ${t('backup.fileWord')} ${today()}.json`;
    const file = new File(parts, name, { type: 'application/json' });
    $('#backupResult').textContent = t('backup.done', atas.length, visits.length);
    // iPhone: "Guardar em Ficheiros" (iCloud Drive) na folha de partilha
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return; }
      catch (e) { if (e.name === 'AbortError') return; console.warn(e); }
    }
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (e) {
    console.error(e);
    $('#backupResult').textContent = '';
    alert(`${t('backup.error')}\n\n${e.message || e}`);
  } finally { btn.disabled = false; }
};

$('#inRestore').onchange = async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    $('#backupResult').textContent = t('backup.working');
    let b;
    try { b = JSON.parse(await f.text()); } catch { throw new Error(t('backup.notBackup')); }
    if (b?.app !== 'INGENIII Scribe' || b.kind !== 'backup') throw new Error(t('backup.notBackup'));
    if (b.platform !== 'mobile') throw new Error(t('backup.wrongPlatform'));
    const when = new Date(b.created).toLocaleString(getLang() === 'en' ? 'en-GB' : 'pt-PT', { dateStyle: 'short', timeStyle: 'short' });
    if (!confirm(t('backup.confirm', when, (b.atas || []).length, (b.visits || []).length))) { $('#backupResult').textContent = ''; return; }

    for (const a of b.atas || []) await db.put('atas', { ...a, pdf: await fromB64(a.pdf) });
    for (const m of b.media || []) await db.put('media', { ...m, data: await fromB64(m.data) });
    // Visitas: juntam-se às deste telemóvel (a mesma visita é substituída)
    const mine = await getVisits();
    const merged = [...mine.filter(v => !(b.visits || []).some(x => x.id === v.id)), ...(b.visits || [])];
    await db.put('kv', merged, 'visits');
    if (b.logo) await db.put('kv', b.logo, 'logo');
    if (b.header) { state.header = { ...DEFAULT_HEADER, ...b.header }; save('header', state.header); }
    if (b.settings) {
      state.settings = cleanSettings({ ...DEFAULT_SETTINGS, ...b.settings });
      save('settings', state.settings);
    }
    if (b.lang) setLang(b.lang);

    applyTheme(); refreshTexts();
    $('#backupResult').textContent = '';
    alert(t('backup.restored', (b.atas || []).length, (b.visits || []).length));
    home();
  } catch (err) {
    console.error(err);
    $('#backupResult').textContent = '';
    alert(`${t('backup.error')}\n\n${err.message || err}`);
  }
};

$('#btnWipe').onclick = async () => {
  if (!confirm(t('set.wipeConfirm'))) return;
  await Promise.all(['media', 'atas', 'kv'].map(s => db.clear(s)));
  localStorage.removeItem('settings'); localStorage.removeItem('header');
  state.settings = { ...DEFAULT_SETTINGS }; state.header = { ...DEFAULT_HEADER }; state.visit = null;
  applyTheme(); home();
};

// ===================================================================== arranque
window.addEventListener('unhandledrejection', e => { console.error(e.reason); toast(String(e.reason?.message || e.reason), 6000); });
window.addEventListener('error', e => toast(String(e.message), 6000));

applyTheme();
applyI18n();
history.replaceState({ id: 's-home' }, '');
show('s-home', { push: false });
recoverRecording().then(migrateVisits).then(renderHome);
requestPersistence();
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });
