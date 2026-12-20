import { verifiedWorkbook } from "./verifiedWorkbook.ts";

const digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

Deno.test("returns the exact reviewed bytes", async () => {
  const original = new Blob(["abc"]);
  const verified = await verifiedWorkbook(original, 3, digest);
  if (!verified || new TextDecoder().decode(verified) !== "abc") {
    throw new Error("Verified download did not preserve the reviewed bytes");
  }
});

Deno.test("holds changed bytes even when the length is unchanged", async () => {
  if (await verifiedWorkbook(new Blob(["abd"]), 3, digest) !== null) {
    throw new Error("Download accepted a source with a different digest");
  }
});

Deno.test("holds a different length before reading the replacement bytes", async () => {
  if (await verifiedWorkbook(new Blob(["abc"]), 4, digest) !== null) {
    throw new Error("Download accepted a source with a different length");
  }
});
