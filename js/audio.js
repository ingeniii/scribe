// Gravação de notas de voz dentro da app e preparação do áudio para a IA.
//
// O som do microfone é captado diretamente (Web Audio) e guardado em WAV mono a 16 kHz.
// Isto evita os problemas do gravador do iPhone (ficheiros aos bocados que não se conseguem
// ler por inteiro) e não tem limite de duração. Cerca de 2 MB por minuto.

const RATE = 16000;

/** Mantém o ecrã ligado. Usa a Wake Lock API e, como reforço no iPhone, um vídeo invisível em ciclo. */
class KeepAwake {
  constructor() { this.lock = null; this.video = null; }

  /** Tem de ser chamado diretamente a partir de um toque do utilizador. */
  start() {
    if (!this.video) {
      const v = document.createElement('video');
      v.src = 'assets/keepawake.mp4';
      v.muted = true; v.loop = true; v.playsInline = true;
      v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
      Object.assign(v.style, { position: 'fixed', width: '1px', height: '1px', opacity: '0.01', pointerEvents: 'none', bottom: '0', left: '0' });
      document.body.appendChild(v);
      this.video = v;
    }
    this.video.play().catch(() => { });
    this.#requestLock();
    document.addEventListener('visibilitychange', this.#onVisible);
  }

  stop() {
    document.removeEventListener('visibilitychange', this.#onVisible);
    try { this.lock?.release(); } catch { }
    this.lock = null;
    this.video?.pause();
  }

  #onVisible = () => { if (document.visibilityState === 'visible') { this.#requestLock(); this.video?.play().catch(() => { }); } };
  async #requestLock() { try { this.lock = await navigator.wakeLock?.request('screen'); } catch { } }
}

export class Recorder {
  constructor() {
    this.awake = new KeepAwake();
    this.reset();
    /** Chamado a cada ~4 s com o bocado novo (Int16Array), para guardar no telemóvel durante a gravação. */
    this.onSegment = null;
    /** Chamado quando o microfone deixa de estar disponível (não é possível continuar). */
    this.onInterrupted = null;
    /** Chamado quando a gravação esteve em pausa forçada (ecrã bloqueado, chamada) e foi retomada. */
    this.onResumed = null;
  }

  reset() {
    this.ctx = null; this.stream = null; this.src = null; this.proc = null; this.sink = null;
    this.segments = []; this.pending = []; this.pendingLen = 0;
    this.samples = 0; this.pos = 0; this.startedAt = 0; this.wasSuspended = false;
  }

  static supported() {
    return !!(navigator.mediaDevices?.getUserMedia && (window.AudioContext || window.webkitAudioContext));
  }

  get recording() { return !!this.ctx; }
  get seconds() { return this.samples / RATE; }

  /** Tem de ser chamado diretamente a partir de um toque (o iPhone exige-o para o áudio e o ecrã). */
  async start() {
    this.reset();
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    const resumed = this.ctx.resume();
    this.awake.start();

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
      });
      await resumed;
    } catch (e) {
      this.#teardown();
      throw e;
    }

    this.ratio = this.ctx.sampleRate / RATE;
    this.src = this.ctx.createMediaStreamSource(this.stream);
    this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
    this.sink = this.ctx.createGain();
    this.sink.gain.value = 0; // não reproduz o microfone nos altifalantes
    this.src.connect(this.proc);
    this.proc.connect(this.sink);
    this.sink.connect(this.ctx.destination);
    this.proc.onaudioprocess = e => this.#push(e.inputBuffer.getChannelData(0));

    // Microfone perdido (ex.: outra app tomou conta dele): não dá para continuar
    this.stream.getAudioTracks()[0].onended = () => this.onInterrupted?.();

    // Pausa forçada pelo sistema (ecrã bloqueado, chamada): tenta retomar ao voltar à app
    this.ctx.onstatechange = () => { if (this.ctx && this.ctx.state !== 'running') this.wasSuspended = true; };
    document.addEventListener('visibilitychange', this.#onVisible);

    this.startedAt = Date.now();
    this.flushTimer = setInterval(() => this.#flush(), 4000);
  }

  /** Termina e devolve { blob (WAV), mime, startedAt, duration }. Nunca fica "pendurado". */
  async stop() {
    this.#flush();
    const out = {
      blob: encodeWav(this.segments, RATE),
      mime: 'audio/wav',
      startedAt: this.startedAt,
      duration: this.seconds
    };
    this.#teardown();
    return out;
  }

  // Reduz para 16 kHz fazendo a média de cada janela (filtra o ruído agudo)
  #push(input) {
    const r = this.ratio;
    const out = new Int16Array(Math.ceil(input.length / r) + 1);
    let n = 0, pos = this.pos;
    while (pos + r <= input.length) {
      const a = Math.floor(pos), b = Math.max(a + 1, Math.floor(pos + r));
      let sum = 0;
      for (let k = a; k < b; k++) sum += input[k];
      const s = Math.max(-1, Math.min(1, sum / (b - a)));
      out[n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      pos += r;
    }
    this.pos = Math.max(0, pos - input.length);
    if (n) { this.pending.push(out.subarray(0, n)); this.pendingLen += n; this.samples += n; }
  }

  #flush() {
    if (!this.pendingLen) return;
    const seg = new Int16Array(this.pendingLen);
    let o = 0;
    for (const p of this.pending) { seg.set(p, o); o += p.length; }
    this.pending = []; this.pendingLen = 0;
    this.segments.push(seg);
    this.onSegment?.(seg, this.segments.length - 1);
  }

  #onVisible = async () => {
    if (document.visibilityState !== 'visible' || !this.ctx) return;
    if (this.ctx.state !== 'running') { try { await this.ctx.resume(); } catch { } }
    if (this.wasSuspended && this.ctx.state === 'running') { this.wasSuspended = false; this.onResumed?.(); }
  };

  #teardown() {
    clearInterval(this.flushTimer);
    document.removeEventListener('visibilitychange', this.#onVisible);
    try { this.proc && (this.proc.onaudioprocess = null); } catch { }
    try { this.src?.disconnect(); this.proc?.disconnect(); this.sink?.disconnect(); } catch { }
    try { this.stream?.getTracks().forEach(t => t.stop()); } catch { }
    try { this.ctx?.close(); } catch { }
    this.awake.stop();
    this.ctx = null;
  }
}

/** WAV PCM 16 bits mono a partir de bocados Int16Array. */
export function encodeWav(segments, rate = RATE) {
  const len = segments.reduce((s, x) => s + x.length, 0);
  const head = new DataView(new ArrayBuffer(44));
  const str = (o, s) => [...s].forEach((c, i) => head.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); head.setUint32(4, 36 + len * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); head.setUint32(16, 16, true); head.setUint16(20, 1, true); head.setUint16(22, 1, true);
  head.setUint32(24, rate, true); head.setUint32(28, rate * 2, true); head.setUint16(32, 2, true); head.setUint16(34, 16, true);
  str(36, 'data'); head.setUint32(40, len * 2, true);
  return new Blob([head.buffer, ...segments], { type: 'audio/wav' });
}

/**
 * Prepara um áudio para a IA: WAV mono 16 kHz, em partes de no máximo `maxSeconds`
 * (cada pedido tem um limite de tamanho). As gravações da própria app já estão neste formato
 * e são só divididas; outros ficheiros (ex.: Memos de Voz) são convertidos.
 */
export async function toWavParts(blob, maxSeconds = 8 * 60) {
  const own = await ownWav(blob);
  if (own) {
    const step = maxSeconds * RATE * 2, parts = [];
    for (let o = 0; o < own.dataLen; o += step) {
      const chunk = new Int16Array(await blob.slice(44 + o, 44 + Math.min(own.dataLen, o + step)).arrayBuffer());
      parts.push({ blob: encodeWav([chunk]), mime: 'audio/wav' });
    }
    return parts.length ? parts : [{ blob, mime: 'audio/wav' }];
  }

  let decoded;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    ctx.close?.();
  } catch {
    return [{ blob, mime: blob.type || 'audio/mp4' }];
  }

  const frames = Math.ceil(decoded.duration * RATE);
  const off = new OfflineAudioContext(1, Math.max(1, frames), RATE);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const mono = (await off.startRendering()).getChannelData(0);

  const parts = [];
  const step = maxSeconds * RATE;
  for (let i = 0; i < mono.length; i += step) {
    const f = mono.subarray(i, Math.min(mono.length, i + step));
    const pcm = new Int16Array(f.length);
    for (let k = 0; k < f.length; k++) { const s = Math.max(-1, Math.min(1, f[k])); pcm[k] = s < 0 ? s * 0x8000 : s * 0x7fff; }
    parts.push({ blob: encodeWav([pcm]), mime: 'audio/wav' });
  }
  return parts;
}

/** Duração de um áudio em segundos (0 se não for possível ler). */
export async function audioDuration(blob) {
  const own = await ownWav(blob);
  if (own) return own.dataLen / (RATE * 2);
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    ctx.close?.();
    return decoded.duration;
  } catch { return 0; }
}

/** É um WAV PCM 16 bits mono 16 kHz com cabeçalho simples (como os gravados pela app)? */
async function ownWav(blob) {
  if (blob.size < 44) return null;
  const v = new DataView(await blob.slice(0, 44).arrayBuffer());
  const tag = o => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE' || tag(36) !== 'data') return null;
  if (v.getUint16(20, true) !== 1 || v.getUint16(22, true) !== 1 || v.getUint32(24, true) !== RATE || v.getUint16(34, true) !== 16) return null;
  return { dataLen: Math.min(v.getUint32(40, true), blob.size - 44) & ~1 };
}

export function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
}
