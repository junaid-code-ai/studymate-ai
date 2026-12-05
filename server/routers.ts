import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { COOKIE_NAME } from "@shared/const";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { protectedProcedure, publicProcedure, router } from "./_core/trpc";
import { storageDownload, storagePut } from "./storage";
import {
  createDocument,
  getDocumentForUser,
  getDocumentForProcessing,
  listDocumentsForUser,
  updateDocumentMcqs,
  updateDocumentProcessing,
} from "./db";
import { extractDocumentText, getDocumentFormat, generateMcqs, generateSummary, MAX_PROCESSABLE_TEXT_LENGTH } from "./study";
import { Mcq } from "../drizzle/schema";
import { wakeDocumentWorker } from "./document-worker";

export const MAX_FILE_SIZE = 50 * 1024 * 1024;
const STORAGE_UPLOAD_TIMEOUT_MS = 120_000;
const STORAGE_PROCESS_TIMEOUT_MS = 45_000;
const EXTRACTION_TIMEOUT_MS = 60_000;
const SUMMARY_TIMEOUT_MS = 60_000;

function createOperationLogger(stage: "upload" | "process") {
  const operationId = crypto.randomUUID().slice(0, 8);
  const startedAt = Date.now();
  return {
    operationId,
    mark(event: string) {
      console.info(`[StudyMate] ${stage} ${event}`, { operationId, elapsedMs: Date.now() - startedAt });
    },
    fail(error: unknown) {
      console.error(`[StudyMate] ${stage} failed`, {
        operationId,
        elapsedMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : "unknown error",
      });
    },
  };
}

function estimateBase64Bytes(value: string) {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.floor((value.length * 3) / 4) - padding;
}

function parseMcqs(mcqsJson: string | null): Mcq[] {
  if (!mcqsJson) return [];
  try {
    const value = JSON.parse(mcqsJson);
    return Array.isArray(value) ? (value as Mcq[]) : [];
  } catch {
    return [];
  }
}

export function publicDocument(document: {
  id: number;
  fileName: string;
  fileSize: number;
  summary: string | null;
  mcqsJson: string | null;
  processingStatus: string;
  processingStage: string;
  processingError: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: document.id,
    fileName: document.fileName,
    fileSize: document.fileSize,
    summary: document.summary,
    processingStatus: document.processingStatus,
    processingStage: document.processingStage,
    processingError: document.processingError,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
    mcqs: parseMcqs(document.mcqsJson),
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function withAbortableTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await operation(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) throw new Error(message);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export const appRouter = router({
  system: systemRouter,
  auth: router({
    me: publicProcedure.query((opts) => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true } as const;
    }),
  }),

  documents: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const documents = await listDocumentsForUser(ctx.user.id);
      return documents.map(publicDocument);
    }),

    get: protectedProcedure.input(z.object({ id: z.number().int().positive() })).query(async ({ ctx, input }) => {
      const document = await getDocumentForUser(input.id, ctx.user.id);
      if (!document) throw new TRPCError({ code: "NOT_FOUND", message: "Study document not found." });
      return publicDocument(document);
    }),

    upload: protectedProcedure
      .input(
        z.object({
          fileName: z.string().trim().min(1).max(255),
          mimeType: z.string().trim().min(1).max(128),
          sizeBytes: z.number().int().positive(),
          dataBase64: z.string().min(1),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const log = createOperationLogger("upload");
        log.mark("started");
        if (input.sizeBytes > MAX_FILE_SIZE || estimateBase64Bytes(input.dataBase64) > MAX_FILE_SIZE) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "This file exceeds the 50 MB limit. Choose a smaller file." });
        }
        let format: ReturnType<typeof getDocumentFormat>;
        try {
          format = getDocumentFormat(input.fileName);
        } catch (error) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "Unsupported file format." });
        }

        const data = Buffer.from(input.dataBase64, "base64");
        if (data.length === 0) throw new TRPCError({ code: "BAD_REQUEST", message: "The selected file is empty." });
        if (data.length > MAX_FILE_SIZE) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "This file exceeds the 50 MB limit. Choose a smaller file." });
        }
        if (data.length !== input.sizeBytes) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "The file upload was incomplete. Please try again." });
        }
        const allowedMimeTypes: Record<typeof format, string[]> = {
          pdf: ["application/pdf"],
          docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/octet-stream"],
          txt: ["text/plain", "application/octet-stream"],
          md: ["text/markdown", "text/plain", "application/octet-stream"],
          csv: ["text/csv", "application/vnd.ms-excel", "text/plain", "application/octet-stream"],
        };
        if (!allowedMimeTypes[format].includes(input.mimeType)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "The selected file type does not match its extension." });
        }
        if (format === "pdf" && data.subarray(0, 4).toString() !== "%PDF") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "That file does not look like a valid PDF." });
        }
        log.mark("validated");

        const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 180) || "study-material.pdf";
        const fileKey = `${ctx.user.id}/documents/${crypto.randomUUID()}-${safeName}`;
        let stored: { key: string; url: string };
        try {
          log.mark("storage started");
          const contentType = format === "pdf" ? "application/pdf" : format === "docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : format === "csv" ? "text/csv; charset=utf-8" : format === "md" ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8";
          stored = await storagePut(fileKey, data, contentType, STORAGE_UPLOAD_TIMEOUT_MS);
          log.mark("storage completed");
        } catch (error) {
          log.fail(error);
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "The file could not be uploaded. Please try again." });
        }

        try {
          log.mark("database record started");
          const document = await createDocument({
            userId: ctx.user.id,
            fileName: input.fileName,
            fileKey: stored.key,
            fileUrl: stored.url,
            fileSize: data.length,
            extractedText: null,
            summary: null,
            mcqsJson: null,
            processingStatus: "uploaded",
            processingError: null,
          });
          log.mark("database record completed");
          return publicDocument(document);
        } catch (error) {
          log.fail(error);
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "The file was stored but could not be registered. Please try again." });
        }
      }),

    process: protectedProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const existing = await getDocumentForProcessing(input.id, ctx.user.id);
        if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Study document not found." });
        if (existing.processingStatus === "ready" || existing.processingStatus === "processing" || existing.processingStatus === "queued") {
          return publicDocument(existing);
        }

        await updateDocumentProcessing(existing.id, {
          processingStatus: "queued",
          processingStage: "queued",
          processingError: null,
          processingStartedAt: null,
          extractedText: null,
          summary: null,
        });
        wakeDocumentWorker();
        const queued = await getDocumentForUser(existing.id, ctx.user.id);
        if (!queued) throw new TRPCError({ code: "NOT_FOUND", message: "Study document not found." });
        return publicDocument(queued);
      }),

    generateMcqs: protectedProcedure
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        const document = await getDocumentForProcessing(input.id, ctx.user.id);
        if (!document) throw new TRPCError({ code: "NOT_FOUND", message: "Study document not found." });
        if (document.processingStatus !== "ready" || !document.extractedText) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "This document is not ready for MCQs yet." });
        }
        try {
          const questions = await withTimeout(generateMcqs(document.extractedText), 60_000, "MCQ generation timed out. Please try again.");
          await updateDocumentMcqs(document.id, JSON.stringify(questions));
          return { ...publicDocument(document), mcqs: questions };
        } catch (error) {
          console.error("[StudyMate] MCQ generation failed", error);
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "MCQs could not be generated right now. Please try again." });
        }
      }),
  }),
});

export type AppRouter = typeof appRouter;
