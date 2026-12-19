import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";

const { authenticateRequest, getDocumentByFileKeyForUser } = vi.hoisted(() => ({
  authenticateRequest: vi.fn(),
  getDocumentByFileKeyForUser: vi.fn(),
}));

vi.mock("./sdk", () => ({
  sdk: { authenticateRequest: (...args: unknown[]) => authenticateRequest(...args) },
}));
vi.mock("../db", () => ({
  getDocumentByFileKeyForUser: (...args: unknown[]) => getDocumentByFileKeyForUser(...args),
}));

import { registerStorageProxy } from "./storageProxy";

async function withServer(run: (baseUrl: string) => Promise<void>) {
  const app = express();
  registerStorageProxy(app);
  const server = app.listen(0);
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve()),
    );
  }
}

describe("private storage proxy authorization", () => {
  afterEach(() => {
    authenticateRequest.mockReset();
    getDocumentByFileKeyForUser.mockReset();
  });

  it("rejects anonymous requests before checking storage or issuing signed URLs", async () => {
    authenticateRequest.mockRejectedValue(new Error("no session"));

    await withServer(async baseUrl => {
      const response = await fetch(`${baseUrl}/manus-storage/42/documents/private.pdf`);
      expect(response.status).toBe(401);
      expect(getDocumentByFileKeyForUser).not.toHaveBeenCalled();
    });
  });

  it("rejects cron identities that do not represent a real document owner", async () => {
    authenticateRequest.mockResolvedValue({ id: -1, isCron: true });

    await withServer(async baseUrl => {
      const response = await fetch(`${baseUrl}/manus-storage/42/documents/private.pdf`);
      expect(response.status).toBe(401);
      expect(getDocumentByFileKeyForUser).not.toHaveBeenCalled();
    });
  });

  it("returns not found when the requested object is not owned by the caller", async () => {
    authenticateRequest.mockResolvedValue({ id: 42 });
    getDocumentByFileKeyForUser.mockResolvedValue(undefined);

    await withServer(async baseUrl => {
      const response = await fetch(`${baseUrl}/manus-storage/99/documents/other-user.pdf`);
      expect(response.status).toBe(404);
      expect(getDocumentByFileKeyForUser).toHaveBeenCalledWith("99/documents/other-user.pdf", 42);
    });
  });
});
