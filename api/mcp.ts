import crypto from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { handleRpc } from "../src/mcp";

// ключ — в адресе (/mcp/<MCP_SECRET>): коннекторы Claude не умеют слать свой заголовок с токеном.
// Заголовок Authorization: Bearer <MCP_SECRET> тоже принимается — для других клиентов.
function authorized(req: VercelRequest): boolean {
  const secret = process.env.MCP_SECRET || "";
  if (secret.length < 16) return false;
  const bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const given = String(req.query.key || "") || bearer;
  const a = new Uint8Array(Buffer.from(given)), b = new Uint8Array(Buffer.from(secret));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!authorized(req)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  // сервер без сессий и без потока событий от сервера — только POST
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "method not allowed" });
    return;
  }
  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); return; }
  }
  const batch = Array.isArray(body);
  const replies = (await Promise.all((batch ? body : [body]).map(handleRpc))).filter((r) => r !== null);
  if (!replies.length) { res.status(202).end(); return; }
  res.status(200).json(batch ? replies : replies[0]);
}
