import { describe, expect, it } from "vitest";
import { deflateRawSync } from "node:zlib";
import { extractDocumentText, extractDocxText, getDocumentFormat } from "./study";

describe("document format detection", () => {
  it.each([
    ["lecture.pdf", "pdf"],
    ["notes.txt", "txt"],
    ["chapter.MD", "md"],
    ["data.csv", "csv"],
    ["chapter.docx", "docx"],
  ] as const)("recognizes %s", (fileName, expected) => {
    expect(getDocumentFormat(fileName)).toBe(expected);
  });

  it("rejects unsupported formats", () => {
    expect(() => getDocumentFormat("slides.pptx")).toThrow(/unsupported file format/i);
  });
});

describe("text document extraction", () => {
  it("extracts UTF-8 TXT content and normalizes line endings", async () => {
    const text = await extractDocumentText(Buffer.from("\uFEFFFirst line\r\nSecond line"), "notes.txt");
    expect(text).toBe("First line\nSecond line");
  });

  it("preserves Markdown structure", async () => {
    const markdown = "# Chapter 1\n\n## Key idea\nA useful explanation.";
    expect(await extractDocumentText(Buffer.from(markdown), "chapter.md")).toBe(markdown);
  });

  it("preserves CSV rows and delimiters as source text", async () => {
    const csv = "topic,definition\nPhotosynthesis,How plants make food";
    expect(await extractDocumentText(Buffer.from(csv), "biology.csv")).toBe(csv);
  });

  it("rejects empty and invalid UTF-8 text files", async () => {
    await expect(extractDocumentText(Buffer.alloc(0), "empty.txt")).rejects.toThrow(/empty/i);
    await expect(extractDocumentText(Buffer.from([0xc3, 0x28]), "broken.txt")).rejects.toThrow(/UTF-8/i);
  });
});

function createStoredZipEntry(fileName: string, contents: string): Buffer {
  const name = Buffer.from(fileName);
  const body = Buffer.from(contents, "utf8");
  const compressed = deflateRawSync(body);
  const crc32 = (buffer: Buffer) => {
    let crc = 0xffffffff;
    for (const byte of buffer) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const crc = crc32(body);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(body.length, 22);
  local.writeUInt16LE(name.length, 26);
  const localRecord = Buffer.concat([local, name, compressed]);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(body.length, 24);
  central.writeUInt16LE(name.length, 28);
  const centralRecord = Buffer.concat([central, name]);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralRecord.length, 12);
  end.writeUInt32LE(localRecord.length, 16);
  return Buffer.concat([localRecord, centralRecord, end]);
}

describe("DOCX extraction", () => {
  it("extracts paragraphs and decodes XML entities", () => {
    const xml = '<w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>Study &amp; learn</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p></w:body></w:document>';
    const docx = createStoredZipEntry("word/document.xml", xml);
    expect(extractDocxText(docx)).toBe("Study & learn\nSecond paragraph");
  });

  it("rejects invalid DOCX archives", () => {
    expect(() => extractDocxText(Buffer.from("not a zip"))).toThrow(/invalid|incomplete/i);
  });
});
