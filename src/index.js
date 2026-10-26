const encoder = new TextEncoder();

function safeCompare(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

async function verifySignature(payload, signature, secret) {
  if (!signature?.startsWith("sha256=") || !secret) return false;
  const hex = signature.slice(7);
  if (!/^[a-f0-9]{64}$/i.test(hex)) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, payload));
  const provided = new Uint8Array(hex.match(/.{2}/g).map((x) => parseInt(x, 16)));
  return safeCompare(digest, provided);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ ok: true, service: "promore-auto-responder", sendingEnabled: false });
    }
    if (url.pathname !== "/webhook") return new Response("Not Found", { status: 404 });
    if (request.method === "GET") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      const challenge = url.searchParams.get("hub.challenge");
      if (mode !== "subscribe" || !env.META_VERIFY_TOKEN || !token || !challenge) return new Response("Forbidden", { status: 403 });
      if (!safeCompare(encoder.encode(token), encoder.encode(env.META_VERIFY_TOKEN))) return new Response("Forbidden", { status: 403 });
      return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
    }
    if (request.method === "POST") {
      if (!env.META_APP_SECRET) return new Response("Webhook not configured", { status: 503 });
      const buffer = await request.arrayBuffer();
      if (buffer.byteLength > 1024 * 1024) return new Response("Payload too large", { status: 413 });
      const authenticated = await verifySignature(buffer, request.headers.get("x-hub-signature-256"), env.META_APP_SECRET);
      if (!authenticated) return new Response("Unauthorized", { status: 401 });
      try {
        const event = JSON.parse(new TextDecoder().decode(buffer));
        console.log(JSON.stringify({ event: "webhook_received", object: event.object, entries: event.entry?.length ?? 0 }));
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }
      // Intentional dry run: no public replies or private messages until eligibility rules,
      // deduplication, permissions and explicit send configuration are implemented.
      return new Response("EVENT_RECEIVED", { status: 200 });
    }
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
};
