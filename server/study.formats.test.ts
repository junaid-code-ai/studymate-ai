import { describe, expect, it } from "vitest";
import { extractDocumentText, getDocumentFormat } from "./study";

describe("document format detection", () => {
  it.each([
    ["lecture.pdf", "pdf"],
    ["notes.txt", "txt"],
    ["chapter.MD", "md"],
    ["data.csv", "csv"],
  ] as const)("recognizes %s", (fileName, expected) => {
    expect(getDocumentFormat(fileName)).toBe(expected);
  });

  it("rejects unsupported formats", () => {
    expect(() => getDocumentFormat("slides.docx")).toThrow(/unsupported file format/i);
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
