export const REPLY_COUNT = 200;
export const LINK_TOKEN = "{link}";
export const HAS_URL = /https?:|www\.|(?:[\p{L}\d-]+\.)+[\p{L}]{2,}(?=$|[^\p{L}\d-])/iu;
export const DM_PROMISE = /\b(?:sent|check your dm|in your dm|inbox|messaged you|we(?:'|’)ll dm|send you (?:a dm|a message))\b/i;

const DM_CONFIRMATIONS = [
  "We sent the link to your DMs.",
  "The link just landed in your DMs.",
  "Your link is in your DMs!",
  "We popped the link into your DMs.",
  "The link is waiting in your DMs.",
  "Check your DMs for the link!"
];

function normalize(text) {
  return (text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
}

export function validateReplies(list, channel) {
  if (!Array.isArray(list) || list.length !== REPLY_COUNT) {
    throw new Error(channel + " must contain exactly " + REPLY_COUNT + " entries");
  }
  const normalized = new Set();
  return list.map((entry, index) => {
    const text = typeof entry === "string" ? entry.trim() : "";
    const tokens = text.split(LINK_TOKEN).length - 1;
    const prose = text.replaceAll(LINK_TOKEN, "");
    const key = normalize(prose);
    const emojiCount = [...new Intl.Segmenter().segment(text)]
      .filter(({ segment }) => /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(segment)).length;
    const isPublic = channel === "publicReplies";
    if (!key || text.length > (isPublic ? 160 : 500) || /[\r\n{}]/.test(prose) || HAS_URL.test(prose) ||
        tokens !== (isPublic ? 0 : 1) || emojiCount > (isPublic ? 1 : 2) ||
        (isPublic && (DM_PROMISE.test(text) || key.split(" ").length < 8 || key.split(" ").length > 18)) ||
        (!isPublic && !/(?:^|\s)\{link\}(?:$|\s)/.test(text))) {
      throw new Error(channel + " entry " + (index + 1) + " violates template rules");
    }
    if (normalized.has(key)) throw new Error(channel + " entry " + (index + 1) + " is a duplicate");
    normalized.add(key);
    return text;
  });
}

export function validateLibrary(library) {
  return {
    publicReplies: validateReplies(library?.publicReplies, "publicReplies"),
    privateReplies: validateReplies(library?.privateReplies, "privateReplies")
  };
}

// Replies for the "Demo" flow come from config instead of the stored library.
export async function selectDemoReplies(demo, commentId, link) {
  const digest = new DataView(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("demo:" + commentId)));
  return {
    version: "demo",
    dmConfirmation: DM_CONFIRMATIONS[digest.getUint32(8) % DM_CONFIRMATIONS.length],
    publicReply: demo.publicReplies[digest.getUint32(0) % demo.publicReplies.length],
    privateReply: demo.privateReplies[digest.getUint32(4) % demo.privateReplies.length].replace(LINK_TOKEN, () => link)
  };
}

export async function selectReplies(library, commentId, link) {
  const digest = new DataView(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(library.version + ":" + commentId)));
  return {
    version: library.version,
    dmConfirmation: DM_CONFIRMATIONS[digest.getUint32(8) % DM_CONFIRMATIONS.length],
    publicReply: library.publicReplies[digest.getUint32(0) % library.publicReplies.length],
    privateReply: library.privateReplies[digest.getUint32(4) % library.privateReplies.length].replace(LINK_TOKEN, () => link)
  };
}
