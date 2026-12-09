// Test shim for https://deno.land/std/http/server.ts: capture the handler instead of
// listening on a port.
export function serve(handler: (req: Request) => Promise<Response>): void {
  globalThis.__edgeHarness.lastHandler = handler
}
