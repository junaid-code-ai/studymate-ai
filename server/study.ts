import { PDFParse } from "pdf-parse";
import { inflateRawSync } from "node:zlib";
import { invokeLLM } from "./_core/llm";
import { Mcq } from "../drizzle/schema";
import { ENV } from "./_core/env";

const SUMMARY_CHUNK_SIZE = 60_000;
const MAX_SUMMARY_CHUNKS = 10;
export const MAX_PROCESSABLE_TEXT_LENGTH = SUMMARY_CHUNK_SIZE * MAX_SUMMARY_CHUNKS;
const STUDY_MODEL = ENV.studyModel;

const summarySchema = {
  type: "object",
  properties: {
    summary: {
      type: "string",
      description: "A concise Markdown study summary with headings and bullet points.",
    },
  },
  required: ["summary"],
  additionalProperties: false,
};

const mcqSchema = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      minItems: 5,
      maxItems: 5,
      items: {
        type: "object",
        properties: {
          question: { type: "string" },
          options: {
            type: "array",
            minItems: 4,
            maxItems: 4,
            items: { type: "string" },
          },
          correctAnswer: {
            type: "integer",
            minimum: 0,
            maximum: 3,
            description: "Zero-based index of the correct option.",
          },
          explanation: { type: "string" },
        },
        required: ["question", "options", "correctAnswer", "explanation"],
        additionalProperties: false,
      },
    },
  },
  required: ["questions"],
  additionalProperties: false,
};

function readTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part) {
        return typeof part.text === "string" ? part.text : "";
      }
      return "";
    })
    .join("");
}

function parseJsonResponse<T>(content: unknown): T {
  const text = readTextContent(content).trim();
  if (!text) throw new Error("The AI returned an empty response");
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("The AI returned an invalid structured response");
  }
}

export function chunkText(text: string, chunkSize = SUMMARY_CHUNK_SIZE): string[] {
  const chunks: string[] = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + chunkSize, text.length);
    if (end < text.length) {
      const paragraphBreak = text.lastIndexOf("\n\n", end);
      const sentenceBreak = text.lastIndexOf(". ", end);
      const boundary = paragraphBreak > start + chunkSize * 0.6 ? paragraphBreak + 2 : sentenceBreak > start + chunkSize * 0.6 ? sentenceBreak + 2 : end;
      end = boundary;
    }
    const chunk = text.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    start = end;
  }

  return chunks;
}

export type SupportedDocumentFormat = "pdf" | "txt" | "md" | "csv" | "docx";

export function getDocumentFormat(fileName: string): SupportedDocumentFormat {
  const extension = fileName.toLowerCase().split(".").pop();
  if (extension === "pdf" || extension === "txt" || extension === "md" || extension === "csv" || extension === "docx") {
    return extension;
  }
  throw new Error("Unsupported file format. Upload a PDF, DOCX, TXT, Markdown, or CSV file.");
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => String.fromCodePoint(parseInt(code, 16)));
}

function extractDocxXml(data: Buffer): string {
  if (data.length < 22) throw new Error("This DOCX file is incomplete or invalid.");
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65_557); i--) {
    if (data.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("This DOCX file is not a valid Office document.");
  const entryCount = data.readUInt16LE(eocd + 10);
  const centralOffset = data.readUInt32LE(eocd + 16);
  let cursor = centralOffset;
  for (let entry = 0; entry < entryCount; entry++) {
    if (cursor + 46 > data.length || data.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("This DOCX archive has an invalid directory.");
    }
    const method = data.readUInt16LE(cursor + 10);
    const compressedSize = data.readUInt32LE(cursor + 20);
    const expandedSize = data.readUInt32LE(cursor + 24);
    const nameLength = data.readUInt16LE(cursor + 28);
    const extraLength = data.readUInt16LE(cursor + 30);
    const commentLength = data.readUInt16LE(cursor + 32);
    const localOffset = data.readUInt32LE(cursor + 42);
    const name = data.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name !== "word/document.xml") continue;
    if (expandedSize > 20 * 1024 * 1024 || compressedSize > data.length || localOffset + 30 > data.length) {
      throw new Error("This DOCX document is too large to safely extract.");
    }
    if (data.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("This DOCX document has an invalid file entry.");
    const localNameLength = data.readUInt16LE(localOffset + 26);
    const localExtraLength = data.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const end = start + compressedSize;
    if (end > data.length) throw new Error("This DOCX document is truncated.");
    const compressed = data.subarray(start, end);
    let xml: Buffer;
    if (method === 0) xml = Buffer.from(compressed);
    else if (method === 8) xml = inflateRawSync(compressed, { maxOutputLength: 20 * 1024 * 1024 });
    else throw new Error("This DOCX document uses an unsupported compression method.");
    if (xml.length > 20 * 1024 * 1024) throw new Error("This DOCX document is too large to safely extract.");
    return xml.toString("utf8");
  }
  throw new Error("This DOCX file does not contain readable document text.");
}

export function extractDocxText(data: Buffer): string {
  const xml = extractDocxXml(data);
  const paragraphs = xml.match(/<w:p(?:\\s[^>]*)?>[\\s\\S]*?<\\/w:p>/g) ?? [];
  const text = paragraphs.map((paragraph) => {
    const withBreaks = paragraph.replace(/<w:tab\\b[^>]*\\/>/g, "\\t").replace(/<w:br\\b[^>]*\\/>/g, "\\n");
    return [...withBreaks.matchAll(/<w:t(?:\\s[^>]*)?>([\\s\\S]*?)<\\/w:t>/g)]
      .map((match) => decodeXmlText(match[1]))
      .join("");
  }).join("\\n").trim();
  if (!text) throw new Error("We could not find readable text in this DOCX file.");
  return text;
}

export async function extractDocumentText(data: Buffer, fileName: string): Promise<string> {
  const format = getDocumentFormat(fileName);
  if (format === "docx") return extractDocxText(data);\n  if (format === "pdf") {
    if (data.subarray(0, 4).toString() !== "%PDF") throw new Error("The uploaded file is not a valid PDF.");
    return extractPdfText(data);
  }

  if (data.length === 0) throw new Error("The uploaded file is empty.");
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new Error("This text file is not valid UTF-8. Save it as UTF-8 and upload it again.");
  }
  const normalized = decoded.replace(/^\uFEFF/, "").replace(/\u0000/g, "").replace(/\r\n?/g, "\n").trim();
  if (!normalized) throw new Error("We could not find readable text in this file.");
  return normalized;
}

export async function extractPdfText(data: Buffer): Promise<string> {
  const parser = new PDFParse({ data });
  try {
    const result = await parser.getText();
    return result.text.replace(/\u0000/g, "").replace(/[ \t]+\n/g, "\n").trim();
  } finally {
    await parser.destroy();
  }
}

async function summarizeChunk(chunk: string, index: number, total: number, signal?: AbortSignal): Promise<string> {
  const response = await invokeLLM({
    model: STUDY_MODEL,
    messages: [
      {
        role: "system",
        content:
          "You are a careful study assistant. Summarize only the provided source material. Do not add facts, examples, or conclusions that are not supported by the source. Preserve important definitions, relationships, dates, formulas, and examples. Return concise Markdown notes for this ordered section.",
      },
      {
        role: "user",
        content: `SOURCE SECTION ${index} OF ${total} BEGIN\n${chunk}\nSOURCE SECTION END\n\nSummarize this section for a later ordered synthesis.`,
      },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: "study_summary_section", strict: true, schema: summarySchema },
    },
    signal,
  });

  const parsed = parseJsonResponse<{ summary: string }>(response.choices[0]?.message?.content);
  if (!parsed.summary?.trim()) throw new Error("The AI returned an empty section summary");
  return parsed.summary.trim();
}

async function synthesizeSummary(sectionSummaries: string[], signal?: AbortSignal): Promise<string> {
  const response = await invokeLLM({
    model: STUDY_MODEL,
    messages: [
      {
        role: "system",
        content:
          "You are a careful study assistant. Synthesize the ordered section notes into one clear Markdown study summary. Use only the supplied section notes, preserve their order and important context, and do not invent information. Include a short overview, descriptive headings, and bullet points where helpful.",
      },
      {
        role: "user",
        content: sectionSummaries.map((summary, index) => `SECTION ${index + 1}\n${summary}`).join("\n\n"),
      },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: "study_summary", strict: true, schema: summarySchema },
    },
    signal,
  });

  const parsed = parseJsonResponse<{ summary: string }>(response.choices[0]?.message?.content);
  if (!parsed.summary?.trim()) throw new Error("The AI returned an empty summary");
  return parsed.summary.trim();
}

export async function generateSummary(sourceText: string, signal?: AbortSignal): Promise<string> {
  const chunks = chunkText(sourceText);
  if (chunks.length === 0) throw new Error("The source material is empty");
  if (chunks.length > MAX_SUMMARY_CHUNKS) {
    throw new Error("The source material is too large to process safely");
  }
  if (chunks.length === 1) return summarizeChunk(chunks[0], 1, 1, signal);

  const sectionSummaries: string[] = [];
  const batchSize = 6;
  for (let index = 0; index < chunks.length; index += batchSize) {
    const batch = await Promise.all(
      chunks.slice(index, index + batchSize).map((chunk, batchIndex) => summarizeChunk(chunk, index + batchIndex + 1, chunks.length, signal)),
    );
    sectionSummaries.push(...batch);
  }
  return synthesizeSummary(sectionSummaries, signal);
}

export async function generateMcqs(sourceText: string): Promise<Mcq[]> {
  const boundedSource = sourceText.slice(0, 120_000);
  const response = await invokeLLM({
    model: STUDY_MODEL,
    messages: [
      {
        role: "system",
        content:
          "You are a precise study question writer. Create exactly five multiple-choice questions using only the provided source material. Every option, answer, and explanation must be supported by the source. Do not use outside knowledge. Avoid trick questions and make the incorrect options plausible but clearly contradicted or unsupported by the source.",
      },
      {
        role: "user",
        content: `SOURCE MATERIAL BEGIN\n${boundedSource}\nSOURCE MATERIAL END\n\nCreate five material-grounded MCQs now.`,
      },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: "study_mcqs", strict: true, schema: mcqSchema },
    },
  });

  const parsed = parseJsonResponse<{ questions: Mcq[] }>(response.choices[0]?.message?.content);
  if (!Array.isArray(parsed.questions) || parsed.questions.length !== 5) {
    throw new Error("The AI did not return five valid MCQs");
  }
  for (const question of parsed.questions) {
    if (
      !question.question?.trim() ||
      !Array.isArray(question.options) ||
      question.options.length !== 4 ||
      question.options.some((option) => !option?.trim()) ||
      !Number.isInteger(question.correctAnswer) ||
      question.correctAnswer < 0 ||
      question.correctAnswer > 3 ||
      !question.explanation?.trim()
    ) {
      throw new Error("The AI returned an invalid MCQ set");
    }
  }
  return parsed.questions;
}
