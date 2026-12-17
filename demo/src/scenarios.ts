/**
 * Preset real-world scenarios for the TapGrant Interactive 1-Tap Approval Demo.
 */

import {
  Policy,
  type Effect,
  type GrantPurpose,
  type RevRank,
} from "../../ts/src/index.ts";

export interface DemoScenario {
  id: string;
  badge: string;
  badgeRank: RevRank | "compare";
  shortTitle: string;
  title: string;
  subtitle: string;
  appName: string;
  appDomain: string;
  clientId: string;
  actorLabel: string;
  actorDetail: string;
  scope: string;
  resource: string;
  purpose: GrantPurpose;
  policyLabel: string;
  /** Builds the actual TapGrant Policy used by the live engine (demo uses 2s poll interval for crisp interactivity). */
  createPolicy: () => Policy;
  summary: string;
  effects: Effect[];
  rpcToolName: string;
  rpcParams: Record<string, unknown>;
  /** True when the phone UI should display an explicit irreversible warning + confirmation checkbox. */
  requireIrreversibleConfirm?: boolean;
  /** Optional simulated token extras returned by onApprove. */
  tokenExtras: Record<string, unknown>;
}

export const DEMO_SCENARIOS: readonly DemoScenario[] = [
  {
    id: "reversible-issues",
    badge: "R · Reversible",
    badgeRank: "R",
    shortTitle: "Triage GitHub issues",
    title: "Triage open GitHub issues & draft 3 labels",
    subtitle: "Low-risk read + reversible label updates",
    appName: "RepoPilot",
    appDomain: "code.example",
    clientId: "repopilot-agent",
    actorLabel: "RepoPilot AI Agent",
    actorDetail: "MCP tool call · session #418",
    scope: "issues:read labels:write",
    resource: "https://code.example/mcp",
    purpose: "connect",
    policyLabel: "Policy.linkOnly() · single_use link",
    createPolicy: () =>
      new Policy({
        linkMode: "single_use",
        codeMode: "none",
        bindBrowser: true,
        expiresIn: 600,
        interval: 2,
        slowerIntervalStep: 3,
      }),
    summary: "Scan untriaged issues in acme/api-gateway and apply suggested priority labels to 3 tickets.",
    effects: [
      {
        id: "eff_read_issues",
        title: "Read open issues in acme/api-gateway",
        description: "Read-only query across 42 open tickets — no code or secrets are accessed.",
        rev: "R",
      },
      {
        id: "eff_apply_labels",
        title: "Apply priority & component labels to 3 issues",
        description: "Reversible metadata change; every label edit can be undone in one click.",
        rev: "R",
      },
    ],
    rpcToolName: "issues/triage_and_label",
    rpcParams: {
      repo: "acme/api-gateway",
      state: "open",
      limit: 3,
      apply_labels: ["triage", "p2-medium"],
    },
    tokenExtras: {
      token_type: "Bearer",
      expires_in: 900,
      allowed_tools: ["issues/list", "issues/add_labels"],
    },
  },
  {
    id: "costly-deploy",
    badge: "C · Costly",
    badgeRank: "C",
    shortTitle: "Deploy staging ($4.50)",
    title: "Trigger cloud build & deploy staging ($4.50)",
    subtitle: "Reversible write with metered compute spend",
    appName: "CloudForge",
    appDomain: "cloud.example",
    clientId: "deploy-copilot-cli",
    actorLabel: "Deploy Copilot CLI",
    actorDetail: "Branch release/v2.14 · commit 9c4f2a1",
    scope: "deploy:staging billing:compute",
    resource: "https://cloud.example/projects/web-app",
    purpose: "step_up",
    policyLabel: "Policy.stepUp() · single_use · 300s TTL",
    createPolicy: () =>
      new Policy({
        linkMode: "single_use",
        codeMode: "none",
        bindBrowser: true,
        expiresIn: 300,
        interval: 2,
        slowerIntervalStep: 3,
      }),
    summary: "Build container image and deploy revision 9c4f2a1 to staging.app.example (~$4.50).",
    effects: [
      {
        id: "eff_deploy_staging",
        title: "Build & deploy container to staging.app.example",
        description: "Replaces active staging revision; instant one-click rollback remains available.",
        rev: "C",
      },
      {
        id: "eff_compute_spend",
        title: "Estimated cloud build & preview spend: $4.50",
        description: "Charged against team staging budget; preview environment auto-stops after 4 hours.",
        rev: "C",
      },
    ],
    rpcToolName: "cloud/deploy_staging",
    rpcParams: {
      project: "web-app",
      git_ref: "release/v2.14",
      estimated_cost_usd: 4.5,
      auto_teardown_hours: 4,
    },
    tokenExtras: {
      token_type: "Bearer",
      expires_in: 180,
      cost_cap_usd: 5.0,
      one_shot: true,
    },
  },
  {
    id: "irreversible-refund",
    badge: "I · Irreversible",
    badgeRank: "I",
    shortTitle: "Issue €1,450 refund",
    title: "Issue €1,450 customer refund via Stripe",
    subtitle: "External financial transfer — cannot be undone",
    appName: "BillingOps",
    appDomain: "billing.example",
    clientId: "billing-ops-agent",
    actorLabel: "BillingOps AI Agent",
    actorDetail: "Step-up approval · external payout",
    scope: "refunds:create",
    resource: "https://billing.example/refunds/ch_3Qx92K",
    purpose: "step_up",
    policyLabel: "Policy.stepUp() · strict 1-shot · 300s TTL",
    createPolicy: () =>
      new Policy({
        linkMode: "single_use",
        codeMode: "none",
        bindBrowser: true,
        expiresIn: 300,
        interval: 2,
        slowerIntervalStep: 3,
      }),
    summary: "Refund €1,450.00 to Acme GmbH (invoice #INV-2026-8841) and email the credit note.",
    effects: [
      {
        id: "eff_stripe_refund",
        title: "Send €1,450.00 Stripe refund for charge ch_3Qx92K",
        description: "Transfers funds back to the customer's card immediately. Cannot be recalled once settled.",
        rev: "I",
      },
      {
        id: "eff_credit_note",
        title: "Email final credit note PDF to billing@acme-customer.example",
        description: "Locks invoice #INV-2026-8841 in the accounting ledger and dispatches an external email.",
        rev: "I",
      },
    ],
    rpcToolName: "stripe/create_refund",
    rpcParams: {
      charge_id: "ch_3Qx92K",
      amount_eur: 1450.0,
      invoice: "INV-2026-8841",
      reason: "duplicate_charge",
      irreversible: true,
    },
    requireIrreversibleConfirm: true,
    tokenExtras: {
      token_type: "Bearer",
      expires_in: 60,
      one_shot: true,
      step_up: true,
    },
  },
  {
    id: "compare-device-flow",
    badge: "Compare · Device Flow",
    badgeRank: "compare",
    shortTitle: "Connect Cursor MCP",
    title: "Connect Cursor MCP assistant to Acme Workspace",
    subtitle: "Visual 6-char code match — zero typing",
    appName: "Acme Workspace",
    appDomain: "workspace.example",
    clientId: "cursor-mcp",
    actorLabel: "Cursor MCP Assistant",
    actorDetail: "macOS Workstation · compare_only device flow",
    scope: "mcp:tools docs:read tasks:write",
    resource: "https://workspace.example/mcp",
    purpose: "connect",
    policyLabel: "Policy.compareCode() · single_use + compare_only",
    createPolicy: () =>
      new Policy({
        linkMode: "single_use",
        codeMode: "compare_only",
        bindBrowser: true,
        expiresIn: 600,
        interval: 2,
        slowerIntervalStep: 3,
      }),
    summary: "Pair Cursor MCP on your laptop with your Acme Workspace engineering docs & task board.",
    effects: [
      {
        id: "eff_read_docs",
        title: "Read architecture docs & sprint specs",
        description: "Lets Cursor inspect project docs and ADRs without copying static API keys into config files.",
        rev: "R",
      },
      {
        id: "eff_write_tasks",
        title: "Create & update tasks on your team sprint board",
        description: "All task changes are attributed to this paired session and can be revoked anytime.",
        rev: "C",
      },
    ],
    rpcToolName: "mcp/connect_server",
    rpcParams: {
      server: "https://workspace.example/mcp",
      client: "cursor-mcp",
      grant_mode: "compare_only",
    },
    tokenExtras: {
      token_type: "Bearer",
      expires_in: 3600,
      mcp_server: "https://workspace.example/mcp",
    },
  },
];

export function getScenarioById(id: string): DemoScenario {
  return DEMO_SCENARIOS.find((s) => s.id === id) ?? DEMO_SCENARIOS[0]!;
}
