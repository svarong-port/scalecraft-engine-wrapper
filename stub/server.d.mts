export function startStub(opts?: { port?: number; secret?: string; webhookSecret?: string; delayMs?: number }): Promise<{
  server: import("node:http").Server; port: number; close: () => Promise<void>;
}>;
