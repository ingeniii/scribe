// Gera a ata em Word (.docx) no próprio telemóvel, com o mesmo conteúdo e a mesma ordem do PDF.
// O cabeçalho, a obra, os presentes e as notas são colocados aqui por regras fixas: nunca passam pela IA.
// A biblioteca docx só é carregada na primeira vez que se cria um Word.
import { parsePresentes } from './pdf.js';

const FONT = 'Arial';
const INK = '1A1A1A', MUTED = '666666', LINE = '9E9E9E', SHADE = 'EDEDED';
const mm = v => Math.round(v * 56.6929);          // mm → twips
const px = v => Math.round(v * 96 / 25.4);         // mm → píxeis (imagens)
const W = mm(170);                                  // largura útil (A4 com margens de 20 mm)

let libPromise;
function loadDocx() {
  if (!libPromise) {
    libPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/docx.min.js';
      s.onload = () => resolve(window.docx);
      s.onerror = () => { libPromise = null; reject(new Error('Não foi possível carregar o gerador de Word.')); };
      document.head.appendChild(s);
    });
  }
  return libPromise;
}

/**
 * @param {object} o  igual ao generatePdf:
 *  numero, visita {obra, data, presentes, notas}, ata, photos [{photoNumber, blob}], times, header, logo (dataURL)
 * @returns {Promise<Blob>}
 */
export async function generateDocx(o) {
  const D = await loadDocx();
  const { numero, visita, ata, header } = o;
  const num = String(numero).padStart(3, '0');
  const body = [];

  // ------------------------------------------------------------ peças
  const run = (text, { size = 10, bold = false, color = INK } = {}) =>
    String(text ?? '').split('\n').map((line, i) => new D.TextRun({ text: line, break: i ? 1 : 0, font: FONT, size: size * 2, bold, color }));

  const para = (text, opts = {}) => new D.Paragraph({
    children: run(text, opts),
    alignment: opts.align,
    keepNext: opts.keepNext,
    spacing: { after: opts.after ?? 140, line: 276 }
  });

  const border = { style: D.BorderStyle.SINGLE, size: 4, color: LINE };
  const borders = { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border };
  const none = { style: D.BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const noBorders = { top: none, bottom: none, left: none, right: none, insideHorizontal: none, insideVertical: none };

  const cell = (text, width, { bold = false, shade = false } = {}) => new D.TableCell({
    width: { size: width, type: D.WidthType.DXA },
    shading: shade ? { type: D.ShadingType.CLEAR, color: 'auto', fill: SHADE } : undefined,
    margins: { top: 60, bottom: 60, left: 100, right: 100 },
    verticalAlign: D.VerticalAlign.CENTER,
    children: [new D.Paragraph({ children: run(text, { size: 9, bold }) })]
  });

  const table = (head, rows, pct, { firstColShade = false } = {}) => {
    const widths = pct.map(p => Math.round(W * p / 100));
    const trs = [];
    if (head) trs.push(new D.TableRow({ tableHeader: true, cantSplit: true,
      children: head.map((h, i) => cell(h, widths[i], { bold: true, shade: true })) }));
    for (const r of rows) trs.push(new D.TableRow({ cantSplit: true,
      children: r.map((c, i) => cell(c ?? '', widths[i], { shade: firstColShade && i === 0 })) }));
    body.push(new D.Table({ width: { size: W, type: D.WidthType.DXA }, columnWidths: widths,
      layout: D.TableLayoutType.FIXED, borders, rows: trs }));
    body.push(new D.Paragraph({ spacing: { after: 80 }, children: [] }));
  };

  let sec = 1;
  const heading = (title, { pageBreak = false } = {}) => body.push(new D.Paragraph({
    children: run(title.toLocaleUpperCase('pt-PT'), { size: 11.5, bold: true }),
    keepNext: true,
    pageBreakBefore: pageBreak,
    spacing: { before: 240, after: 120 },
    border: { bottom: { style: D.BorderStyle.SINGLE, size: 6, color: LINE, space: 2 } }
  }));

  // ------------------------------------------------------------ título
  const isVisit = /visita|vistoria|inspe|fiscaliza/i.test(ata.tipo || '');
  const tipo = (ata.tipo || '').trim();
  const titulo = tipo ? `ATA DE ${tipo.toLocaleUpperCase('pt-PT')} N.º ${num}` : `ATA N.º ${num}`;
  body.push(para(titulo, { size: 16, bold: true, align: D.AlignmentType.CENTER, after: 60 }));
  body.push(para(visita.obra, { size: 12, color: MUTED, align: D.AlignmentType.CENTER, after: 240 }));

  // ------------------------------------------------------------ identificação
  const times = o.times || [];
  const horas = times.length ? `${hhmm(Math.min(...times))} – ${hhmm(Math.max(...times))}` : '—';
  const ident = [['Obra / Assunto', visita.obra], ['Data', longDate(visita.data)], ['Hora', horas]];
  if (header.autor) ident.push(['Elaborada por', header.autor]);
  table(null, ident, [28, 72], { firstColShade: true });

  // ------------------------------------------------------------ secções (mesma ordem do PDF)
  if (ata.objeto) { heading(`${sec++}. Objeto`); body.push(para(ata.objeto)); }

  let presentes = parsePresentes(visita.presentes);
  if (!presentes.length) presentes = ata.presentes || [];
  if (presentes.length) {
    heading(`${sec++}. Presentes`);
    table(['Nome', 'Entidade / Função'], presentes.map(p => [p.nome, p.entidade]), [55, 45]);
  }

  if (ata.pendentesAnteriores?.length) {
    heading(`${sec++}. Ponto de situação dos pendentes anteriores`);
    table(['Pendente', 'Estado', 'Observações'], ata.pendentesAnteriores.map(p => [p.acao, p.estado, p.observacao]), [45, 17, 38]);
  }

  if (ata.observacoes?.length) {
    const s = sec++;
    heading(`${s}. ${isVisit ? 'Observações e decisões' : 'Assuntos tratados e deliberações'}`);
    ata.observacoes.forEach((ob, i) => {
      body.push(para(`${s}.${i + 1}. ${ob.tema}`, { bold: true, after: 40, keepNext: true }));
      body.push(para(ob.texto, { after: 180 }));
    });
  }

  if (visita.notas?.trim()) {
    heading(`${sec++}. Notas adicionais`);
    visita.notas.split('\n').map(l => l.trim()).filter(Boolean).forEach(l => body.push(para(l)));
  }

  heading(`${sec++}. Pendentes`);
  if (ata.pendentes?.length)
    table(['N.º', 'Ação', 'Responsável', 'Prazo'], ata.pendentes.map((p, i) => [String(i + 1), p.acao, p.responsavel, p.prazo]), [8, 52, 22, 18]);
  else body.push(para('Não foram registados pendentes.'));

  if (ata.proximaVisita) {
    heading(`${sec++}. ${isVisit ? 'Próxima visita' : /reuni/i.test(tipo) ? 'Próxima reunião' : 'Próximo encontro'}`);
    body.push(para(ata.proximaVisita));
  }

  if (header.textoFinal) body.push(new D.Paragraph({ spacing: { before: 160 }, children: run(header.textoFinal) }));

  // ------------------------------------------------------------ registo fotográfico (2 por linha)
  if (o.photos?.length) {
    heading(`${sec++}. Registo fotográfico`, { pageBreak: true });
    const colW = (170 - 8) / 2, boxH = 62;
    const colTw = Math.round(W / 2);
    const rows = [];
    for (let i = 0; i < o.photos.length; i += 2) {
      const cells = [];
      for (let j = 0; j < 2; j++) {
        const ph = o.photos[i + j];
        if (!ph) { cells.push(new D.TableCell({ width: { size: colTw, type: D.WidthType.DXA }, children: [new D.Paragraph({ children: [] })] })); continue; }
        const img = await jpegBytes(ph.blob);
        let w = colW, h = colW * img.h / img.w;
        if (h > boxH) { h = boxH; w = boxH * img.w / img.h; }
        const leg = (ata.fotografias || []).find(f => f.numero === ph.photoNumber)?.legenda || '';
        cells.push(new D.TableCell({
          width: { size: colTw, type: D.WidthType.DXA },
          margins: { top: 80, bottom: 160, left: 80, right: 80 },
          children: [
            new D.Paragraph({ alignment: D.AlignmentType.CENTER, keepNext: true,
              children: [new D.ImageRun({ data: img.bytes, transformation: { width: px(w), height: px(h) } })] }),
            new D.Paragraph({ alignment: D.AlignmentType.CENTER, spacing: { before: 60 },
              children: run(`Fotografia n.º ${ph.photoNumber}${leg ? ' – ' + leg : ''}`, { size: 8.5 }) })
          ]
        }));
      }
      rows.push(new D.TableRow({ cantSplit: true, children: cells }));
    }
    body.push(new D.Table({ width: { size: W, type: D.WidthType.DXA }, columnWidths: [colTw, W - colTw],
      layout: D.TableLayoutType.FIXED, borders: noBorders, rows }));
  }

  // ------------------------------------------------------------ cabeçalho e rodapé (todas as páginas)
  const right = [];
  if (header.empresa) right.push(new D.Paragraph({ alignment: D.AlignmentType.RIGHT, children: run(header.empresa, { size: 9, bold: true }) }));
  for (const l of (header.contactos || '').split('\n').map(s => s.trim()).filter(Boolean))
    right.push(new D.Paragraph({ alignment: D.AlignmentType.RIGHT, children: run(l, { size: 7.5, color: MUTED }) }));
  if (!right.length) right.push(new D.Paragraph({ children: [] }));

  const left = [];
  if (o.logo) {
    const logo = await logoBytes(o.logo);
    let h = 11, w = h * logo.w / logo.h;
    if (w > 60) { w = 60; h = w * logo.h / logo.w; }
    left.push(new D.Paragraph({ children: [new D.ImageRun({ data: logo.bytes, transformation: { width: px(w), height: px(h) } })] }));
  } else left.push(new D.Paragraph({ children: [] }));

  const half = Math.round(W / 2);
  const headerDoc = new D.Header({
    children: [
      new D.Table({ width: { size: W, type: D.WidthType.DXA }, columnWidths: [half, W - half], layout: D.TableLayoutType.FIXED,
        borders: noBorders,
        rows: [new D.TableRow({ children: [
          new D.TableCell({ width: { size: half, type: D.WidthType.DXA }, verticalAlign: D.VerticalAlign.CENTER, children: left }),
          new D.TableCell({ width: { size: W - half, type: D.WidthType.DXA }, verticalAlign: D.VerticalAlign.CENTER, children: right })
        ] })] }),
      new D.Paragraph({ spacing: { before: 60 }, border: { bottom: { style: D.BorderStyle.SINGLE, size: 6, color: LINE, space: 1 } }, children: [] })
    ]
  });

  const footerDoc = new D.Footer({
    children: [new D.Paragraph({
      border: { top: { style: D.BorderStyle.SINGLE, size: 6, color: LINE, space: 4 } },
      tabStops: [{ type: D.TabStopType.RIGHT, position: W }],
      style: 'RodapeAta', // estilo com letra pequena: alguns leitores usam-no nos números de página
      children: [
        new D.TextRun({ text: `Ata n.º ${num} – ${visita.obra} – ${shortDate(visita.data)}`, font: FONT, size: 15, color: MUTED }),
        // Cada número de página num run próprio, para ficar com o mesmo tamanho do texto
        ...[['\tPágina '], [D.PageNumber.CURRENT], [' de '], [D.PageNumber.TOTAL_PAGES]]
          .map(children => new D.TextRun({ children, font: FONT, size: 15, color: MUTED }))
      ]
    })]
  });

  const doc = new D.Document({
    creator: header.autor || 'INGENIII Scribe',
    title: titulo,
    styles: {
      default: { document: { run: { font: FONT, size: 20, color: INK } } },
      paragraphStyles: [{ id: 'RodapeAta', name: 'Rodapé da ata', basedOn: 'Normal', run: { font: FONT, size: 15, color: MUTED } }]
    },
    sections: [{
      properties: {
        page: {
          size: { width: 11906, height: 16838 },
          margin: { top: mm(34), bottom: mm(24), left: mm(20), right: mm(20), header: mm(10), footer: mm(9) }
        }
      },
      headers: { default: headerDoc },
      footers: { default: footerDoc },
      children: body
    }]
  });

  const blob = await D.Packer.toBlob(doc);
  return new Blob([blob], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
}

// ------------------------------------------------------------------ utilitários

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

const dataUrlBytes = async url => new Uint8Array(await (await fetch(url)).arrayBuffer());

/** Fotografia reduzida (máx. 1600 px) em JPEG, como no PDF. */
async function jpegBytes(blob) {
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
    return { bytes: await dataUrlBytes(c.toDataURL('image/jpeg', 0.8)), w: c.width, h: c.height };
  } finally { URL.revokeObjectURL(url); }
}

/** Logótipo em PNG ou JPEG (o Word não aceita outros formatos, como SVG ou WebP). */
async function logoBytes(dataUrl) {
  const img = await loadImage(dataUrl);
  const w = img.naturalWidth || 400, h = img.naturalHeight || 100;
  if (/^data:image\/(png|jpe?g);/i.test(dataUrl)) return { bytes: await dataUrlBytes(dataUrl), w, h };
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d').drawImage(img, 0, 0, w, h);
  return { bytes: await dataUrlBytes(c.toDataURL('image/png')), w, h };
}
