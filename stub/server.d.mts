export function startStub(opts?: {
  port?: number; secret?: string; webhookSecret?: string; delayMs?: number;
  allowedHosts?: string[]; maxConcurrent?: number; maxQueue?: number; maxBodyBytes?: number;
}): Promise<{ server: import("node:http").Server; port: number; close: () => Promise<void> }>;
