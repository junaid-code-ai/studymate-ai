import {
  claimQueuedDocument,
  getDocumentForProcessing,
  listQueuedDocuments,
  updateDocumentProcessing,
} from "./db";
import { storageDownload } from "./storage";
import { extractDocumentText, generateSummary, MAX_PROCESSABLE_TEXT_LENGTH } from "./study";
const MAX_FILE_SIZE = 50 * 1024 * 1024;

const POLL_INTERVAL_MS = 5_000;
const DOWNLOAD_TIMEOUT_MS = 45_000;
const EXTRACTION_TIMEOUT_MS = 60_000;
const SUMMARY_TIMEOUT_MS = 60_000;
let started = false;
let busy = false;
let wakeRequested = false;

function withTimeout<T>(operation: (signal: AbortSignal) => Promise<T>, timeoutMs: number, message: string) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error(message)); }, timeoutMs);
    operation(controller.signal).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

async function processOne(documentId: number, userId: number) {
  const logId = crypto.randomUUID().slice(0, 8);
  try {
    const document = await getDocumentForProcessing(documentId, userId);
    if (!document) return;
    console.info("[StudyMate worker] started", { logId, documentId });
    const data = await withTimeout(async (_signal) => {
      const download = storageDownload(document.fileKey, MAX_FILE_SIZE, DOWNLOAD_TIMEOUT_MS);
      return download;
    }, DOWNLOAD_TIMEOUT_MS + 1_000, "Document download timed out.");
    const extractedText = await withTimeout(async () => extractDocumentText(data, document.fileName), EXTRACTION_TIMEOUT_MS, "Document text extraction timed out. Try splitting the file into smaller parts.");
    if (!extractedText.trim()) throw new Error("We could not find readable text in this file. Scanned PDFs are not supported.");
    if (extractedText.length > MAX_PROCESSABLE_TEXT_LENGTH) throw new Error("This file contains more readable text than StudyMate can safely process. Try splitting it into smaller files.");

    await updateDocumentProcessing(documentId, { processingStatus: "processing", processingStage: "generating" });
    const summary = await withTimeout((signal) => generateSummary(extractedText, signal), SUMMARY_TIMEOUT_MS, "Summary generation timed out. The file is saved; try again or split it into smaller files.");
    await updateDocumentProcessing(documentId, {
      processingStatus: "ready",
      processingStage: "completed",
      processingError: null,
      extractedText,
      summary,
      processingStartedAt: null,
    });
    console.info("[StudyMate worker] completed", { logId, documentId });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Document processing failed.";
    console.error("[StudyMate worker] failed", { logId, documentId, error: message });
    try {
      await updateDocumentProcessing(documentId, {
        processingStatus: "failed",
        processingStage: "failed",
        processingError: message.slice(0, 500),
        extractedText: null,
        summary: null,
        processingStartedAt: null,
      });
    } catch (saveError) {
      console.error("[StudyMate worker] could not persist failure", saveError);
    }
  }
}

async function drainQueue() {
  if (busy) {
    wakeRequested = true;
    return;
  }
  busy = true;
  try {
    do {
      wakeRequested = false;
      const jobs = await listQueuedDocuments(3);
      if (jobs.length === 0) break;
      for (const job of jobs) {
        if (!(await claimQueuedDocument(job.id))) continue;
        await processOne(job.id, job.userId);
      }
    } while (wakeRequested);
  } catch (error) {
    console.error("[StudyMate worker] queue poll failed", error);
  } finally {
    busy = false;
  }
}

export function wakeDocumentWorker() {
  wakeRequested = true;
  void drainQueue();
}

export function startDocumentWorker() {
  if (started) return;
  started = true;
  console.info("[StudyMate worker] database-backed worker started");
  void drainQueue();
  const timer = setInterval(() => void drainQueue(), POLL_INTERVAL_MS);
  timer.unref?.();
}
