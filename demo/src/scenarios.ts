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
    id: "reversible-jobs",
    badge: "R · Reversible",
    badgeRank: "R",
    shortTitle: "Search jobs in Munich",
    title: "Search jobs in Munich & save 3 matches",
    subtitle: "Low-risk read + private draft bookmarks",
    appName: "CareerScout",
    appDomain: "jobs.example",
    clientId: "career-scout-agent",
    actorLabel: "CareerScout AI Agent",
    actorDetail: "MCP tool call · session #418",
    scope: "jobs:search bookmarks:write",
    resource: "https://jobs.example/mcp",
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
    summary: "Search Munich software roles and save the top 3 matches to your private shortlist.",
    effects: [
      {
        id: "eff_search_munich",
        title: "Search public engineering roles in Munich",
        description: "Read-only query across 420 open listings — no personal data leaves your account.",
        rev: "R",
      },
      {
        id: "eff_save_shortlist",
        title: "Save 3 matched jobs to your private shortlist",
        description: "Creates draft bookmarks only visible to you; delete anytime with one click.",
        rev: "R",
      },
    ],
    rpcToolName: "jobs/search_and_bookmark",
    rpcParams: {
      location: "Munich, DE",
      role: "Senior Systems Engineer",
      limit: 3,
      save_to_shortlist: true,
    },
    tokenExtras: {
      token_type: "Bearer",
      expires_in: 900,
      allowed_tools: ["jobs/search", "bookmarks/create"],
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
    id: "irreversible-application",
    badge: "I · Irreversible",
    badgeRank: "I",
    shortTitle: "Send CV to Siemens AG",
    title: "Send job application + CV to Siemens AG",
    subtitle: "External disclosure — cannot be unsent",
    appName: "CareerScout",
    appDomain: "jobs.example",
    clientId: "career-scout-agent",
    actorLabel: "CareerScout AI Agent",
    actorDetail: "Step-up approval · external submission",
    scope: "applications:submit",
    resource: "https://jobs.example/applications/siemens-ag",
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
    summary: "Submit your full application and CV PDF to Siemens AG (Principal Platform Engineer, Munich).",
    effects: [
      {
        id: "eff_submit_cv",
        title: "Send full CV PDF & personal contact details to Siemens AG",
        description: "Discloses name, phone, email, and work history to an external company. Cannot be recalled.",
        rev: "I",
      },
      {
        id: "eff_cover_letter",
        title: "Dispatch cover letter email as alex.rivera@example.com",
        description: "Delivered immediately to recruiting@siemens.example with attachment CV_Alex_Rivera.pdf.",
        rev: "I",
      },
    ],
    rpcToolName: "applications/submit_external",
    rpcParams: {
      employer: "Siemens AG",
      role: "Principal Platform Engineer (Munich)",
      attachment: "CV_Alex_Rivera.pdf",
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
    title: "Connect Cursor MCP assistant to Töpfchen",
    subtitle: "Visual 6-char code match — zero typing",
    appName: "Töpfchen",
    appDomain: "toepfchen.app",
    clientId: "cursor-mcp",
    actorLabel: "Cursor MCP Assistant",
    actorDetail: "macOS Workstation · compare_only device flow",
    scope: "mcp:tools recipes:read pantry:write",
    resource: "https://toepfchen.app/mcp",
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
    summary: "Pair Cursor MCP on your laptop with your Töpfchen kitchen & meal-planner account.",
    effects: [
      {
        id: "eff_read_recipes",
        title: "Read your saved recipes & pantry inventory",
        description: "Lets Cursor suggest meals using ingredients you already have at home.",
        rev: "R",
      },
      {
        id: "eff_grocery_list",
        title: "Add & edit items on your weekly grocery list",
        description: "All list changes can be edited or reverted inside Töpfchen anytime.",
        rev: "C",
      },
    ],
    rpcToolName: "mcp/connect_server",
    rpcParams: {
      server: "https://toepfchen.app/mcp",
      client: "cursor-mcp",
      grant_mode: "compare_only",
    },
    tokenExtras: {
      token_type: "Bearer",
      expires_in: 3600,
      mcp_server: "https://toepfchen.app/mcp",
    },
  },
];

export function getScenarioById(id: string): DemoScenario {
  return DEMO_SCENARIOS.find((s) => s.id === id) ?? DEMO_SCENARIOS[0]!;
}
