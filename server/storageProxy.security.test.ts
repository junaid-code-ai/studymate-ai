import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { createStorageProxyHandler, type StorageProxyDependencies } from "./_core/storageProxy";
import { authenticateRequest } from "./_core/context";

function makeResponse() {
  const response = {
    status: vi.fn(function (this: any) { return this; }),
    send: vi.fn(function (this: any) { return this; }),
    set: vi.fn(function (this: any) { return this; }),
    redirect: vi.fn(function (this: any) { return this; }),
  };
  return response as unknown as Response & typeof response;
}

function makeRequest(key: string) {
  return { params: { 0: key } } as unknown as Request;
}

function makeDependencies(overrides: Partial<StorageProxyDependencies> = {}) {
  return {
    authenticate: vi.fn(async () => ({ user: { id: 12 } } as unknown as Awaited<ReturnType<typeof authenticateRequest>>)),
    isOwned: vi.fn(async () => true),
    fetcher: vi.fn(async () => ({
      ok: true,
      json: async () => ({ url: "https://files.example/signed-download" }),
    } as Response)),
    forgeApiUrl: "https://forge.example/",
    forgeApiKey: "test-only-key",
    ...overrides,
  } as StorageProxyDependencies;
}

const ownedKey = "12/documents/123e4567-e89b-42d3-a456-426614174000-notes.pdf";

describe("storage proxy access control", () => {
  it("rejects unauthenticated requests before checking storage", async () => {
    const dependencies = makeDependencies({
      authenticate: vi.fn(async () => ({ user: null } as Awaited<ReturnType<typeof createContext>>)),
    });
    const response = makeResponse();

    await createStorageProxyHandler(dependencies)(makeRequest(ownedKey), response);

    expect(response.status).toHaveBeenCalledWith(401);
    expect(dependencies.isOwned).not.toHaveBeenCalled();
    expect(dependencies.fetcher).not.toHaveBeenCalled();
  });

  it("returns the same not-found response for a key not owned by the user", async () => {
    const dependencies = makeDependencies({ isOwned: vi.fn(async () => false) });
    const response = makeResponse();

    await createStorageProxyHandler(dependencies)(makeRequest(ownedKey), response);

    expect(response.status).toHaveBeenCalledWith(404);
    expect(response.send).toHaveBeenCalledWith("File not found");
    expect(dependencies.fetcher).not.toHaveBeenCalled();
  });

  it("rejects malformed keys before querying the ownership store", async () => {
    const dependencies = makeDependencies();
    const response = makeResponse();

    await createStorageProxyHandler(dependencies)(makeRequest("12/../../private.pdf"), response);

    expect(response.status).toHaveBeenCalledWith(404);
    expect(dependencies.isOwned).not.toHaveBeenCalled();
    expect(dependencies.fetcher).not.toHaveBeenCalled();
  });

  it("redirects only after ownership is confirmed and disables caching/referrers", async () => {
    const dependencies = makeDependencies();
    const response = makeResponse();

    await createStorageProxyHandler(dependencies)(makeRequest(ownedKey), response);

    expect(dependencies.isOwned).toHaveBeenCalledWith(ownedKey, 12);
    expect(dependencies.fetcher).toHaveBeenCalledOnce();
    expect(response.set).toHaveBeenCalledWith({
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    expect(response.redirect).toHaveBeenCalledWith(307, "https://files.example/signed-download");
  });
});
