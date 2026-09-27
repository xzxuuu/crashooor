export function isReadOnlyStream(status: string, streamId: string | null): boolean {
  return status !== "live" || streamId === null || streamId === "demo-stream";
}
