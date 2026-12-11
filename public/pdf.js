// Generador mínimo de PDF (texto y tablas, sin dependencias) para que el reporte del día
// se pueda descargar también sin internet. Una página A4, fuente Helvetica estándar.

const PDF_PAGE = { width: 595, height: 842, margin: 40 };
const PDF_REPLACEMENTS = { "—": "-", "–": "-", "×": "x", "−": "-", "’": "'", "‘": "'", "“": '"', "”": '"', "…": "...", "●": "*", "→": "->", "·": "-", "≈": "~" };

// PDF solo entiende bytes: se pasa a Latin-1 (cubre acentos y ñ) y lo demás se sustituye.
function pdfText(value) {
  return String(value ?? "").replace(/[^\x00-\xff]/g, (char) => PDF_REPLACEMENTS[char] || "?");
}

function pdfEscape(value) {
  return pdfText(value).replace(/[\\()]/g, "\\$&").replace(/[\r\n]+/g, " ");
}

// Ancho aproximado de Helvetica: suficiente para alinear columnas y recortar con "…".
function pdfWidth(text, size, bold = false) {
  let units = 0;
  for (const char of pdfText(text)) {
    if ("iljtf.,:;'| !".includes(char)) units += 0.28;
    else if ("mwMW@".includes(char)) units += 0.82;
    else if (char >= "A" && char <= "Z") units += 0.67;
    else if (char >= "0" && char <= "9") units += 0.556;
    else units += 0.52;
  }
  return units * size * (bold ? 1.06 : 1);
}

function pdfFit(text, maxWidth, size, bold = false) {
  let value = pdfText(text);
  if (pdfWidth(value, size, bold) <= maxWidth) return value;
  while (value.length > 1 && pdfWidth(`${value}...`, size, bold) > maxWidth) value = value.slice(0, -1);
  return `${value.trimEnd()}...`;
}

// `blocks`: { type: "title" | "subtitle" | "heading" | "text" | "gap" | "table" | "metrics" }
//   table:   { columns: [{ label, width (peso), num }], rows: [[...]], foot?: [...] }
//   metrics: { items: [{ label, value }] }
function buildPdf(blocks, { footer = "" } = {}) {
  const { width, height, margin } = PDF_PAGE;
  const usable = width - margin * 2;
  const pages = [];
  let ops = [];
  let y = 0;

  const newPage = () => {
    ops = [];
    pages.push(ops);
    y = height - margin;
  };
  const ensure = (needed) => { if (y - needed < margin + 18) newPage(); };
  const color = (r, g, b, stroke = false) => ops.push(`${r} ${g} ${b} ${stroke ? "RG" : "rg"}`);
  const rect = (x, top, w, h) => ops.push(`${x} ${top - h} ${w} ${h} re f`);
  const text = (value, x, baseline, size, bold = false) =>
    ops.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${x.toFixed(2)} ${baseline.toFixed(2)} Td (${pdfEscape(value)}) Tj ET`);

  newPage();

  for (const block of blocks) {
    if (block.type === "title") {
      color(0.05, 0.16, 0.27);
      rect(0, height, width, 74);
      color(1, 1, 1);
      text(block.text, margin, height - 38, 20, true);
      color(0.62, 0.84, 0.9);
      if (block.sub) text(block.sub, margin, height - 58, 10);
      y = height - 74 - 22;
    } else if (block.type === "heading") {
      ensure(40);
      y -= 8;
      color(0.08, 0.6, 0.7);
      rect(margin, y, 3, 14);
      color(0.05, 0.16, 0.27);
      text(block.text, margin + 9, y - 11, 12, true);
      y -= 24;
    } else if (block.type === "text") {
      ensure(16);
      color(0.35, 0.4, 0.46);
      text(pdfFit(block.text, usable, 9), margin, y - 9, 9);
      y -= 15;
    } else if (block.type === "gap") {
      y -= block.size || 10;
    } else if (block.type === "metrics") {
      ensure(54);
      const gap = 8;
      const cell = (usable - gap * (block.items.length - 1)) / block.items.length;
      block.items.forEach((item, index) => {
        const x = margin + index * (cell + gap);
        color(0.93, 0.96, 0.98);
        rect(x, y, cell, 46);
        color(0.08, 0.6, 0.7);
        rect(x, y, 3, 46);
        color(0.4, 0.46, 0.52);
        text(pdfFit(item.label, cell - 16, 8), x + 10, y - 15, 8);
        color(0.05, 0.16, 0.27);
        text(pdfFit(item.value, cell - 16, 13, true), x + 10, y - 35, 13, true);
      });
      y -= 58;
    } else if (block.type === "table") {
      const weights = block.columns.map((column) => column.width || 1);
      const total = weights.reduce((sum, weight) => sum + weight, 0);
      const widths = weights.map((weight) => (usable * weight) / total);
      const size = 8.5;
      const rowHeight = 16;
      const cellX = (index, value, bold) => {
        const pad = 5;
        const shown = pdfFit(value, widths[index] - pad * 2, size, bold);
        const start = widths.slice(0, index).reduce((sum, w) => sum + w, 0);
        return block.columns[index].num
          ? margin + start + widths[index] - pad - pdfWidth(shown, size, bold)
          : margin + start + pad;
      };
      const drawRow = (cells, { head = false, foot = false, zebra = false } = {}) => {
        ensure(rowHeight);
        if (head) { color(0.05, 0.16, 0.27); rect(margin, y, usable, rowHeight); }
        else if (foot) { color(0.86, 0.93, 0.95); rect(margin, y, usable, rowHeight); }
        else if (zebra) { color(0.955, 0.972, 0.985); rect(margin, y, usable, rowHeight); }
        if (head) color(1, 1, 1); else color(0.1, 0.14, 0.2);
        cells.forEach((value, index) => text(pdfFit(value, widths[index] - 10, size, head || foot), cellX(index, value, head || foot), y - 11.5, size, head || foot));
        y -= rowHeight;
      };

      if (block.rows.length === 0) {
        ensure(20);
        color(0.45, 0.5, 0.56);
        text(block.empty || "Sin datos.", margin + 5, y - 11, 9);
        y -= 22;
      } else {
        const header = block.columns.map((column) => String(column.label).toUpperCase());
        drawRow(header, { head: true });
        block.rows.forEach((row, index) => {
          // Si salta de página, la cabecera se repite.
          if (y - rowHeight < margin + 18) { newPage(); drawRow(header, { head: true }); }
          drawRow(row, { zebra: index % 2 === 1 });
        });
        if (block.foot) drawRow(block.foot, { foot: true });
        y -= 8;
      }
    }
  }

  // ---- ensamblado del archivo ----
  const objects = [];
  const add = (body) => { objects.push(body); return objects.length; };

  add("<< /Type /Catalog /Pages 2 0 R >>");
  add(""); // Pages: se completa abajo
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");

  const pageIds = [];
  pages.forEach((pageOps, index) => {
    const footerOps = [
      "0.55 0.6 0.66 rg",
      `BT /F1 8 Tf ${margin} 24 Td (${pdfEscape(footer)}) Tj ET`,
      `BT /F1 8 Tf ${width - margin - 60} 24 Td (${pdfEscape(`Página ${index + 1} de ${pages.length}`)}) Tj ET`
    ];
    const stream = [...pageOps, ...footerOps].join("\n");
    const contentId = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    pageIds.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`));
  });
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  let file = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(file.length);
    file += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((offset) => { file += `${String(offset).padStart(10, "0")} 00000 n \n`; });
  file += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;

  // Todo el contenido ya es Latin-1: un carácter == un byte.
  const bytes = new Uint8Array(file.length);
  for (let i = 0; i < file.length; i += 1) bytes[i] = file.charCodeAt(i) & 0xff;
  return new Blob([bytes], { type: "application/pdf" });
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
