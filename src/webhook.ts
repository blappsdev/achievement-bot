import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { createServer, type Server } from "node:http";
import { type Client, Routes } from "discord.js";
import { recordEvent } from "./telemetry.js";

// Discord only reports "someone added the app" over HTTP, not the Gateway, so
// this needs a public HTTPS address (set on the app's Webhooks page).

const MAX_BODY_BYTES = 256 * 1024;
// Discord retries for up to 10 minutes. Older than that is a replay.
const MAX_AGE_SECONDS = 15 * 60;
// DER header that turns Discord's raw 32-byte Ed25519 key into an SPKI key.
const ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

interface WebhookPayload {
  type: number;
  event?: { type: string; data?: { user?: { id: string } } };
}

export function parsePublicKey(hex: string): KeyObject {
  return createPublicKey({ key: Buffer.concat([ED25519_PREFIX, Buffer.from(hex, "hex")]), format: "der", type: "spki" });
}

export function createWebhookServer(publicKey: KeyObject, onAuthorized: (userId: string) => Promise<void>): Server {
  return createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/discord/events") {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("error", () => {});
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const signature = Buffer.from(String(req.headers["x-signature-ed25519"] ?? ""), "hex");
      const timestamp = Buffer.from(String(req.headers["x-signature-timestamp"] ?? ""));
      // Discord sends bad signatures on purpose and expects a 401.
      if (signature.length !== 64 || !verify(null, Buffer.concat([timestamp, body]), publicKey, signature)) {
        res.writeHead(401).end();
        return;
      }
      if (Math.abs(Date.now() / 1000 - Number(timestamp.toString())) > MAX_AGE_SECONDS) {
        res.writeHead(401).end();
        return;
      }
      let payload: WebhookPayload;
      try {
        payload = JSON.parse(body.toString("utf8")) as WebhookPayload;
      } catch {
        res.writeHead(400).end();
        return;
      }
      // Answered before the DM: Discord retries after 3 seconds.
      res.writeHead(204).end();
      const userId = payload.event?.data?.user?.id;
      if (payload.type === 1 && payload.event?.type === "APPLICATION_AUTHORIZED" && userId) {
        onAuthorized(userId).catch((err) => {
          console.error(`[webhook] install event failed: ${err instanceof Error ? err.message : err}`);
        });
      }
    });
  });
}

export async function startWebhookServer(client: Client): Promise<void> {
  const app = (await client.rest.get(Routes.currentApplication())) as { verify_key: string };
  const port = Number(process.env.PORT) || 4100;
  // Only counted. No welcome DM: Discord's Developer Policy needs explicit
  // permission to message someone, and adding the app isn't that. /help and
  // the app's description explain how to start.
  const server = createWebhookServer(parsePublicKey(app.verify_key), async () => {
    console.log("[webhook] the app was added");
    recordEvent("welcome", {});
  });
  server.on("error", (err) => console.error(`[webhook] ${err.message}`));
  server.listen(port, () => console.log(`[webhook] listening on ${port}`));
}
