// Notas escritas (.txt ou Word .docx): lê o texto no próprio dispositivo.
// O texto das notas é enviado à IA para a redação, como as transcrições (ver buildPrompt em ai.js).

/** É um ficheiro de notas? */
export const isNoteFile = f => /\.(txt|docx)$/i.test(f.name)
  || f.type === 'text/plain'
  || f.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** Texto de um ficheiro .txt ou .docx. */
export async function readNote(file) {
  const buf = await file.arrayBuffer();
  const isDocx = /\.docx$/i.test(file.name) || file.type.includes('wordprocessingml');
  const text = isDocx ? await docxText(buf) : decodeText(buf);
  return text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** .txt em UTF-8 (com ou sem BOM); se não for UTF-8 válido, Windows-1252 (Bloco de Notas antigo). */
function decodeText(buf) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\uFEFF/, ''); }
  catch { return new TextDecoder('windows-1252').decode(buf); }
}

/** Texto do documento Word: lê word/document.xml dentro do .docx (que é um ZIP). */
async function docxText(buf) {
  const xml = await zipEntry(new Uint8Array(buf), 'word/document.xml');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const out = [];
  for (const p of doc.getElementsByTagNameNS(W, 'p')) {
    let line = '';
    for (const n of p.getElementsByTagNameNS(W, '*')) {
      if (n.localName === 't') line += n.textContent;
      else if (n.localName === 'tab') line += '\t';
      else if (n.localName === 'br' || n.localName === 'cr') line += '\n';
    }
    // Listas com marcadores ou números: um travessão no início
    if (p.getElementsByTagNameNS(W, 'numPr').length && line.trim()) line = '- ' + line;
    out.push(line);
  }
  return out.join('\n');
}

/** Conteúdo (texto) de um ficheiro dentro de um ZIP. */
async function zipEntry(bytes, name) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Fim do diretório central (procura de trás para a frente)
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('docx');
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  for (let k = 0; k < count; k++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true);
    const size = v.getUint32(p + 20, true);
    const nLen = v.getUint16(p + 28, true), xLen = v.getUint16(p + 30, true), cLen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const entry = dec.decode(bytes.subarray(p + 46, p + 46 + nLen));
    if (entry === name) {
      const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
      const data = bytes.subarray(start, start + size);
      if (method === 0) return dec.decode(data);
      if (method !== 8) throw new Error('docx');
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return await new Response(stream).text();
    }
    p += 46 + nLen + xLen + cLen;
  }
  throw new Error('docx');
}
