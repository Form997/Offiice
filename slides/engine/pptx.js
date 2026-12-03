/**
 * HAI ĐẤT SLIDES — Pure Client-Side PPTX (ISO/IEC 29500 PresentationML OOXML) Exporter
 * Zero external dependencies, zero CDN, 100% offline & compatible with Browser + Node.js.
 * Logical 16:9 canvas: 960 x 540 px -> 9,144,000 x 5,143,500 EMU (10" x 5.625", 1 px = 9525 EMU)
 */

import { SLIDE_WIDTH, SLIDE_HEIGHT, getTheme, normalizeDeck, isSafeImageSrc } from "./deck.js";

const EMU_PER_PX = 9525; // 914400 / 96
const SLIDE_CX = SLIDE_WIDTH * EMU_PER_PX;  // 9144000
const SLIDE_CY = SLIDE_HEIGHT * EMU_PER_PX; // 5143500

const enc = new TextEncoder();

// ---------- XML & Color Helpers ----------
export function escapeXml(str) {
  return String(str ?? "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(Number(n) || 0)));
}

function toHex2(n) {
  return clampByte(n).toString(16).padStart(2, "0").toUpperCase();
}

/**
 * Parse CSS color (#rgb, #rrggbb, rgb(...), rgba(...)) -> { hex: "RRGGBB", alpha: 0..100000 } | null
 */
export function parseCssColor(input) {
  if (typeof input !== "string") return null;
  const s = input.trim();
  if (!s || s === "transparent" || s === "none") return null;

  const hex6 = /^#([0-9a-f]{6})$/i.exec(s);
  if (hex6) return { hex: hex6[1].toUpperCase(), alpha: 100000 };

  const hex3 = /^#([0-9a-f]{3})$/i.exec(s);
  if (hex3) {
    const [r, g, b] = hex3[1].toUpperCase();
    return { hex: `${r}${r}${g}${g}${b}${b}`, alpha: 100000 };
  }

  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(s);
  if (rgba) {
    const hex = toHex2(rgba[1]) + toHex2(rgba[2]) + toHex2(rgba[3]);
    const a = rgba[4] !== undefined ? Math.max(0, Math.min(1, parseFloat(rgba[4]))) : 1;
    return { hex, alpha: Math.round(a * 100000) };
  }
  return null;
}

function srgbXml(colorObj) {
  if (!colorObj) return "";
  if (colorObj.alpha < 100000) {
    return `<a:srgbClr val="${colorObj.hex}"><a:alpha val="${colorObj.alpha}"/></a:srgbClr>`;
  }
  return `<a:srgbClr val="${colorObj.hex}"/>`;
}

function solidFillXml(cssColor) {
  const c = parseCssColor(cssColor);
  return c ? `<a:solidFill>${srgbXml(c)}</a:solidFill>` : `<a:noFill/>`;
}

/**
 * Parse a simple CSS linear-gradient(deg, #c1 0%, #c2 100%) for OOXML slide background.
 */
function backgroundXml(slideBg, theme) {
  const raw = slideBg || theme.bgGradient || theme.bg;
  const gradMatch = /linear-gradient\(\s*([\d.]+)deg\s*,\s*(#[0-9a-f]{3,6}|rgba?\([^)]+\))[^,]*,\s*(#[0-9a-f]{3,6}|rgba?\([^)]+\))/i.exec(raw);
  if (gradMatch) {
    const cssDeg = parseFloat(gradMatch[1]) || 135;
    // CSS 0deg is bottom-to-top; OOXML 0deg is left-to-right (clockwise)
    const ooxmlDeg = ((cssDeg - 90) % 360 + 360) % 360;
    const ang = Math.round(ooxmlDeg * 60000);
    const c1 = parseCssColor(gradMatch[2]);
    const c2 = parseCssColor(gradMatch[3]);
    if (c1 && c2) {
      return `<p:bg><p:bgPr><a:gradFill><a:gsLst><a:gs pos="0">${srgbXml(c1)}</a:gs><a:gs pos="100000">${srgbXml(c2)}</a:gs></a:gsLst><a:lin ang="${ang}" scaled="1"/></a:gradFill><a:effectLst/></p:bgPr></p:bg>`;
    }
  }
  const solid = parseCssColor(slideBg) || parseCssColor(theme.bg) || { hex: "123B31", alpha: 100000 };
  return `<p:bg><p:bgPr><a:solidFill>${srgbXml(solid)}</a:solidFill><a:effectLst/></p:bgPr></p:bg>`;
}

// ---------- Pure-JS ZIP Store Writer (CRC32 + Store) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u16(v) { return [v & 0xff, (v >>> 8) & 0xff]; }
function u32(v) { return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]; }

export function buildZipStore(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of files) {
    const nameBytes = enc.encode(name);
    const dataBytes = typeof data === "string" ? enc.encode(data) : new Uint8Array(data);
    const crc = crc32(dataBytes);
    const flags = 0x0800; // UTF-8 filename

    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    local.set([
      ...u32(0x04034b50), ...u16(20), ...u16(flags), ...u16(0),
      ...u16(0), ...u16(0), ...u32(crc), ...u32(dataBytes.length), ...u32(dataBytes.length),
      ...u16(nameBytes.length), ...u16(0),
    ], 0);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    central.set([
      ...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(flags), ...u16(0),
      ...u16(0), ...u16(0), ...u32(crc), ...u32(dataBytes.length), ...u32(dataBytes.length),
      ...u16(nameBytes.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
      ...u32(0), ...u32(offset),
    ], 0);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  eocd.set([
    ...u32(0x06054b50), ...u16(0), ...u16(0),
    ...u16(files.length), ...u16(files.length),
    ...u32(centralSize), ...u32(offset), ...u16(0),
  ], 0);

  const total = offset + centralSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of localParts) { out.set(p, pos); pos += p.length; }
  for (const p of centralParts) { out.set(p, pos); pos += p.length; }
  out.set(eocd, pos);
  return out;
}

// ---------- Base64 Decoder (Browser & Node compatible) ----------
function decodeBase64(b64) {
  const clean = b64.replace(/\s+/g, "");
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(clean, "base64"));
  }
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function parseDataImage(src) {
  if (!isSafeImageSrc(src)) return null;
  const m = /^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);base64,([a-z0-9+/=\s]+)$/i.exec(src.trim());
  if (!m) return null;
  const rawType = m[1].toLowerCase();
  const ext = rawType === "jpeg" ? "jpg" : rawType === "svg+xml" ? "svg" : rawType;
  const mime = rawType === "jpg" ? "image/jpeg" : `image/${rawType}`;
  return { ext, mime, bytes: decodeBase64(m[2]) };
}

// ---------- Slide Element OOXML Builders ----------
function emu(px) {
  return Math.max(0, Math.round((Number(px) || 0) * EMU_PER_PX));
}

function ptHundredths(fontSizePx) {
  return Math.max(800, Math.round((Number(fontSizePx) || 20) * 75));
}

function alignAttr(align) {
  if (align === "center") return "ctr";
  if (align === "right") return "r";
  return "l";
}

function paragraphsXml(text, { fontSize, bold, italic, align, colorCss, fallbackHex }) {
  const lines = String(text ?? "").split(/\r?\n/);
  const sz = ptHundredths(fontSize);
  const algn = alignAttr(align);
  const c = parseCssColor(colorCss) || { hex: fallbackHex, alpha: 100000 };
  const bAttr = bold ? ` b="1"` : "";
  const iAttr = italic ? ` i="1"` : "";
  const rPr = `<a:rPr lang="vi-VN" sz="${sz}"${bAttr}${iAttr} dirty="0"><a:solidFill>${srgbXml(c)}</a:solidFill><a:latin typeface="Arial"/><a:cs typeface="Arial"/></a:rPr>`;

  return lines.map(line => {
    if (!line) {
      return `<a:p><a:pPr algn="${algn}"/><a:endParaRPr lang="vi-VN" sz="${sz}"/></a:p>`;
    }
    return `<a:p><a:pPr algn="${algn}"/><a:r>${rPr}<a:t>${escapeXml(line)}</a:t></a:r></a:p>`;
  }).join("");
}

function buildTextShapeXml(el, idNum, theme) {
  const x = emu(el.x), y = emu(el.y), cx = emu(el.w), cy = emu(el.h);
  const fillXml = el.bg && el.bg !== "transparent" ? solidFillXml(el.bg) : `<a:noFill/>`;
  const colorCss = el.color || (el.role === "title" ? theme.titleColor : theme.textColor);
  const paras = paragraphsXml(el.text, {
    fontSize: el.fontSize,
    bold: el.bold,
    italic: el.italic,
    align: el.align,
    colorCss,
    fallbackHex: "FFFFFF",
  });

  return `<p:sp>
    <p:nvSpPr>
      <p:cNvPr id="${idNum}" name="Text ${idNum}"/>
      <p:cNvSpPr txBox="1"/>
      <p:nvPr/>
    </p:nvSpPr>
    <p:spPr>
      <a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
      <a:prstGeom prst="${el.bg && el.bg !== "transparent" ? "roundRect" : "rect"}"><a:avLst/></a:prstGeom>
      ${fillXml}
      <a:ln><a:noFill/></a:ln>
    </p:spPr>
    <p:txBody>
      <a:bodyPr wrap="square" lIns="114300" tIns="76200" rIns="114300" bIns="76200" anchor="t"/>
      <a:lstStyle/>
      ${paras}
    </p:txBody>
  </p:sp>`;
}

function buildShapeXml(el, idNum, theme) {
  const x = emu(el.x), y = emu(el.y), cx = emu(el.w), cy = emu(el.h);
  const isLine = el.shape === "line";
  const prst = el.shape === "circle"
    ? "ellipse"
    : (el.shape === "rounded" || el.shape === "pill" || isLine)
      ? "roundRect"
      : "rect";
  const avLst = el.shape === "pill"
    ? `<a:avLst><a:gd name="adj" fmla="val 50000"/></a:avLst>`
    : el.shape === "rounded"
      ? `<a:avLst><a:gd name="adj" fmla="val 12000"/></a:avLst>`
      : `<a:avLst/>`;

  const fillCss = el.bg || (isLine ? theme.accent : theme.shapeBg);
  const borderCss = isLine ? null : (el.borderColor || theme.shapeBorder);
  const borderObj = parseCssColor(borderCss);
  const lnXml = borderObj
    ? `<a:ln w="19050"><a:solidFill>${srgbXml(borderObj)}</a:solidFill></a:ln>`
    : `<a:ln><a:noFill/></a:ln>`;

  const colorCss = el.color || theme.titleColor;
  const paras = isLine
    ? `<a:p><a:endParaRPr lang="vi-VN"/></a:p>`
    : paragraphsXml(el.text, {
        fontSize: el.fontSize,
        bold: el.bold,
        italic: el.italic,
        align: el.align || "center",
        colorCss,
        fallbackHex: "FFFFFF",
      });

  return `<p:sp>
    <p:nvSpPr>
      <p:cNvPr id="${idNum}" name="Shape ${idNum}"/>
      <p:cNvSpPr/>
      <p:nvPr/>
    </p:nvSpPr>
    <p:spPr>
      <a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
      <a:prstGeom prst="${prst}">${avLst}</a:prstGeom>
      ${solidFillXml(fillCss)}
      ${lnXml}
    </p:spPr>
    <p:txBody>
      <a:bodyPr wrap="square" lIns="114300" tIns="76200" rIns="114300" bIns="76200" anchor="ctr"/>
      <a:lstStyle/>
      ${paras}
    </p:txBody>
  </p:sp>`;
}

function buildPictureXml(el, idNum, relId) {
  const x = emu(el.x), y = emu(el.y), cx = emu(el.w), cy = emu(el.h);
  const prst = (el.radius || 0) >= 8 ? "roundRect" : "rect";
  return `<p:pic>
    <p:nvPicPr>
      <p:cNvPr id="${idNum}" name="${escapeXml(el.alt || `Image ${idNum}`)}"/>
      <p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr>
      <p:nvPr/>
    </p:nvPicPr>
    <p:blipFill>
      <a:blip r:embed="${relId}"/>
      <a:stretch><a:fillRect/></a:stretch>
    </p:blipFill>
    <p:spPr>
      <a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
      <a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom>
    </p:spPr>
  </p:pic>`;
}

function buildTableXml(el, idNum, theme) {
  const x = emu(el.x), y = emu(el.y), cx = emu(el.w), cy = emu(el.h);
  const rows = Array.isArray(el.data) && el.data.length ? el.data : [[""]];
  const colCount = Math.max(1, ...rows.map(r => r.length));
  const colW = Math.max(91440, Math.round(cx / colCount));
  const rowH = Math.max(91440, Math.round(cy / rows.length));
  const borderObj = parseCssColor(theme.tableBorder) || { hex: "CCCCCC", alpha: 100000 };
  const borderLn = `<a:solidFill>${srgbXml(borderObj)}</a:solidFill>`;

  const gridCols = Array.from({ length: colCount }, () => `<a:gridCol w="${colW}"/>`).join("");
  const trs = rows.map((row, ri) => {
    const isHead = ri === 0;
    const bgCss = isHead ? theme.tableHeadBg : theme.tableBg;
    const txtCss = isHead ? theme.titleColor : theme.textColor;
    const tcs = Array.from({ length: colCount }, (_, ci) => {
      const val = row[ci] ?? "";
      const paras = paragraphsXml(val, {
        fontSize: el.fontSize || 16,
        bold: isHead,
        italic: false,
        align: "left",
        colorCss: txtCss,
        fallbackHex: "FFFFFF",
      });
      return `<a:tc>
        <a:txBody><a:bodyPr wrap="square" anchor="ctr"/><a:lstStyle/>${paras}</a:txBody>
        <a:tcPr marL="76200" marR="76200" marT="45720" marB="45720" anchor="ctr">
          <a:lnL w="12700">${borderLn}</a:lnL>
          <a:lnR w="12700">${borderLn}</a:lnR>
          <a:lnT w="12700">${borderLn}</a:lnT>
          <a:lnB w="12700">${borderLn}</a:lnB>
          ${solidFillXml(bgCss)}
        </a:tcPr>
      </a:tc>`;
    }).join("");
    return `<a:tr h="${rowH}">${tcs}</a:tr>`;
  }).join("");

  return `<p:graphicFrame>
    <p:nvGraphicFramePr>
      <p:cNvPr id="${idNum}" name="Table ${idNum}"/>
      <p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr>
      <p:nvPr/>
    </p:nvGraphicFramePr>
    <p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></p:xfrm>
    <a:graphic>
      <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
        <a:tbl>
          <a:tblPr firstRow="1" bandRow="0"/>
          <a:tblGrid>${gridCols}</a:tblGrid>
          ${trs}
        </a:tbl>
      </a:graphicData>
    </a:graphic>
  </p:graphicFrame>`;
}

function transitionXml(transitionName) {
  switch (transitionName) {
    case "fade": return `<p:transition spd="med"><p:fade/></p:transition>`;
    case "slide": return `<p:transition spd="med"><p:push dir="l"/></p:transition>`;
    case "slide-up": return `<p:transition spd="med"><p:push dir="u"/></p:transition>`;
    case "zoom": return `<p:transition spd="med"><p:zoom dir="in"/></p:transition>`;
    case "wipe": return `<p:transition spd="med"><p:wipe dir="l"/></p:transition>`;
    case "flip": return `<p:transition spd="med"><p:cover dir="l"/></p:transition>`;
    default: return "";
  }
}

function notesSlideXml(notesText) {
  const paras = paragraphsXml(notesText, {
    fontSize: 16,
    bold: false,
    italic: false,
    align: "left",
    colorCss: "#000000",
    fallbackHex: "000000",
  });
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:notes>`;
}

// ---------- Main Export Function ----------
/**
 * Export a HAI ĐẤT SLIDES deck to a standards-compliant 16:9 .pptx Uint8Array.
 * @param {object} deck
 * @returns {Uint8Array}
 */
export function exportDeckToPptx(deck) {
  const safeDeck = normalizeDeck(deck);
  const theme = getTheme(safeDeck.theme);
  const nowIso = new Date().toISOString();

  const files = [];
  const mediaTypes = new Map(); // ext -> mime
  let mediaSeq = 0;

  const slideOverrides = [];
  const notesOverrides = [];
  const presRels = [
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>`,
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps" Target="presProps.xml"/>`,
    `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps" Target="viewProps.xml"/>`,
    `<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>`,
    `<Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/>`,
  ];
  const sldIdLst = [];
  let hasAnyNotes = false;

  safeDeck.slides.forEach((slide, idx) => {
    const slideNum = idx + 1;
    const presRelId = `rId${slideNum + 5}`;
    presRels.push(`<Relationship Id="${presRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${slideNum}.xml"/>`);
    sldIdLst.push(`<p:sldId id="${256 + idx}" r:id="${presRelId}"/>`);
    slideOverrides.push(`<Override PartName="/ppt/slides/slide${slideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);

    const slideRels = [
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`,
    ];
    let slideRelSeq = 1;
    let shapeIdSeq = 2;
    const shapesXml = [];

    for (const el of slide.elements) {
      if (el.type === "text") {
        shapesXml.push(buildTextShapeXml(el, shapeIdSeq++, theme));
      } else if (el.type === "shape") {
        shapesXml.push(buildShapeXml(el, shapeIdSeq++, theme));
      } else if (el.type === "table") {
        shapesXml.push(buildTableXml(el, shapeIdSeq++, theme));
      } else if (el.type === "image") {
        const parsed = parseDataImage(el.src);
        if (!parsed) continue;
        mediaSeq += 1;
        const mediaName = `image${mediaSeq}.${parsed.ext}`;
        mediaTypes.set(parsed.ext, parsed.mime);
        files.push({ name: `ppt/media/${mediaName}`, data: parsed.bytes });
        slideRelSeq += 1;
        const rId = `rId${slideRelSeq}`;
        slideRels.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${mediaName}"/>`);
        shapesXml.push(buildPictureXml(el, shapeIdSeq++, rId));
      }
    }

    const notesText = String(slide.notes || "").trim();
    if (notesText) {
      hasAnyNotes = true;
      slideRelSeq += 1;
      const notesRelId = `rId${slideRelSeq}`;
      slideRels.push(`<Relationship Id="${notesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${slideNum}.xml"/>`);
      notesOverrides.push(`<Override PartName="/ppt/notesSlides/notesSlide${slideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`);
      files.push({
        name: `ppt/notesSlides/notesSlide${slideNum}.xml`,
        data: notesSlideXml(notesText),
      });
      files.push({
        name: `ppt/notesSlides/_rels/notesSlide${slideNum}.xml.rels`,
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/slide${slideNum}.xml"/>
</Relationships>`,
      });
    }

    const effectiveTransition = slide.transition || safeDeck.transition;
    const transXml = transitionXml(effectiveTransition);

    const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    ${backgroundXml(slide.bg, theme)}
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      ${shapesXml.join("\n      ")}
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
  ${transXml}
</p:sld>`;

    files.push({ name: `ppt/slides/slide${slideNum}.xml`, data: slideXml });
    files.push({
      name: `ppt/slides/_rels/slide${slideNum}.xml.rels`,
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${slideRels.join("\n  ")}
</Relationships>`,
    });
  });

  const mediaDefaults = [...mediaTypes.entries()]
    .map(([ext, mime]) => `<Default Extension="${ext}" ContentType="${mime}"/>`)
    .join("\n  ");

  files.push({
    name: "[Content_Types].xml",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${mediaDefaults}
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
  <Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>
  <Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>
  <Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
  ${slideOverrides.join("\n  ")}
  ${hasAnyNotes ? notesOverrides.join("\n  ") : ""}
</Types>`,
  });

  files.push({
    name: "_rels/.rels",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`,
  });

  files.push({
    name: "docProps/core.xml",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(safeDeck.title)}</dc:title>
  <dc:creator>HAI ĐẤT SLIDES</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:modified>
</cp:coreProperties>`,
  });

  files.push({
    name: "docProps/app.xml",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>HAI ĐẤT SLIDES V2 Studio</Application>
  <PresentationFormat>Widescreen</PresentationFormat>
  <Slides>${safeDeck.slides.length}</Slides>
</Properties>`,
  });

  files.push({
    name: "ppt/presentation.xml",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>${sldIdLst.join("")}</p:sldIdLst>
  <p:sldSz cx="${SLIDE_CX}" cy="${SLIDE_CY}" type="screen16x9"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`,
  });

  files.push({
    name: "ppt/_rels/presentation.xml.rels",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${presRels.join("\n  ")}
</Relationships>`,
  });

  files.push({
    name: "ppt/slideMasters/slideMaster1.xml",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`,
  });

  files.push({
    name: "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`,
  });

  files.push({
    name: "ppt/slideLayouts/slideLayout1.xml",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">
  <p:cSld name="Blank">
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`,
  });

  files.push({
    name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`,
  });

  const accentHex = (parseCssColor(theme.accent)?.hex) || "1F7A58";
  files.push({
    name: "ppt/theme/theme1.xml",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="HAI DAT Theme">
  <a:themeElements>
    <a:clrScheme name="HAI DAT">
      <a:dk1><a:srgbClr val="172923"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="173B32"/></a:dk2>
      <a:lt2><a:srgbClr val="EEF3EF"/></a:lt2>
      <a:accent1><a:srgbClr val="${accentHex}"/></a:accent1>
      <a:accent2><a:srgbClr val="215847"/></a:accent2>
      <a:accent3><a:srgbClr val="38BDF8"/></a:accent3>
      <a:accent4><a:srgbClr val="F59E0B"/></a:accent4>
      <a:accent5><a:srgbClr val="10B981"/></a:accent5>
      <a:accent6><a:srgbClr val="6366F1"/></a:accent6>
      <a:hlink><a:srgbClr val="0563C1"/></a:hlink>
      <a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="HAI DAT">
      <a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="HAI DAT">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`,
  });

  files.push({
    name: "ppt/presProps.xml",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentationPr xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`,
  });
  files.push({
    name: "ppt/viewProps.xml",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:viewPr xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr></p:viewPr>`,
  });
  files.push({
    name: "ppt/tableStyles.xml",
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`,
  });

  return buildZipStore(files);
}
