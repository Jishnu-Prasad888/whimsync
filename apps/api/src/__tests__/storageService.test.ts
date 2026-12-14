import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Readable } from "node:stream";
import { Client } from "minio";
import { storageService } from "../services/storageService";

describe("StorageService.getObjectAsString", () => {
  let spy: { mockRestore: () => void } | undefined;
  afterEach(() => spy?.mockRestore());

  const serve = (stream: Readable) => {
    spy = spyOn(Client.prototype, "getObject").mockResolvedValue(
      // biome-ignore lint/suspicious/noExplicitAny: minio's stream type is wider than needed
      stream as any,
    );
  };

  test("keeps multi-byte characters that span stream chunks intact", async () => {
    const text = "aé€😀 日本語";
    const bytes = Buffer.from(text);
    // One byte per chunk splits every multi-byte character
    serve(Readable.from([...bytes].map((b) => Buffer.from([b]))));

    expect(await storageService.getObjectAsString("key")).toBe(text);
  });

  test("returns an empty string for an empty object", async () => {
    serve(Readable.from([]));
    expect(await storageService.getObjectAsString("key")).toBe("");
  });

  test("rejects when the stream fails part-way", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    serve(
      Readable.from(
        (async function* () {
          yield Buffer.from("partial");
          throw new Error("connection lost");
        })(),
      ),
    );
    expect(storageService.getObjectAsString("key")).rejects.toThrow(
      "connection lost",
    );
    await Bun.sleep(0);
    log.mockRestore();
  });
});
