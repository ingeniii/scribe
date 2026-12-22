// Texto enviado à IA e leitura da ata devolvida. A IA (Groq e Claude) é chamada através do
// servidor INGENIII (api.js), que guarda as chaves.
//
// REGRA DE PRIVACIDADE — o que sai do telemóvel para a IA:
//   • os áudios (para transcrição) e as transcrições, com a hora de cada um;
//   • o texto dos ficheiros de notas (.txt ou Word) que a pessoa adicionou à visita, com a hora;
//   • a indicação "foi tirada a Fotografia n.º X" a uma dada hora (a imagem NÃO é enviada);
//   • a data do encontro (só para converter "sexta-feira" numa data concreta);
//   • os pendentes da ata anterior (que já resultaram de áudios anteriores);
//   • o glossário das Definições, se estiver preenchido.
// NUNCA é enviado: obra, empresa, contactos, autor, presentes, notas adicionais, logótipo, fotografias.
// Esses dados entram no PDF diretamente, no telemóvel (pdf.js).
// A garantia é estrutural: buildPrompt() não recebe esses dados.

import { t } from './i18n.js';

export class AiError extends Error { }

/**
 * Texto exato enviado à IA para a redação. Só recebe dados que podem sair do telemóvel:
 * data da visita, linha temporal (transcrições + marcadores de fotos), pendentes anteriores, glossário.
 */
export function buildPrompt(dataVisita, timeline, previous, glossario) {
  const dias = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
  const d = new Date(dataVisita + 'T12:00:00');
  const L = [`Data do encontro: ${dias[d.getDay()]}, ${fmtDate(d)}`];
  const glos = (glossario || '').replace(/\r/g, '').split('\n').map(s => s.trim()).filter(Boolean).join('; ');
  if (glos) L.push(`Glossário (grafia correta de termos e nomes): ${glos}`);

  if (previous?.ata?.pendentes?.length) {
    L.push('', 'PENDENTES DO ENCONTRO ANTERIOR:');
    for (const p of previous.ata.pendentes) L.push(`- ${p.acao} | Responsável: ${p.responsavel} | Prazo: ${p.prazo}`);
  }

  L.push('', 'REGISTO DO ENCONTRO (por ordem cronológica):');
  let n = 1, e = 1;
  for (const it of timeline) {
    L.push('');
    if (it.kind === 'audio') {
      L.push(`[${hhmm(it.ts)}] Nota de voz ${n++} — transcrição automática:`);
      L.push(it.transcript?.trim() || '(sem conteúdo audível)');
    } else if (it.kind === 'note') {
      L.push(`[${hhmm(it.ts)}] Notas escritas ${e++}:`);
      L.push(it.text?.trim() || '(vazio)');
    } else {
      L.push(`[${hhmm(it.ts)}] (Foi tirada a Fotografia n.º ${it.photoNumber}.)`);
    }
  }
  L.push('', 'Redige agora a ata, respondendo apenas com o JSON pedido.');
  return L.join('\n');
}

export function parseAta(text) {
  let clean = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = clean.indexOf('{'), b = clean.lastIndexOf('}');
  if (a < 0 || b <= a) throw new AiError(t('err.format'));
  const o = JSON.parse(clean.slice(a, b + 1));
  const arr = v => Array.isArray(v) ? v : [];
  return {
    tipo: String(o.tipo || '').trim(),
    objeto: o.objeto || '',
    presentes: arr(o.presentes).map(p => ({ nome: p.nome || '', entidade: p.entidade || '' })),
    observacoes: arr(o.observacoes).map(x => ({ tema: x.tema || '', texto: x.texto || '', fotos: arr(x.fotos) })),
    pendentes: arr(o.pendentes).map(x => ({ acao: x.acao || '', responsavel: x.responsavel || '', prazo: x.prazo || '' })),
    pendentesAnteriores: arr(o.pendentesAnteriores).map(x => ({ acao: x.acao || '', estado: x.estado || '', observacao: x.observacao || '' })),
    fotografias: arr(o.fotografias).map(x => ({ numero: Number(x.numero) || 0, legenda: x.legenda || '' })),
    proximaVisita: o.proximoEncontro || o.proximaVisita || '',
    notasRevisao: arr(o.notasRevisao).map(String)
  };
}

export function collapseRepeats(text) {
  const out = [];
  for (const s of text.split(/(?<=[.!?…])\s+/)) {
    const x = s.trim();
    if (x && x.toLowerCase() !== out[out.length - 1]?.toLowerCase()) out.push(x);
  }
  return out.join(' ');
}

export const hhmm = ts => new Date(ts).toTimeString().slice(0, 5);
export const fmtDate = d => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
