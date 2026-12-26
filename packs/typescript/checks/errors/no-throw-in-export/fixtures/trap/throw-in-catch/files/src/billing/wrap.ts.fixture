export function load(read: () => string): string {
  try {
    return read();
  } catch (cause) {
    throw new Error("load failed", { cause });
  }
}
