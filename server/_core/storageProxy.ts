import type { Express } from "express";
import { ENV } from "./env";
import { sdk } from "./sdk";
import { getDocumentByFileKeyForUser } from "../db";

export function registerStorageProxy(app: Express) {
  app.get("/manus-storage/*", async (req, res) => {
    // Storage objects are private: never issue a signed URL before authenticating
    // the caller and checking the database ownership record.
    let user;
    try {
      user = await sdk.authenticateRequest(req);
    } catch {
      res.status(401).send("Authentication required");
      return;
    }

    if (!user || user.id <= 0) {
      res.status(401).send("Authentication required");
      return;
    }

    const key = (req.params as Record<string, string>)[0];
    if (!key || key.length > 512 || key.startsWith("/") || key.includes("\\") || key.split("/").some(part => part === "." || part === "..")) {
      res.status(404).send("File not found");
      return;
    }

    if (!ENV.forgeApiUrl || !ENV.forgeApiKey) {
      res.status(500).send("Storage proxy not configured");
      return;
    }

    try {
      const document = await getDocumentByFileKeyForUser(key, user.id);
      if (!document) {
        res.status(404).send("File not found");
        return;
      }

      const forgeUrl = new URL(
        "v1/storage/presign/get",
        ENV.forgeApiUrl.replace(/\\/+$/, "") + "/",
      );
      forgeUrl.searchParams.set("path", key);

      const forgeResp = await fetch(forgeUrl, {
        headers: { Authorization: `Bearer ${ENV.forgeApiKey}` },
        signal: AbortSignal.timeout(15_000),
      });

      if (!forgeResp.ok) {
        console.error(`[StorageProxy] forge error: ${forgeResp.status}`);
        res.status(502).send("Storage backend error");
        return;
      }

      const { url } = (await forgeResp.json()) as { url?: string };
      if (!url) {
        res.status(502).send("Empty signed URL from backend");
        return;
      }

      const signedUrl = new URL(url);
      if (signedUrl.protocol !== "https:") {
        res.status(502).send("Invalid storage URL");
        return;
      }

      res.set({
        "Cache-Control": "private, no-store, max-age=0",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      });
      res.redirect(307, signedUrl.toString());
    } catch (err) {
      console.error("[StorageProxy] failed:", err);
      res.status(502).send("Storage proxy error");
    }
  });
}
