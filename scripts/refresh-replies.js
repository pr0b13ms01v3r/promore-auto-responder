import { validateLibrary, validateReplies, REPLY_COUNT } from "../src/reply-library.js";
import { readFile, writeFile } from "node:fs/promises";

const brand = "Promore Cosmetics voice is warm, playful, lightly sassy and confident, like a beauty-loving friend. No forced slang, exaggerated hype, unsupported claims, offers, personalization or generic customer-service language.";
const guidelines = {
  publicReplies: "Write public Instagram comments, 8–18 words and 1–2 brief sentences each, at most one emoji. Acknowledge interest and add nail or beauty personality when natural. No links, placeholders, or claims or promises about sending a DM.",
  privateReplies: "Write concise, warm Instagram DMs that help someone find what they asked for. Include exactly one {link} surrounded by whitespace or at the end, and no other links. Use at most two emojis. Make the voice more direct and helpful than a public acknowledgement."
};

async function generate(channel, key) {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    redirect: "error",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(300_000),
    body: JSON.stringify({
      model: process.env.REPLY_GENERATION_MODEL || "gpt-5-mini",
      instructions: brand + " " + guidelines[channel],
      input: "Generate exactly " + REPLY_COUNT + " standalone replies. Deliberately vary openings, vocabulary, cadence, emotional energy, and sentence structure. Mix warm, witty, and quietly confident styles. Every entry must use distinct phrasing and ideas. Do not create variants by swapping a word, punctuation, or an emoji. Do not number the items.",
      text: { format: { type: "json_schema", name: channel, strict: true, schema: {
        type: "object", additionalProperties: false, required: ["replies"],
        properties: { replies: { type: "array", items: { type: "string" } } }
      } } },
      max_output_tokens: 16000,
      store: false
    })
  });
  if (!response.ok) throw new Error(channel + " generation failed (HTTP " + response.status + ")");
  const result = await response.json();
  const output = result.output?.flatMap(item => item.content ?? []).find(part => part.type === "output_text")?.text;
  if (result.status !== "completed" || !output) throw new Error(channel + " generation did not complete");
  return validateReplies(JSON.parse(output).replies, channel);
}

function nearDuplicates(list) {
  const words = list.map(text => new Set(text.toLowerCase().replace("{link}", "").match(/[\p{L}\p{N}]+/gu)));
  const pairs = [];
  for (let right = 1; right < words.length; right++) {
    for (let left = 0; left < right; left++) {
      const shared = [...words[left]].filter(word => words[right].has(word)).length;
      if (shared / (words[left].size + words[right].size - shared) >= 0.8) pairs.push([left + 1, right + 1]);
    }
  }
  return pairs;
}

async function main() {
  const [command, file] = process.argv.slice(2);
  if (!["generate", "publish", "rollback"].includes(command) || (command !== "rollback" && !file)) {
    throw new Error("Usage: npm run replies -- generate <file> | publish <file> | rollback");
  }
  if (command === "generate") {
    const key = process.env.OPENAI_API_KEY;
    if (!key) throw new Error("OPENAI_API_KEY is required in the maintenance environment");
    const [publicReplies, privateReplies] = await Promise.all([
      generate("publicReplies", key), generate("privateReplies", key)
    ]);
    for (const [channel, replies] of Object.entries({ publicReplies, privateReplies })) {
      const pairs = nearDuplicates(replies);
      if (pairs.length) console.warn(channel + " near-duplicate entry pairs to review:", pairs.length, "pairs. First 20:", JSON.stringify(pairs.slice(0, 20)));
    }
    await writeFile(file, JSON.stringify({ publicReplies, privateReplies }, null, 2) + "\n", { flag: "wx" });
    console.log("Generated both libraries at " + file);
    return;
  }
  const token = process.env.REPLY_LIBRARY_ADMIN_TOKEN;
  if (!token || !process.env.REPLY_LIBRARY_WORKER_URL) throw new Error("Set REPLY_LIBRARY_ADMIN_TOKEN and REPLY_LIBRARY_WORKER_URL");
  const endpoint = new URL("/admin/reply-library" + (command === "rollback" ? "/rollback" : ""), process.env.REPLY_LIBRARY_WORKER_URL);
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1")) {
    throw new Error("Use HTTPS for a remote Worker");
  }
  const body = command === "publish" ? JSON.stringify(validateLibrary(JSON.parse(await readFile(file, "utf8")))) : undefined;
  const response = await fetch(endpoint, {
    method: command === "publish" ? "PUT" : "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body, redirect: "error", signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) throw new Error("Library " + command + " failed (HTTP " + response.status + ")");
  console.log("Active library:", await response.json());
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
