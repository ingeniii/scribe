// Gera o PDF da ata no próprio telemóvel.
// O cabeçalho, a obra, os presentes e as notas são colocados aqui por regras fixas:
// nunca passam pela IA (ver ai.js).

const M = 20;              // margem lateral (mm)
const W = 210 - 2 * M;     // largura útil
const TOP = 38;            // início do conteúdo (abaixo do cabeçalho)
const BOTTOM = 278;        // fim do conteúdo (acima do rodapé)
const INK = [26, 26, 26], MUTED = [102, 102, 102], LINE = [158, 158, 158], SHADE = [237, 237, 237];

/**
 * @param {object} o
 *  numero, visita {obra, data (yyyy-mm-dd), presentes, notas}, ata (da IA),
 *  photos [{photoNumber, blob}], times [timestamps], header {empresa, contactos, autor, textoFinal}, logo (dataURL)
 */
export async function generatePdf(o) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  const { numero, visita, ata, header } = o;
  const num = String(numero).padStart(3, '0');
  let y = TOP;

  const ensure = h => { if (y + h > BOTTOM) { doc.addPage(); y = TOP; } };

  const para = (text, { size = 10, bold = false, color = INK, gap = 2.5, indent = 0 } = {}) => {
    doc.setFont('helvetica', bold ? 'bold' : 'normal');
    doc.setFontSize(size);
    doc.setTextColor(...color);
    const lh = size * 0.42;
    for (const line of doc.splitTextToSize(clean(text), W - indent)) {
      ensure(lh);
      doc.text(line, M + indent, y + lh * 0.8);
      y += lh;
    }
    y += gap;
  };

  let sec = 1;
  const isVisit = /visita|vistoria|inspe|fiscaliza/i.test(o.ata.tipo || '');
  const heading = title => {
    ensure(16);
    y += 4;
    doc.setFont('helvetica', 'bold'); doc.setFontSize(11.5); doc.setTextColor(...INK);
    doc.text(clean(title.toUpperCase()), M, y + 4.5);
    y += 6.5;
    doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.line(M, y, M + W, y);
    y += 3.5;
  };

  const table = (head, rows, widths, opts = {}) => {
    doc.autoTable({
      startY: y,
      head: head ? [head.map(clean)] : undefined,
      body: rows.map(r => r.map(c => clean(c ?? ''))),
      margin: { left: M, right: M, top: TOP, bottom: 297 - BOTTOM },
      theme: 'grid',
      styles: { font: 'helvetica', fontSize: 9, textColor: INK, lineColor: LINE, lineWidth: 0.2, cellPadding: 1.8, valign: 'middle' },
      headStyles: { fillColor: SHADE, textColor: INK, fontStyle: 'bold' },
      columnStyles: Object.fromEntries(widths.map((w, i) => [i, { cellWidth: W * w / 100 }])),
      rowPageBreak: 'avoid',
      ...opts
    });
    y = doc.lastAutoTable.finalY + 4;
  };

  // ---------- Título
  doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.setTextColor(...INK);
  // Título conforme o tipo de encontro identificado pela IA (e confirmado na revisão)
  const tipo = (ata.tipo || '').trim();
  const titulo = tipo ? `ATA DE ${tipo.toLocaleUpperCase('pt-PT')} N.º ${num}` : `ATA N.º ${num}`;
  doc.text(clean(titulo), 105, y + 6, { align: 'center', maxWidth: W });
  y += 12;
  doc.setFont('helvetica', 'normal'); doc.setFontSize(12); doc.setTextColor(...MUTED);
  doc.text(clean(visita.obra), 105, y + 3, { align: 'center' });
  y += 11;

  // ---------- Identificação
  const times = o.times || [];
  const horas = times.length ? `${hhmm(Math.min(...times))} – ${hhmm(Math.max(...times))}` : '—';
  const ident = [['Obra / Assunto', visita.obra], ['Data', longDate(visita.data)], ['Hora', horas]];
  if (header.autor) ident.push(['Elaborada por', header.autor]);
  table(null, ident, [28, 72], { columnStyles: { 0: { cellWidth: W * 0.28, fillColor: SHADE }, 1: { cellWidth: W * 0.72 } } });

  // ---------- Objeto
  if (ata.objeto) { heading(`${sec++}. Objeto`); para(ata.objeto); }

  // ---------- Presentes: o que foi escrito na app tem prioridade (não passa pela IA)
  let presentes = parsePresentes(visita.presentes);
  if (!presentes.length) presentes = ata.presentes;
  if (presentes.length) {
    heading(`${sec++}. Presentes`);
    table(['Nome', 'Entidade / Função'], presentes.map(p => [p.nome, p.entidade]), [55, 45]);
  }

  // ---------- Pendentes anteriores
  if (ata.pendentesAnteriores.length) {
    heading(`${sec++}. Ponto de situação dos pendentes anteriores`);
    table(['Pendente', 'Estado', 'Observações'], ata.pendentesAnteriores.map(p => [p.acao, p.estado, p.observacao]), [45, 17, 38]);
  }

  // ---------- Observações e decisões
  if (ata.observacoes.length) {
    const s = sec++;
    heading(`${s}. ${isVisit ? 'Observações e decisões' : 'Assuntos tratados e deliberações'}`);
    ata.observacoes.forEach((ob, i) => {
      ensure(14);
      para(`${s}.${i + 1}. ${ob.tema}`, { bold: true, gap: 1 });
      para(ob.texto, { gap: 3.5 });
    });
  }

  // ---------- Notas adicionais (texto da app, tal como foi escrito)
  if (visita.notas?.trim()) {
    heading(`${sec++}. Notas adicionais`);
    visita.notas.split('\n').map(l => l.trim()).filter(Boolean).forEach(l => para(l));
  }

  // ---------- Pendentes
  heading(`${sec++}. Pendentes`);
  if (ata.pendentes.length)
    table(['N.º', 'Ação', 'Responsável', 'Prazo'], ata.pendentes.map((p, i) => [String(i + 1), p.acao, p.responsavel, p.prazo]), [8, 52, 22, 18]);
  else para('Não foram registados pendentes.');

  // ---------- Próxima visita
  if (ata.proximaVisita) {
    heading(`${sec++}. ${isVisit ? 'Próxima visita' : /reuni/i.test(tipo) ? 'Próxima reunião' : 'Próximo encontro'}`);
    para(ata.proximaVisita);
  }

  // ---------- Fecho
  if (header.textoFinal) { y += 3; para(header.textoFinal); }

  // ---------- Registo fotográfico (2 por linha)
  if (o.photos?.length) {
    doc.addPage(); y = TOP;
    heading(`${sec++}. Registo fotográfico`);
    const colW = (W - 8) / 2, boxH = 62;
    for (let i = 0; i < o.photos.length; i += 2) {
      ensure(boxH + 16);
      let rowH = 0;
      for (let j = 0; j < 2 && i + j < o.photos.length; j++) {
        const ph = o.photos[i + j];
        const img = await jpegForPdf(ph.blob);
        let w = colW, h = colW * img.h / img.w;
        if (h > boxH) { h = boxH; w = boxH * img.w / img.h; }
        const x = M + j * (colW + 8) + (colW - w) / 2;
        doc.addImage(img.dataUrl, 'JPEG', x, y, w, h, undefined, 'FAST');

        const leg = ata.fotografias.find(f => f.numero === ph.photoNumber)?.legenda || '';
        doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...INK);
        const cap = doc.splitTextToSize(clean(`Fotografia n.º ${ph.photoNumber}${leg ? ' – ' + leg : ''}`), colW);
        cap.forEach((l, k) => doc.text(l, M + j * (colW + 8) + colW / 2, y + h + 4.5 + k * 3.6, { align: 'center' }));
        rowH = Math.max(rowH, h + 6 + cap.length * 3.6);
      }
      y += rowH + 6;
    }
  }

  // ---------- Cabeçalho e rodapé em todas as páginas
  const logo = o.logo ? await imageInfo(o.logo) : null;
  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p);
    if (logo) {
      let h = 11, w = h * logo.w / logo.h;
      if (w > 60) { w = 60; h = w * logo.h / logo.w; }
      doc.addImage(o.logo, logo.type, M, 12 + (11 - h) / 2, w, h, 'logo', 'FAST');
    }
    let hy = 14.5;
    doc.setTextColor(...INK);
    if (header.empresa) { doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.text(clean(header.empresa), M + W, hy, { align: 'right' }); hy += 3.8; }
    doc.setFont('helvetica', 'normal'); doc.setFontSize(7.5); doc.setTextColor(...MUTED);
    for (const l of (header.contactos || '').split('\n').map(s => s.trim()).filter(Boolean)) {
      doc.text(clean(l), M + W, hy, { align: 'right' }); hy += 3.2;
    }
    doc.setDrawColor(...LINE); doc.setLineWidth(0.3);
    doc.line(M, 27, M + W, 27);

    doc.line(M, 284, M + W, 284);
    doc.setFontSize(7.5); doc.setTextColor(...MUTED);
    doc.text(clean(`Ata n.º ${num} – ${visita.obra} – ${shortDate(visita.data)}`), M, 288.5);
    doc.text(`Página ${p} de ${pages}`, M + W, 288.5, { align: 'right' });
  }

  return doc.output('blob');
}

/** "Sr. Rui (empreiteiro), Eng.ª Ana (fiscalização)", "Nome - Entidade" ou um por linha. */
export function parsePresentes(text) {
  if (!text?.trim()) return [];
  const parts = []; let cur = '', depth = 0;
  for (const c of text) {
    if (c === '(') depth++;
    if (c === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && (c === ',' || c === ';' || c === '\n')) { parts.push(cur); cur = ''; }
    else if (c !== '\r') cur += c;
  }
  parts.push(cur);
  return parts.map(s => s.trim()).filter(Boolean).map(raw => {
    let nome = raw, entidade = '';
    const open = raw.indexOf('(');
    if (open > 0 && raw.endsWith(')')) { nome = raw.slice(0, open).trim(); entidade = raw.slice(open + 1, -1).trim(); }
    else {
      for (const sep of [' – ', ' — ', ' - ']) {
        const i = raw.indexOf(sep);
        if (i > 0) { nome = raw.slice(0, i).trim(); entidade = raw.slice(i + sep.length).trim(); break; }
      }
    }
    if (entidade) entidade = entidade[0].toLocaleUpperCase('pt-PT') + entidade.slice(1);
    return { nome, entidade };
  });
}

// ------------------------------------------------------------------ utilitários

/** As fontes base do PDF só têm caracteres latinos: troca os restantes por equivalentes. */
function clean(s) {
  return String(s ?? '')
    .replace(/[‐‑‒−]/g, '-').replace(/[≥]/g, '>=').replace(/[≤]/g, '<=').replace(/[→]/g, '->')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\u00A0-\u00FF\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026\u20AC]/g, '');
}

const hhmm = ts => new Date(ts).toTimeString().slice(0, 5);
const shortDate = iso => iso.split('-').reverse().join('/');
function longDate(iso) {
  const s = new Intl.DateTimeFormat('pt-PT', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
    .format(new Date(iso + 'T12:00:00'));
  return s[0].toUpperCase() + s.slice(1);
}

async function loadImage(src) {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}

/** Reduz a fotografia (máx. 1600 px) e converte em JPEG para o PDF ficar leve. */
async function jpegForPdf(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    return { dataUrl: c.toDataURL('image/jpeg', 0.8), w: c.width, h: c.height };
  } finally { URL.revokeObjectURL(url); }
}

async function imageInfo(dataUrl) {
  const img = await loadImage(dataUrl);
  return { w: img.naturalWidth, h: img.naturalHeight, type: dataUrl.startsWith('data:image/png') ? 'PNG' : 'JPEG' };
}
