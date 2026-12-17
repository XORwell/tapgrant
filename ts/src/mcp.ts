/**
 * Framework-neutral MCP tool wrapper. No MCP SDK dependency is required.
 * The server must treat thrown MCPApprovalError instances as tool errors.
 */
import { canonicalize, type ActionDescriptor } from "./action.ts";
import { consume, currentTimestamp, randomToken, sha256Hex, startDevice } from "./core.ts";
import { DeviceState, Policy, type Effect, type PollResult } from "./models.ts";
import { previewFromDict, type ApprovalPreview } from "./preview.ts";
import type { DeviceStore } from "./store.ts";

export type MCPRank = "R" | "C" | "I";
export type MCPApprovalStatus = "denied" | "expired" | "invalid_grant" | "action_mismatch";

export class MCPApprovalError extends Error {
  readonly status: MCPApprovalStatus;

  constructor(status: MCPApprovalStatus, message: string) {
    super(message);
    this.name = "MCPApprovalError";
    this.status = status;
  }
}

export interface MCPApprovalRequest {
  toolName: string;
  effect: MCPRank;
  operation: string;
  status: "pending";
  approvalUrl: string;
  userCode: string | null;
  expiresIn: number;
  actionDigest: string;
}

export interface MCPApprovalGateOptions {
  store: DeviceStore;
  policy: Policy;
  clientId: string;
  resource: string;
  verificationUri: string;
  notify(request: MCPApprovalRequest): void | Promise<void>;
  timeout?: number;
  pollInterval?: number;
}

export type MCPPreviewFactory = (
  arguments_: Readonly<Record<string, unknown>>,
) => ApprovalPreview;

export class MCPApprovalGate {
  private readonly timeout: number;
  private readonly pollInterval: number;
  private readonly options: MCPApprovalGateOptions;

  constructor(options: MCPApprovalGateOptions) {
    this.options = options;
    this.timeout = options.timeout ?? options.policy.expiresIn;
    this.pollInterval = options.pollInterval ?? 100;
    if (this.timeout <= 0 || this.pollInterval <= 0) {
      throw new RangeError("timeout and pollInterval must be positive");
    }
  }

  async execute<T>(
    toolName: string,
    arguments_: Record<string, unknown>,
    handler: (arguments_: Record<string, unknown>) => T | Promise<T>,
    config: { effect: MCPRank; operation?: string; preview: MCPPreviewFactory },
  ): Promise<T> {
    const { store, policy, clientId, resource, verificationUri } = this.options;
    const operation = config.operation ?? toolName;
    const ttl = Math.min(policy.expiresIn, Math.max(1, Math.floor(this.timeout)));
    const now = currentTimestamp();
    const actionId = randomToken("mcp_", 18);
    const snapshot = JSON.parse(canonicalize(arguments_)) as Record<string, unknown>;
    const preview = previewFromDict(config.preview(snapshot));
    const action = await this.action(
      toolName, operation, snapshot, config.effect, actionId, now, ttl, clientId, resource,
    );
    const grantPolicy = new Policy({
      linkMode: policy.linkMode,
      codeMode: policy.codeMode,
      bindBrowser: policy.bindBrowser,
      expiresIn: ttl,
      interval: policy.interval,
      slowerIntervalStep: policy.slowerIntervalStep,
      deviceCodePrefix: policy.deviceCodePrefix,
      linkSecretPrefix: policy.linkSecretPrefix,
      seatPrefix: policy.seatPrefix,
    });
    const effect: Effect = { id: toolName, title: `Run tool ${toolName}`, rev: config.effect };
    const issued = await startDevice(store, grantPolicy, {
      clientId,
      scope: `tool:${toolName}`,
      resource,
      verificationUri,
      effects: [effect],
      purpose: "step_up",
      summary: `Allow MCP tool ${toolName}`,
      action,
      preview,
    });
    await this.options.notify({
      toolName,
      effect: config.effect,
      operation,
      status: "pending",
      approvalUrl:
        issued.response.verification_uri_complete ?? issued.response.verification_uri,
      userCode: issued.response.user_code ?? null,
      expiresIn: ttl,
      actionDigest: await sha256Hex(canonicalize(action)),
    });

    const deviceHash = await sha256Hex(issued.deviceCode);
    const deadline = Date.now() + this.timeout;
    while (true) {
      const session = await store.getByDeviceHash(deviceHash);
      if (!session) throw new MCPApprovalError("invalid_grant", "MCP approval is no longer available");
      if (session.state === DeviceState.DENIED) {
        await consume(store, issued.deviceCode, clientId);
        throw new MCPApprovalError("denied", "Human denied MCP tool execution");
      }
      if (session.state === DeviceState.APPROVED) break;
      if (session.until <= currentTimestamp() || Date.now() >= deadline) {
        throw new MCPApprovalError("expired", "MCP tool approval expired");
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(this.pollInterval, deadline - Date.now())));
    }

    const liveAction = await this.action(
      toolName, operation, arguments_, config.effect, actionId, now, ttl, clientId, resource,
    );
    const result = await consume(store, issued.deviceCode, clientId, liveAction);
    if (result.status !== "approved") throwApprovalResult(result);
    return await handler(snapshot);
  }

  private async action(
    toolName: string,
    operation: string,
    arguments_: Record<string, unknown>,
    effect: MCPRank,
    actionId: string,
    now: number,
    ttl: number,
    clientId: string,
    resource: string,
  ): Promise<ActionDescriptor> {
    return {
      action_id: actionId,
      action_type: "mcp_tool",
      operation,
      client_id: clientId,
      resource,
      target: toolName,
      payload_digest: await sha256Hex(canonicalize(arguments_)),
      effects: [effect],
      created_at: now,
      expires_at: now + ttl,
    };
  }
}

function throwApprovalResult(result: PollResult): never {
  switch (result.status) {
    case "denied":
      throw new MCPApprovalError("denied", "Human denied MCP tool execution");
    case "expired":
      throw new MCPApprovalError("expired", "MCP tool approval expired");
    case "action_mismatch":
      throw new MCPApprovalError("action_mismatch", "MCP tool arguments changed after approval");
    default:
      throw new MCPApprovalError("invalid_grant", "MCP approval could not be consumed");
  }
}

export function requiresApproval<T>(
  gate: MCPApprovalGate,
  config: {
    toolName: string;
    effect: MCPRank;
    operation?: string;
    preview: MCPPreviewFactory;
  },
  handler: (arguments_: Record<string, unknown>) => T | Promise<T>,
): (arguments_: Record<string, unknown>) => Promise<T> {
  return (arguments_) =>
    gate.execute(config.toolName, arguments_, handler, {
      effect: config.effect,
      operation: config.operation,
      preview: config.preview,
    });
}
