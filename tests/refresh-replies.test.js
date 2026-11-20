import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("manual generation makes one distinct request per channel", async t => {
  const directory = await mkdtemp(join(tmpdir(), "promore-refresh-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = join(directory, "mock.mjs");
  const output = join(directory, "library.json");
  await writeFile(fixture, `
    import assert from "node:assert/strict";
    const calls = [];
    globalThis.fetch = async (url, request) => {
      assert.equal(url, "https://api.openai.com/v1/responses");
      const data = JSON.parse(request.body);
      const name = data.text.format.name;
      calls.push(name);
      assert.match(data.input, /vary openings/);
      assert.match(data.instructions, name === "publicReplies" ? /8–18 words/ : /exactly one \\{link\\}/);
      const replies = Array.from({ length: 200 }, (_, index) => name === "publicReplies"
        ? "Love your taste and your next nail mood number " + index
        : "Find your next favorite shade in collection " + index + " {link}");
      return Response.json({ status: "completed", output: [{ content: [{ type: "output_text", text: JSON.stringify({ replies }) }] }] });
    };
    process.on("exit", () => assert.deepEqual(calls.sort(), ["privateReplies", "publicReplies"]));
  `);
  execFileSync(process.execPath, ["--import", fixture, "scripts/refresh-replies.js", "generate", output], {
    env: { ...process.env, OPENAI_API_KEY: "test-only" }
  });
  const library = JSON.parse(await readFile(output, "utf8"));
  assert.equal(library.publicReplies.length, 200);
  assert.equal(library.privateReplies.length, 200);
});
