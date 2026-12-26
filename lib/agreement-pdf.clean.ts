import "regenerator-runtime/runtime";
import {
  PDFDocument,
  rgb,
  type PDFImage,
  type PDFPage,
  type PDFFont,
} from "pdf-lib";
import type { PDFDocument as PDFDocumentType } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import sharp from "sharp";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { getAgreementTerms, type AgreementTerm } from "@/lib/agreement-terms";

export type AgreementPdfData = {
  agreementNumber: string;
  startDate: string;
  endDate: string;
  monthlyRent: number;
  securityDeposit: number;
  isDraft: boolean;
  ownerName: string;
  ownerMobile: string;
  tenantName: string;
  tenantMobile: string | null;
  tenantAddress?: string | null;
  tenantAddressLine1?: string | null;
  tenantAddressLine2?: string | null;
  tenantDistrict?: string | null;
  tenantState?: string | null;
  tenantCity?: string | null;
  tenantPostalCode?: string | null;
  tenantAadhaar?: string | null;
  buildingName: string;
  buildingAddress: string;
  city: string;
  state: string;
  postalCode: string;
  assetName: string;
  unitNumber: string;
  assetType: string;
  ward: string | null;
  panchayat?: string | null;
  ownerAadhaar?: string | null;
  ownerAddress?: string | null;
  ownerAddressLine1?: string | null;
  ownerAddressLine2?: string | null;
  ownerDistrict?: string | null;
  ownerState?: string | null;
  ownerCity?: string | null;
  ownerPostalCode?: string | null;
  ownerFatherName?: string | null;
  roomNumber?: string | null;
  usageDescription?: string | null;
  tradeName?: string | null;
  templateTerms?: Array<{
    heading: string;
    items: Array<{
      position: number;
      text: string;
      importantObligation: boolean;
    }>;
  }>;
};

const BLACK = rgb(0, 0, 0);
const WHITE = rgb(1, 1, 1);
const BORDER = rgb(0, 0, 0);
const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const PAGE_MARGIN = 30;
const CONTENT_WIDTH = PAGE_WIDTH - PAGE_MARGIN * 2;
const CELL_PADDING_X = 5;
const CELL_PADDING_Y = 4.25;
const PARAGRAPH_AFTER = 2.25;
const TABLE_BORDER_WIDTH = 0.75;
const BODY_FONT_SIZE = 9.5;
const TEXT_RENDER_DPI = 384;

type FontMetrics = ReturnType<typeof fontkit.create>;
type PdfFonts = {
  regularMetrics: FontMetrics;
  boldMetrics: FontMetrics;
  searchable: PDFFont;
  regularBytes: Buffer;
  boldBytes: Buffer;
};
type RenderedTextImage = {
  image: PDFImage;
  width: number;
  height: number;
};
type CellParagraph = string | { lines: string[] };
type TableCellContent = {
  paragraphs: CellParagraph[];
  bold?: boolean;
  alignment?: "left" | "center";
  fontSize?: number;
};
type TableRowContent = {
  cells: TableCellContent[];
  minHeight?: number;
  fontSize?: number;
};

function measureText(font: FontMetrics, text: string, fontSize: number) {
  let advanceWidth = 0;
  for (const character of Array.from(text)) {
    const glyph = font.glyphForCodePoint(character.codePointAt(0)!);
    advanceWidth += glyph?.advanceWidth ?? 0;
  }
  return (advanceWidth * fontSize / font.unitsPerEm) * 1.08;
}

function wrapText(font: FontMetrics, text: string, maxWidth: number, fontSize: number) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [""];

  const lines: string[] = [];
  let current = "";
  for (const word of clean.split(" ")) {
    const candidate = current ? `${current} ${word}` : word;
    if (measureText(font, candidate, fontSize) <= maxWidth) {
      current = candidate;
      continue;
    }

    if (current) lines.push(current);
    if (measureText(font, word, fontSize) <= maxWidth) {
      current = word;
      continue;
    }

    let part = "";
    for (const character of Array.from(word)) {
      const nextPart = part + character;
      if (measureText(font, nextPart, fontSize) <= maxWidth) {
        part = nextPart;
      } else {
        if (part) lines.push(part);
        part = character;
      }
    }
    current = part;
  }
  if (current) lines.push(current);
  return lines;
}

function paragraphLines(
  paragraph: CellParagraph,
  font: FontMetrics,
  maxWidth: number,
  fontSize: number,
) {
  return typeof paragraph === "string"
    ? wrapText(font, paragraph, maxWidth, fontSize)
    : paragraph.lines;
}

function escapeXml(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

class AgreementTextRenderer {
  private readonly cache = new Map<string, Promise<RenderedTextImage>>();
  private readonly regularFontData: string;
  private readonly boldFontData: string;

  constructor(
    private readonly document: PDFDocumentType,
    private readonly fonts: PdfFonts,
  ) {
    this.regularFontData = fonts.regularBytes.toString("base64");
    this.boldFontData = fonts.boldBytes.toString("base64");
  }

  async draw(
    page: PDFPage,
    text: string,
    x: number,
    top: number,
    width: number,
    fontSize: number,
    bold = false,
    alignment: "left" | "center" = "left",
  ) {
    if (!text) return;
    const imageWidth = Math.max(20, Math.ceil(width * TEXT_RENDER_DPI / 72));
    const imageFontSize = Math.max(8, Math.ceil(fontSize * TEXT_RENDER_DPI / 72));
    const imageHeight = Math.max(18, Math.ceil(imageFontSize * 1.55));
    const key = JSON.stringify([text, imageWidth, imageFontSize, imageHeight, bold, alignment]);
    let imagePromise = this.cache.get(key);
    if (!imagePromise) {
      const textX = alignment === "center" ? imageWidth / 2 : TEXT_RENDER_DPI / 96;
      const textAnchor = alignment === "center" ? "middle" : "start";
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${imageWidth}" height="${imageHeight}"><defs><style>@font-face{font-family:AgreementMalayalam;src:url(data:font/ttf;base64,${this.regularFontData}) format('truetype');font-weight:400}@font-face{font-family:AgreementMalayalam;src:url(data:font/ttf;base64,${this.boldFontData}) format('truetype');font-weight:700}text{font-family:AgreementMalayalam;fill:#000;font-weight:${bold ? 700 : 400}}</style></defs><text x="${textX}" y="${imageHeight - TEXT_RENDER_DPI / 32}" text-anchor="${textAnchor}" font-size="${imageFontSize}">${escapeXml(text)}</text></svg>`;
      imagePromise = sharp(Buffer.from(svg))
        .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 0 })
        .png()
        .toBuffer({ resolveWithObject: true })
        .then(async ({ data: png, info }) => ({
          image: await this.document.embedPng(png),
          width: info.width * 72 / TEXT_RENDER_DPI,
          height: info.height * 72 / TEXT_RENDER_DPI,
        }));
      this.cache.set(key, imagePromise);
    }

    const rendered = await imagePromise;
    page.drawImage(rendered.image, {
      x: x + (alignment === "center" ? Math.max(0, (width - rendered.width) / 2) : 0),
      y: PAGE_HEIGHT - top - rendered.height,
      width: rendered.width,
      height: rendered.height,
    });

    const metrics = bold ? this.fonts.boldMetrics : this.fonts.regularMetrics;
    const textWidth = measureText(metrics, text, fontSize);
    const searchableX = alignment === "center"
      ? x + Math.max(0, (width - textWidth) / 2)
      : x;
    page.drawText(text, {
      x: searchableX,
      y: PAGE_HEIGHT - top - fontSize,
      font: this.fonts.searchable,
      size: fontSize,
      color: WHITE,
      opacity: 0,
    });
  }
}

function line(page: PDFPage, x1: number, top1: number, x2: number, top2: number) {
  page.drawLine({
    start: { x: x1, y: PAGE_HEIGHT - top1 },
    end: { x: x2, y: PAGE_HEIGHT - top2 },
    thickness: TABLE_BORDER_WIDTH,
    color: BORDER,
  });
}

async function drawParagraph(
  page: PDFPage,
  text: string,
  renderer: AgreementTextRenderer,
  fonts: PdfFonts,
  options: {
    top: number;
    x: number;
    width: number;
    fontSize: number;
    bold?: boolean;
    alignment?: "left" | "center";
    after?: number;
  },
) {
  const metrics = options.bold ? fonts.boldMetrics : fonts.regularMetrics;
  const lines = wrapText(metrics, text, options.width, options.fontSize);
  const lineHeight = options.fontSize * 1.2;
  for (const [index, value] of lines.entries()) {
    await renderer.draw(
      page,
      value,
      options.x,
      options.top + index * lineHeight,
      options.width,
      options.fontSize,
      options.bold,
      options.alignment,
    );
  }
  return options.top + lines.length * lineHeight + (options.after ?? 0);
}

function drawHeading(
  page: PDFPage,
  text: string,
  renderer: AgreementTextRenderer,
  fonts: PdfFonts,
  top: number,
) {
  return drawParagraph(page, text, renderer, fonts, {
    top,
    x: PAGE_MARGIN,
    width: CONTENT_WIDTH,
    fontSize: 15,
    bold: true,
    alignment: "center",
    after: 10,
  });
}

function cellHeight(
  cell: TableCellContent,
  rowFontSize: number,
  fonts: PdfFonts,
  width: number,
) {
  const fontSize = cell.fontSize ?? rowFontSize;
  const metrics = cell.bold ? fonts.boldMetrics : fonts.regularMetrics;
  const textWidth = width - CELL_PADDING_X * 2;
  const contentHeight = cell.paragraphs.reduce((height, paragraph) => {
    const lines = paragraphLines(paragraph, metrics, textWidth, fontSize);
    return height + lines.length * fontSize * 1.2 + PARAGRAPH_AFTER;
  }, 0);
  return contentHeight + CELL_PADDING_Y * 2;
}

async function drawTable(
  page: PDFPage,
  top: number,
  rows: TableRowContent[],
  columnWidths: number[],
  renderer: AgreementTextRenderer,
  fonts: PdfFonts,
  x = PAGE_MARGIN,
) {
  const tableRight = x + columnWidths.reduce((sum, width) => sum + width, 0);
  line(page, x, top, tableRight, top);
  let rowTop = top;

  for (const row of rows) {
    const rowFontSize = row.fontSize ?? BODY_FONT_SIZE;
    const height = Math.max(
      row.minHeight ?? 0,
      ...row.cells.map((cell, index) =>
        cellHeight(cell, rowFontSize, fonts, columnWidths[index]),
      ),
    );
    const rowBottom = rowTop + height;
    let cellX = x;

    for (let index = 0; index < columnWidths.length; index += 1) {
      const width = columnWidths[index];
      const cell = row.cells[index];
      const fontSize = cell.fontSize ?? rowFontSize;
      const metrics = cell.bold ? fonts.boldMetrics : fonts.regularMetrics;
      let textTop = rowTop + CELL_PADDING_Y;

      line(page, cellX, rowTop, cellX, rowBottom);
      for (const paragraph of cell.paragraphs) {
        const lines = paragraphLines(
          paragraph,
          metrics,
          width - CELL_PADDING_X * 2,
          fontSize,
        );
        for (const [lineIndex, value] of lines.entries()) {
          await renderer.draw(
            page,
            value,
            cellX + CELL_PADDING_X,
            textTop + lineIndex * fontSize * 1.2,
            width - CELL_PADDING_X * 2,
            fontSize,
            cell.bold,
            cell.alignment,
          );
        }
        textTop += lines.length * fontSize * 1.2 + PARAGRAPH_AFTER;
      }
      cellX += width;
    }

    line(page, tableRight, rowTop, tableRight, rowBottom);
    line(page, x, rowBottom, tableRight, rowBottom);
    rowTop = rowBottom;
  }

  return rowTop;
}

function addressLines(
  fields: Array<[string, string | null | undefined]>,
  fallback: string | null | undefined,
) {
  const lines = fields
    .filter((entry): entry is [string, string] => Boolean(entry[1]?.trim()))
    .map(([label, value]) => `${label}: ${value.trim()}`);
  if (!lines.length && fallback?.trim()) lines.push(`വിലാസം: ${fallback.trim()}`);
  return lines;
}

function indian(value: number) {
  return new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(
    Number.isFinite(value) ? value : 0,
  );
}

function duration(data: AgreementPdfData) {
  const start = new Date(`${data.startDate.slice(0, 10)}T00:00:00`);
  const end = new Date(`${data.endDate.slice(0, 10)}T00:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return "";
  const months = (end.getFullYear() - start.getFullYear()) * 12
    + end.getMonth() - start.getMonth() + 1;
  return `${Math.max(1, months)} മാസം`;
}

async function drawPageOne(
  page: PDFPage,
  data: AgreementPdfData,
  renderer: AgreementTextRenderer,
  fonts: PdfFonts,
) {
  const contractDuration = duration(data);
  if (!contractDuration) {
    throw new Error("Agreement duration cannot be determined for the first page.");
  }
  const tenantName = data.tenantName.trim();
  if (!tenantName) {
    throw new Error("Tenant name is required for the agreement's second party.");
  }

  const firstParagraph = `ഒന്നാം പാർട്ടിയുടെ ഉടമസ്ഥതയിലുള്ളതും ${data.buildingName.trim()} എന്ന പേരിൽ അറിയപ്പെടുന്നതുമായ കെട്ടിടം, താഴെ പറയുന്ന നിബന്ധനകളും വ്യവസ്ഥകളും അനുസരിച്ച്, ഉടമയായ ${data.ownerName.trim()}, രണ്ടാം കക്ഷിയായ വാടകക്കാരൻ ${tenantName}-ന് ${contractDuration} വാടകയ്ക്ക് ഉപയോഗിക്കാൻ സമ്മതിച്ചിരിക്കുന്നു.`;
  const secondParagraph = "ഈ വാടകക്കരാർ, സ്റ്റാമ്പ് പേപ്പർ വാങ്ങിയ തീയതി പ്രകാരം പ്രാബല്യത്തിൽ വരുന്നതും, പാർട്ടികളുടെ വിവരം, വസ്തുവിന്റെ വിശദാംശങ്ങൾ എന്നിവ താഴെ ചേർക്കുന്ന പട്ടികയിൽ വ്യക്തമാക്കിയിരിക്കുന്നു.";

  let top = PAGE_MARGIN + 10000 / 20;
  top = await drawHeading(page, "വാടകക്കരാർ", renderer, fonts, top);
  top = await drawParagraph(page, firstParagraph, renderer, fonts, {
    top,
    x: PAGE_MARGIN,
    width: CONTENT_WIDTH,
    fontSize: BODY_FONT_SIZE,
    after: 10,
  });
  await drawParagraph(page, secondParagraph, renderer, fonts, {
    top,
    x: PAGE_MARGIN,
    width: CONTENT_WIDTH,
    fontSize: BODY_FONT_SIZE,
  });
}

async function drawPageTwo(
  page: PDFPage,
  data: AgreementPdfData,
  renderer: AgreementTextRenderer,
  fonts: PdfFonts,
) {
  let top = await drawHeading(page, "പാർട്ടികളുടെ വിവരം", renderer, fonts, PAGE_MARGIN);
  const ownerAddressLines = addressLines([
    ["ആധാർ നമ്പർ", data.ownerAadhaar],
    ["പിതാവിന്റെ പേര്", data.ownerFatherName],
    ["മൊബൈൽ", data.ownerMobile],
    ["വിലാസം 1", data.ownerAddressLine1],
    ["വിലാസം 2", data.ownerAddressLine2],
    ["ജില്ല", data.ownerDistrict],
    ["സംസ്ഥാനം", data.ownerState],
    ["നഗരം", data.ownerCity],
    ["പിൻകോഡ്", data.ownerPostalCode],
  ], data.ownerAddress);
  const tenantAddressLines = addressLines([
    ["ആധാർ നമ്പർ", data.tenantAadhaar],
    ["മൊബൈൽ", data.tenantMobile],
    ["വിലാസം 1", data.tenantAddressLine1],
    ["വിലാസം 2", data.tenantAddressLine2],
    ["ജില്ല", data.tenantDistrict],
    ["സംസ്ഥാനം", data.tenantState],
    ["നഗരം", data.tenantCity],
    ["പിൻകോഡ്", data.tenantPostalCode],
  ], data.tenantAddress);

  top = await drawTable(page, top, [
    {
      cells: [
        { paragraphs: ["പാർട്ടി"], bold: true },
        { paragraphs: ["വ്യക്തിഗത വിവരങ്ങളും വിലാസവും"], bold: true },
        { paragraphs: ["ഒപ്പ്"], bold: true },
      ],
    },
    {
      minHeight: 120,
      cells: [
        { paragraphs: ["ഒന്നാം കക്ഷി", "വാടകദാതാവ് (LESSOR)"], bold: true },
        { paragraphs: [`പേര്: ${data.ownerName}`, ...ownerAddressLines] },
        { paragraphs: ["ഒപ്പ്:"] },
      ],
    },
    {
      minHeight: 120,
      cells: [
        { paragraphs: ["രണ്ടാം കക്ഷി", "വാടകക്കാരൻ (LESSEE)"], bold: true },
        { paragraphs: [`പേര്: ${data.tenantName}`, ...tenantAddressLines] },
        { paragraphs: ["ഒപ്പ്:"] },
      ],
    },
  ], [110, 340, 102], renderer, fonts);

  top += 11;
  top = await drawParagraph(page, "കെട്ടിടവിവരം", renderer, fonts, {
    top,
    x: PAGE_MARGIN,
    width: CONTENT_WIDTH,
    fontSize: 13,
    bold: true,
    after: 5,
  });

  const propertyAddress = [
    data.buildingAddress,
    data.city,
    data.state,
    data.postalCode,
  ].filter((value) => value?.trim()).join(", ");
  const buildingRows: Array<[string, string]> = [
    ["കെട്ടിടത്തിന്റെ പേര്", data.buildingName],
    ["വിലാസം", propertyAddress],
    ["പഞ്ചായത്ത്", data.panchayat?.trim() || ""],
    ["വാർഡ്", data.ward?.trim() || ""],
    ["റൂം നമ്പർ", data.roomNumber?.trim() || data.unitNumber?.trim() || ""],
    ["നിലവിലെ വാടക", data.monthlyRent > 0 ? `₹ ${indian(data.monthlyRent)}-/ മാസം` : ""],
    ["അഡ്വാൻസ് / സെക്യൂരിറ്റി ഡിപ്പോസിറ്റ്", data.securityDeposit > 0 ? `₹ ${indian(data.securityDeposit)}/-` : ""],
    ["കരാർ കാലാവധി", duration(data)],
    ["ഉപയോഗം", data.usageDescription?.trim() || ""],
    ["ബിസിനസ്സ് ട്രേഡ് നെയിം", data.tradeName?.trim() || ""],
    ["വാടക അടയ്ക്കേണ്ട തീയതി", "ഓരോ മാസവും മൂന്നാം തീയതിക്ക് മുമ്പ്"],
  ];
  await drawTable(page, top, buildingRows.map(([label, value]) => ({
    cells: [{ paragraphs: [label] }, { paragraphs: [value] }],
  })), [180, 372], renderer, fonts);
}

async function drawTermsPage(
  page: PDFPage,
  renderer: AgreementTextRenderer,
  fonts: PdfFonts,
  continuation: boolean,
) {
  let top = PAGE_MARGIN;
  if (!continuation) {
    top = await drawHeading(
      page,
      "പ്രധാന നിബന്ധനകളും വ്യവസ്ഥകളും",
      renderer,
      fonts,
      top,
    );
  }

  return drawTable(page, top, [{
    minHeight: 25,
    cells: [
      { paragraphs: ["ക്രമം"], bold: true, alignment: "center" },
      { paragraphs: ["നിബന്ധനകൾ"], bold: true },
    ],
  }], [57.5, CONTENT_WIDTH - 57.5], renderer, fonts);
}

async function drawTerms(
  document: PDFDocumentType,
  pages: PDFPage[],
  terms: AgreementTerm[],
  renderer: AgreementTextRenderer,
  fonts: PdfFonts,
) {
  let page = document.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  pages.push(page);
  let top = await drawTermsPage(page, renderer, fonts, false);
  const columnWidths = [57.5, CONTENT_WIDTH - 57.5];
  const textWidth = columnWidths[1] - CELL_PADDING_X * 2;
  const fontSize = BODY_FONT_SIZE;
  const lineHeight = fontSize * 1.2;
  const availableBottom = PAGE_HEIGHT - PAGE_MARGIN;

  const nextPage = async () => {
    page = document.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    pages.push(page);
    top = await drawTermsPage(page, renderer, fonts, true);
  };

  const rows = terms.length
    ? terms.map((term) => ({ number: String(term.number), text: term.text }))
    : [{ number: "", text: "ഈ കരാറിനായി നിബന്ധനകൾ ചേർത്തിട്ടില്ല." }];

  for (const term of rows) {
    const lines = wrapText(fonts.regularMetrics, term.text, textWidth, fontSize);
    let lineIndex = 0;
    while (lineIndex < lines.length) {
      const availableHeight = availableBottom - top;
      const maxLines = Math.floor(
        (availableHeight - CELL_PADDING_Y * 2 - PARAGRAPH_AFTER) / lineHeight,
      );
      if (maxLines < 1) {
        await nextPage();
        continue;
      }

      const fragmentLines = lines.slice(lineIndex, lineIndex + maxLines);
      const row: TableRowContent = {
        cells: [
          {
            paragraphs: [lineIndex === 0 ? term.number : ""],
            bold: Boolean(term.number),
            alignment: "center",
          },
          { paragraphs: [{ lines: fragmentLines }] },
        ],
      };
      top = await drawTable(page, top, [row], columnWidths, renderer, fonts);
      lineIndex += fragmentLines.length;
      if (lineIndex < lines.length) await nextPage();
    }
  }
}

async function drawWitnesses(
  document: PDFDocumentType,
  pages: PDFPage[],
  renderer: AgreementTextRenderer,
  fonts: PdfFonts,
) {
  const page = document.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  pages.push(page);
  const top = await drawHeading(page, "സാക്ഷികൾ", renderer, fonts, PAGE_MARGIN);
  const witnessLines = (number: number) => [
    `സാക്ഷി ${number}`,
    "",
    "പേര്: __________________________________",
    "",
    "വിലാസം:",
    "",
    "",
    "ഒപ്പ്: __________________________________",
  ];
  await drawTable(page, top, [{
    minHeight: 360,
    fontSize: 10,
    cells: [
      { paragraphs: witnessLines(1), fontSize: 10 },
      { paragraphs: witnessLines(2), fontSize: 10 },
    ],
  }], [CONTENT_WIDTH / 2, CONTENT_WIDTH / 2], renderer, fonts);
}

export async function generateAgreementPdf(data: AgreementPdfData) {
  const document = await PDFDocument.create();
  document.registerFontkit(fontkit);
  const regularBytes = await readFile(
    path.join(process.cwd(), "assets", "fonts", "NotoSansMalayalam-Regular.ttf"),
  );
  const boldBytes = await readFile(
    path.join(process.cwd(), "assets", "fonts", "NotoSansMalayalam-Bold.ttf"),
  );
  const searchableBytes = await readFile(
    path.join(process.cwd(), "assets", "fonts", "Manjari-Bold.ttf"),
  );
  const fonts: PdfFonts = {
    regularMetrics: fontkit.create(regularBytes),
    boldMetrics: fontkit.create(boldBytes),
    searchable: await document.embedFont(searchableBytes, { subset: true }),
    regularBytes,
    boldBytes,
  };
  const renderer = new AgreementTextRenderer(document, fonts);

  const pages = [
    document.addPage([PAGE_WIDTH, PAGE_HEIGHT]),
    document.addPage([PAGE_WIDTH, PAGE_HEIGHT]),
  ];
  await drawPageOne(pages[0], data, renderer, fonts);
  await drawPageTwo(pages[1], data, renderer, fonts);
  await drawTerms(document, pages, getAgreementTerms(data), renderer, fonts);
  await drawWitnesses(document, pages, renderer, fonts);

  for (const [index, page] of pages.entries()) {
    const footer = `${index + 1} / ${pages.length}`;
    const footerSize = 8;
    const footerWidth = fonts.searchable.widthOfTextAtSize(footer, footerSize);
    page.drawText(footer, {
      x: (PAGE_WIDTH - footerWidth) / 2,
      y: 12,
      font: fonts.searchable,
      size: footerSize,
      color: BLACK,
    });
  }

  return document.save();
}
