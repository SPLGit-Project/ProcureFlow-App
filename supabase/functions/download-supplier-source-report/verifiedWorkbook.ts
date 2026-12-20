export async function verifiedWorkbook(
  file: Blob,
  expectedSize: number,
  expectedSha256: string,
): Promise<ArrayBuffer | null> {
  if (file.size !== expectedSize) return null;
  const bytes = await file.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const digest = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return digest === expectedSha256 ? bytes : null;
}
