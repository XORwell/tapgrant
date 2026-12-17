/**
 * TapGrant Interactive 1-Tap Approval Demo — Browser UI Controller.
 *
 * Supports two modes in a single zero-CDN static app:
 * 1. Split-screen mode (default): Simulated AI Agent + Live Terminal (left) and Smartphone Approval View (right)
 * 2. Standalone Phone Tab (?mode=phone&sid=...&c=...): Syncs live with the Agent tab via BroadcastChannel
 */

import { escapeHtml, randomToken } from "../../ts/src/index.ts";
import {
  DEMO_CHANNEL_NAME,
  DEMO_USER,
  REV_LABELS,
  TapGrantDemoEngine,
  type BridgeMessage,
  type PhoneDecideResult,
  type PhoneOpenResult,
  type SerializedCardView,
} from "./engine.ts";
import { renderQrSvg } from "./qr.ts";
import { DEMO_SCENARIOS, getScenarioById } from "./scenarios.ts";

type EmbeddedPhoneState =
  | { view: "notification" }
  | { view: "login"; seat: string; redirectLocation: string; appName: string; appDomain: string }
  | { view: "card"; seat: string; card: SerializedCardView; confirmedIrreversible: boolean }
  | { view: "remote_active" }
  | { view: "result"; outcome: "approved" | "denied" | "gone" | "expired"; title: string; subtitle: string; detail?: string };

function qs<T extends HTMLElement = HTMLElement>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`Missing DOM element: ${selector}`);
  return el;
}

function getTheme(): "dark" | "light" {
  try {
    const saved = localStorage.getItem("tapgrant-demo-theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // ignore storage access errors
  }
  return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function applyTheme(theme: "dark" | "light"): void {
  document.documentElement.setAttribute("data-theme", theme);
  try {
    localStorage.setItem("tapgrant-demo-theme", theme);
  } catch {
    // ignore
  }
  const btn = document.getElementById("theme-toggle");
  if (btn) {
    btn.textContent = theme === "dark" ? "☀ Light" : "☾ Dark";
    btn.setAttribute("aria-label", `Switch to ${theme === "dark" ? "light" : "dark"} theme`);
  }
}

function formatDuration(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function buildSecondTabUrl(sid: string, scenarioId: string, linkSecret: string): string {
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("mode", "phone");
  url.searchParams.set("sid", sid);
  url.searchParams.set("sc", scenarioId);
  url.searchParams.set("c", linkSecret);
  return url.toString();
}

function renderEffectsHtml(card: SerializedCardView): string {
  const order: readonly ("I" | "C" | "R")[] = ["I", "C", "R"];
  const sorted = [...card.effects].sort((a, b) => order.indexOf(a.rev) - order.indexOf(b.rev));

  return sorted
    .map((eff) => {
      const rankClass = `rank-pill rank-${eff.rev}`;
      const cardClass = eff.rev === "I" ? "effect-item effect-I" : `effect-item effect-${eff.rev}`;
      return `
        <li class="${cardClass}">
          <div class="effect-head">
            <span class="effect-title">${escapeHtml(eff.title)}</span>
            <span class="${rankClass}" title="${escapeHtml(REV_LABELS[eff.rev])}">${escapeHtml(eff.rev)}</span>
          </div>
          ${eff.description ? `<p class="effect-desc">${escapeHtml(eff.description)}</p>` : ""}
          <div class="effect-rev-label">${escapeHtml(REV_LABELS[eff.rev])}</div>
        </li>
      `;
    })
    .join("");
}

function renderCardMarkup(
  card: SerializedCardView,
  confirmedIrreversible: boolean,
  isRemoteTab: boolean,
): string {
  const hasIrreversible = card.effects.some((e) => e.rev === "I");
  const needsConfirm = card.requireIrreversibleConfirm && hasIrreversible;
  const approveDisabled = needsConfirm && !confirmedIrreversible;
  const approveLabel = hasIrreversible
    ? "Yes, permanently allow"
    : card.purpose === "step_up"
      ? "Allow this action"
      : "Allow access";

  const compareBlock =
    card.codeMode === "compare_only" && card.userCode
      ? `
        <div class="phone-compare-box">
          <div class="compare-label">Compare code with your device · never type</div>
          <div class="compare-code">${escapeHtml(card.userCode)}</div>
          <div class="compare-hint">Verify this 6-char code matches your agent terminal</div>
        </div>
      `
      : "";

  const irreversibleBanner = hasIrreversible
    ? `
      <div class="irreversible-alert" role="alert">
        <span class="alert-icon" aria-hidden="true">⚠</span>
        <div>
          <strong>Irreversible action (Rank I)</strong>
          <p>Once approved, this cannot be unread, unsent, or undone.</p>
        </div>
      </div>
    `
    : "";

  const confirmCheckbox = needsConfirm
    ? `
      <label class="confirm-check">
        <input type="checkbox" id="irreversible-confirm" ${confirmedIrreversible ? "checked" : ""}>
        <span>I reviewed the recipient and understand this cannot be undone</span>
      </label>
    `
    : "";

  return `
    <div class="phone-card">
      <div class="card-app-row">
        <div class="app-badge">${escapeHtml(card.appName)}</div>
        <span class="purpose-chip purpose-${escapeHtml(card.purpose)}">
          ${card.purpose === "step_up" ? "1-Shot Step-Up" : "Device Connect"}
        </span>
      </div>

      <div class="signed-in-row">
        <span class="avatar-dot" aria-hidden="true">AR</span>
        <div>
          <div class="signed-in-name">${escapeHtml(card.person?.name ?? DEMO_USER.name)}</div>
          <div class="signed-in-sub">${escapeHtml(card.person?.email ?? DEMO_USER.email)} · existing app session</div>
        </div>
      </div>

      <div class="actor-card">
        <div class="actor-eyebrow">Who is acting</div>
        <div class="actor-title">${escapeHtml(card.actorLabel)}</div>
        <div class="actor-meta">
          <code>${escapeHtml(card.clientId)}</code> · ${escapeHtml(card.actorDetail)}
        </div>
      </div>

      ${compareBlock}
      ${irreversibleBanner}

      <p class="card-summary">${escapeHtml(card.summary)}</p>

      <ul class="effects-list">
        ${renderEffectsHtml(card)}
      </ul>

      ${confirmCheckbox}

      <div class="card-actions">
        <button
          type="button"
          class="btn-approve ${hasIrreversible ? "btn-approve-danger" : ""}"
          data-action="approve"
          ${approveDisabled ? "disabled" : ""}
        >
          ${escapeHtml(approveLabel)}
        </button>
        <button type="button" class="btn-deny" data-action="deny">Deny</button>
      </div>

      <div class="card-footnote">
        ${isRemoteTab ? "Synced live via BroadcastChannel · " : ""}Seat cookie bound · Only tap Allow if you started this
      </div>
    </div>
  `;
}

function renderLoginGateMarkup(
  appName: string,
  appDomain: string,
  redirectLocation: string,
): string {
  return `
    <div class="phone-login-card">
      <div class="login-pill-row">
        <span class="pill-http">303 → ${escapeHtml(redirectLocation)}</span>
      </div>
      <div class="login-brand">${escapeHtml(appName)}</div>
      <h3 class="login-heading">Sign in to continue</h3>
      <p class="login-copy">
        Your phone wasn't signed in to <strong>${escapeHtml(appDomain)}</strong> yet.
        TapGrant redirected you to your app's own login page without losing your approval request.
      </p>

      <div class="seat-preserved-box">
        <div class="seat-row">
          <span class="seat-dot"></span>
          <span><code>tapgrant_seat</code> cookie preserved (HttpOnly)</span>
        </div>
        <div class="seat-row">
          <span class="seat-dot"></span>
          <span>Single-use <code>?c=</code> secret already burned &amp; stripped from URL</span>
        </div>
      </div>

      <button type="button" class="btn-login-passkey" data-action="complete-login">
        Sign in as ${escapeHtml(DEMO_USER.name)} (Passkey)
      </button>
      <p class="login-sub-note">Returns automatically to <code>/oauth/connect</code> with your bound seat.</p>
    </div>
  `;
}

// ============================================================================
// MODE 1: SPLIT-SCREEN HOST CONTROLLER
// ============================================================================

function initSplitScreenDemo(): void {
  const scenarioBar = qs("#scenario-bar");
  const agentStatusBadge = qs("#agent-status-badge");
  const agentTtl = qs("#agent-ttl");
  const agentPollBar = qs("#agent-poll-bar");
  const agentPollText = qs("#agent-poll-text");
  const agentSummaryBox = qs("#agent-summary-box");
  const terminalLog = qs("#terminal-log");
  const phoneUrlBar = qs("#phone-url-bar");
  const phoneScreen = qs("#phone-screen");
  const loginGateCheckbox = qs<HTMLInputElement>("#login-gate-toggle");
  const inspectorPanel = qs("#inspector-panel");
  const inspectorBody = qs("#inspector-body");
  const btnPollNow = qs<HTMLButtonElement>("#btn-poll-now");
  const btnReplayLink = qs<HTMLButtonElement>("#btn-replay-link");
  const btnExpireNow = qs<HTMLButtonElement>("#btn-expire-now");
  const btnInspect = qs<HTMLButtonElement>("#btn-inspect");
  const btnClearLog = qs<HTMLButtonElement>("#btn-clear-log");

  let selectedScenarioId = DEMO_SCENARIOS[0]!.id;
  let phoneState: EmbeddedPhoneState = { view: "notification" };
  let inspectorOpen = false;
  let inspectorTab: "store" | "html" = "store";
  let lastPollAtMs = Date.now();
  let pollTimer: number | null = null;
  let tickTimer: number | null = null;
  let cachedQrSid = "";
  let cachedQrSvg = "";

  const channel: BroadcastChannel | null =
    typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(DEMO_CHANNEL_NAME) : null;

  const engine = new TapGrantDemoEngine(() => {
    renderAll();
  });

  function postBridge(msg: BridgeMessage): void {
    channel?.postMessage(msg);
  }

  function stopPolling(): void {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function scheduleNextPoll(): void {
    stopPolling();
    if (!engine.active || engine.active.state !== "waiting") return;
    const waitMs = Math.max(1000, engine.active.currentInterval * 1000);
    lastPollAtMs = Date.now();
    pollTimer = window.setTimeout(async () => {
      if (!engine.active || engine.active.state !== "waiting") return;
      await engine.pollOnce(false);
      if (engine.active && engine.active.state === "waiting") {
        scheduleNextPoll();
      } else {
        stopPolling();
      }
    }, waitMs);
  }

  async function launchScenario(scenarioId: string): Promise<void> {
    if (engine.active && engine.active.state === "waiting") {
      postBridge({ type: "HOST_SESSION_ENDED", sid: engine.active.sid, reason: "replaced" });
    }
    selectedScenarioId = scenarioId;
    stopPolling();
    phoneState = { view: "notification" };
    await engine.startScenario(scenarioId);
    // Do first poll after a brief beat so the user immediately sees authorization_pending
    lastPollAtMs = Date.now();
    pollTimer = window.setTimeout(async () => {
      if (!engine.active || engine.active.state !== "waiting") return;
      await engine.pollOnce(false);
      if (engine.active && engine.active.state === "waiting") {
        scheduleNextPoll();
      }
    }, 850);
    renderAll();
  }

  async function handleEmbeddedOpenLink(): Promise<void> {
    if (!engine.active) return;
    const res = await engine.openPhoneLink(engine.active.linkSecret, {
      loggedIn: !engine.loginGateEnabled,
      source: "embedded",
    });
    applyEmbeddedOpenResult(res);
  }

  function applyEmbeddedOpenResult(res: PhoneOpenResult): void {
    if (res.kind === "card") {
      phoneState = {
        view: "card",
        seat: res.seat,
        card: res.card,
        confirmedIrreversible: false,
      };
    } else if (res.kind === "login_required") {
      phoneState = {
        view: "login",
        seat: res.seat,
        redirectLocation: res.redirectLocation,
        appName: res.appName,
        appDomain: res.appDomain,
      };
    } else {
      phoneState = {
        view: "result",
        outcome: "gone",
        title: `${res.status} Gone`,
        subtitle: res.reason,
        detail: "TapGrant burns every verification link on its first GET request.",
      };
    }
    renderAll();
  }

  async function handleEmbeddedLoginComplete(): Promise<void> {
    if (phoneState.view !== "login") return;
    const res = await engine.fetchSeatedView(phoneState.seat, {
      loggedIn: true,
      source: "embedded",
    });
    applyEmbeddedOpenResult(res);
  }

  async function handleEmbeddedDecision(choice: "yes" | "no"): Promise<void> {
    if (phoneState.view !== "card") return;
    const res = await engine.submitDecision(phoneState.seat, choice, {
      loggedIn: true,
      source: "embedded",
    });
    if (res.kind === "approved") {
      phoneState = {
        view: "result",
        outcome: "approved",
        title: res.purpose === "step_up" ? "Action Approved" : "Device Connected",
        subtitle: "Your assistant will pick up the grant token on its next poll.",
        detail: `Seat cookie cleared (Max-Age=0) · ${res.clientId}`,
      };
      // Trigger a prompt poll right after approval (respecting interval or slightly after)
      triggerPromptPollAfterDecision();
    } else if (res.kind === "denied") {
      phoneState = {
        view: "result",
        outcome: "denied",
        title: "Request Denied",
        subtitle: "Access was refused. The agent was blocked and cannot proceed.",
        detail: "Seat cookie cleared (Max-Age=0) · Fail-closed",
      };
      triggerPromptPollAfterDecision();
    } else {
      phoneState = {
        view: "result",
        outcome: "gone",
        title: `Error ${res.status}`,
        subtitle: res.reason,
      };
    }
    renderAll();
  }

  function triggerPromptPollAfterDecision(): void {
    // Wait until at least 350ms so the user watches the agent poll pick up the result cleanly
    stopPolling();
    pollTimer = window.setTimeout(async () => {
      if (!engine.active || engine.active.state !== "waiting") return;
      await engine.pollOnce(false);
    }, 450);
  }

  // BroadcastChannel listener for 2nd Tab (?mode=phone)
  if (channel) {
    channel.onmessage = async (event: MessageEvent<BridgeMessage>) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "PHONE_OPEN_LINK") {
        if (!engine.active || engine.active.sid !== msg.sid) {
          postBridge({
            type: "HOST_OPEN_RESULT",
            reqId: msg.reqId,
            sid: msg.sid,
            result: {
              kind: "gone",
              status: 410,
              reason: "410 Gone — This session is no longer active in the host tab.",
            },
          });
          return;
        }
        const result = await engine.openPhoneLink(msg.linkSecret, {
          loggedIn: msg.loggedIn && !engine.loginGateEnabled,
          source: "remote_tab",
        });
        if (result.kind === "card" || result.kind === "login_required") {
          phoneState = { view: "remote_active" };
        }
        postBridge({ type: "HOST_OPEN_RESULT", reqId: msg.reqId, sid: msg.sid, result });
        renderAll();
      } else if (msg.type === "PHONE_GET_SEATED") {
        if (!engine.active || engine.active.sid !== msg.sid) {
          postBridge({
            type: "HOST_OPEN_RESULT",
            reqId: msg.reqId,
            sid: msg.sid,
            result: { kind: "gone", status: 410, reason: "Session expired or replaced." },
          });
          return;
        }
        const result = await engine.fetchSeatedView(msg.seat, {
          loggedIn: msg.loggedIn,
          source: "remote_tab",
        });
        postBridge({ type: "HOST_OPEN_RESULT", reqId: msg.reqId, sid: msg.sid, result });
        renderAll();
      } else if (msg.type === "PHONE_DECIDE") {
        if (!engine.active || engine.active.sid !== msg.sid) {
          postBridge({
            type: "HOST_DECIDE_RESULT",
            reqId: msg.reqId,
            sid: msg.sid,
            result: { kind: "error", status: 409, reason: "Session expired or replaced." },
          });
          return;
        }
        const result = await engine.submitDecision(msg.seat, msg.choice, {
          loggedIn: msg.loggedIn,
          source: "remote_tab",
        });
        if (result.kind === "approved") {
          phoneState = {
            view: "result",
            outcome: "approved",
            title: "Approved in 2nd Tab",
            subtitle: "Resolved over BroadcastChannel — agent polling loop received the token.",
            detail: `Seat burned · ${result.clientId}`,
          };
          triggerPromptPollAfterDecision();
        } else if (result.kind === "denied") {
          phoneState = {
            view: "result",
            outcome: "denied",
            title: "Denied in 2nd Tab",
            subtitle: "Denied over BroadcastChannel — agent polling loop halted safely.",
            detail: "Seat burned · Fail-closed",
          };
          triggerPromptPollAfterDecision();
        }
        postBridge({ type: "HOST_DECIDE_RESULT", reqId: msg.reqId, sid: msg.sid, result });
        renderAll();
      }
    };
  }

  function renderScenarioBar(): void {
    scenarioBar.innerHTML = DEMO_SCENARIOS.map((sc) => {
      const active = sc.id === selectedScenarioId ? "active" : "";
      return `
        <button
          type="button"
          class="scenario-card scenario-${escapeHtml(sc.badgeRank)} ${active}"
          data-scenario="${escapeHtml(sc.id)}"
        >
          <div class="scenario-card-top">
            <span class="scenario-pill pill-${escapeHtml(sc.badgeRank)}">${escapeHtml(sc.badge)}</span>
          </div>
          <div class="scenario-title">${escapeHtml(sc.title)}</div>
          <div class="scenario-sub">${escapeHtml(sc.subtitle)}</div>
        </button>
      `;
    }).join("");
  }

  function renderAgentHeaderAndSummary(): void {
    const active = engine.active;
    if (!active) {
      agentStatusBadge.className = "status-badge status-idle";
      agentStatusBadge.textContent = "IDLE";
      agentTtl.textContent = "—";
      agentSummaryBox.innerHTML = "";
      return;
    }

    const statusMap: Record<typeof active.state, { cls: string; label: string }> = {
      waiting: { cls: "status-waiting", label: "POLLING · PENDING" },
      approved: { cls: "status-approved", label: "APPROVED · TOKEN ISSUED" },
      denied: { cls: "status-denied", label: "DENIED · FAIL-CLOSED" },
      expired: { cls: "status-expired", label: "EXPIRED · PURGED" },
    };
    const st = statusMap[active.state];
    agentStatusBadge.className = `status-badge ${st.cls}`;
    agentStatusBadge.textContent = st.label;

    const rem = engine.remainingSeconds();
    agentTtl.textContent =
      active.state === "waiting" ? `TTL ${formatDuration(rem)}` : `Ended`;

    const tabUrl = buildSecondTabUrl(active.sid, active.scenario.id, active.linkSecret);
    const secondTabLabel = active.linkConsumed
      ? "Test Replay in 2nd Tab (410) ↗"
      : "Open Phone in 2nd Tab ↗";

    const compareBanner = active.authResponse.user_code
      ? `
        <div class="agent-compare-strip">
          <div>
            <span class="agent-compare-eyebrow">Compare Code (never typed)</span>
            <div class="agent-compare-hint">Ask the human to verify this matches their phone screen</div>
          </div>
          <div class="agent-compare-value">${escapeHtml(active.authResponse.user_code)}</div>
        </div>
      `
      : "";

    const tokenCard =
      active.state === "approved" && active.tokenResponse
        ? `
          <div class="token-output-box token-approved">
            <div class="token-output-head">
              <span>✓ Cryptographic Grant Token Received</span>
              <code>200 OK</code>
            </div>
            <pre>${escapeHtml(JSON.stringify(active.tokenResponse, null, 2))}</pre>
          </div>
        `
        : active.state === "denied"
          ? `
            <div class="token-output-box token-denied">
              <div class="token-output-head">
                <span>✕ Agent Blocked — Human Denied</span>
                <code>400 access_denied</code>
              </div>
              <p>The upstream tool <code>${escapeHtml(active.scenario.rpcToolName)}</code> was never executed.</p>
            </div>
          `
          : active.state === "expired"
            ? `
              <div class="token-output-box token-expired">
                <div class="token-output-head">
                  <span>⏱ Session Expired — Purged from Store</span>
                  <code>400 expired_token</code>
                </div>
                <p>The approval window closed; start a fresh session to retry.</p>
              </div>
            `
            : "";

    agentSummaryBox.innerHTML = `
      <div class="agent-meta-grid">
        <div class="meta-cell">
          <span class="meta-key">Client</span>
          <code class="meta-val">${escapeHtml(active.scenario.clientId)}</code>
        </div>
        <div class="meta-cell">
          <span class="meta-key">Policy</span>
          <span class="meta-val">${escapeHtml(active.scenario.policyLabel)}</span>
        </div>
        <div class="meta-cell">
          <span class="meta-key">Scope</span>
          <code class="meta-val">${escapeHtml(active.scenario.scope)}</code>
        </div>
        <div class="meta-cell">
          <span class="meta-key">Link State</span>
          <span class="meta-val ${active.linkConsumed ? "text-warn" : "text-ok"}">
            ${active.linkConsumed ? "Burned (single-use)" : "Fresh (unopened)"}
          </span>
        </div>
      </div>

      ${compareBanner}

      <div class="tab-sync-row">
        <a
          class="btn-second-tab"
          href="${escapeHtml(tabUrl)}"
          target="_blank"
          rel="noopener"
        >${escapeHtml(secondTabLabel)}</a>
        <button type="button" class="btn-subtle" id="btn-copy-link" data-copy-url="${escapeHtml(tabUrl)}">
          Copy 2nd-Tab Link
        </button>
        <button type="button" class="btn-subtle" id="btn-restart-scenario">
          ↻ Reset Session
        </button>
      </div>

      ${tokenCard}
    `;
  }

  function renderTerminal(): void {
    const html = engine.traces
      .map((tr) => {
        const statusBadge =
          tr.status !== undefined
            ? `<span class="http-code code-${Math.floor(tr.status / 100)}xx">${tr.status}</span>`
            : "";
        const detailHtml = tr.detail
          ? `<pre class="trace-detail">${escapeHtml(
              typeof tr.detail === "string" ? tr.detail : JSON.stringify(tr.detail, null, 2),
            )}</pre>`
          : "";
        return `
          <div class="trace-line trace-${escapeHtml(tr.direction)}">
            <div class="trace-head">
              <span class="trace-time">${escapeHtml(tr.time)}</span>
              <span class="trace-method">${escapeHtml(tr.method)}</span>
              <span class="trace-path">${escapeHtml(tr.path)}</span>
              ${statusBadge}
            </div>
            <div class="trace-label">${escapeHtml(tr.label)}</div>
            ${detailHtml}
          </div>
        `;
      })
      .join("");

    terminalLog.innerHTML = html || `<div class="trace-empty">Select a scenario above to start.</div>`;
    terminalLog.scrollTop = terminalLog.scrollHeight;
  }

  function renderPhone(): void {
    const active = engine.active;
    if (!active) {
      phoneUrlBar.textContent = "tapgrant.local";
      phoneScreen.innerHTML = `<div class="phone-empty">Pick a scenario on the left to start.</div>`;
      return;
    }

    if (active.state === "expired" && phoneState.view !== "result") {
      phoneState = {
        view: "result",
        outcome: "expired",
        title: "Session Expired",
        subtitle: "This approval request timed out and was removed from MemoryStore.",
        detail: "400 expired_token",
      };
    }

    if (phoneState.view === "notification") {
      phoneUrlBar.textContent = "Notifications · Camera QR";
      const tabUrl = buildSecondTabUrl(active.sid, active.scenario.id, active.linkSecret);
      if (cachedQrSid !== active.sid) {
        cachedQrSid = active.sid;
        cachedQrSvg = renderQrSvg(tabUrl, { moduleSize: 4, quiet: 2, ecc: "L" });
      }
      const codePill = active.authResponse.user_code
        ? `<div class="notif-code-pill">Compare code: <strong>${escapeHtml(active.authResponse.user_code)}</strong></div>`
        : "";
      const loginHint = engine.loginGateEnabled
        ? `<div class="notif-login-hint">🔒 App Login Gate ON — opening will redirect via <code>loginUrl</code></div>`
        : "";

      phoneScreen.innerHTML = `
        <div class="phone-notif-stage">
          <div class="push-notif-card">
            <div class="push-notif-header">
              <span class="push-app-dot"></span>
              <strong>${escapeHtml(active.scenario.appName)}</strong>
              <span class="push-time">now</span>
            </div>
            <div class="push-title">${escapeHtml(active.scenario.title)}</div>
            <div class="push-body">${escapeHtml(active.scenario.actorLabel)} is waiting for your 1-tap approval.</div>
            ${codePill}
          </div>

          <div class="qr-card">
            <div class="qr-frame">${cachedQrSvg}</div>
            <div class="qr-caption">
              <strong>Real ISO/IEC 18004 QR Code</strong>
              <span>Encodes single-use link <code>?c=${escapeHtml(active.linkSecret.slice(0, 10))}…</code></span>
            </div>
          </div>

          ${loginHint}

          <button type="button" class="btn-open-link" data-action="open-link">
            Tap Link to Open Approval Card →
          </button>

          <p class="notif-helper">
            Or click <strong>Open Phone in 2nd Tab ↗</strong> on the left to test live multi-tab BroadcastChannel sync.
          </p>
        </div>
      `;
      return;
    }

    if (phoneState.view === "login") {
      phoneUrlBar.textContent = `${phoneState.appDomain}${phoneState.redirectLocation}`;
      phoneScreen.innerHTML = renderLoginGateMarkup(
        phoneState.appName,
        phoneState.appDomain,
        phoneState.redirectLocation,
      );
      return;
    }

    if (phoneState.view === "card") {
      phoneUrlBar.textContent = `${phoneState.card.appDomain}/oauth/connect`;
      phoneScreen.innerHTML = renderCardMarkup(
        phoneState.card,
        phoneState.confirmedIrreversible,
        false,
      );
      return;
    }

    if (phoneState.view === "remote_active") {
      phoneUrlBar.textContent = `${active.scenario.appDomain}/oauth/connect`;
      phoneScreen.innerHTML = `
        <div class="phone-remote-state">
          <div class="remote-pulse"></div>
          <h3>Opened in 2nd Browser Tab</h3>
          <p>
            The single-use link was consumed in your second tab and bound to that browser's
            <code>tapgrant_seat</code> cookie.
          </p>
          <p class="remote-sub">
            Approve or deny there — this tab's agent polling loop will resolve immediately via
            <code>BroadcastChannel</code>!
          </p>
        </div>
      `;
      return;
    }

    if (phoneState.view === "result") {
      phoneUrlBar.textContent = `${active.scenario.appDomain}/oauth/connect`;
      const icon =
        phoneState.outcome === "approved"
          ? "✓"
          : phoneState.outcome === "denied"
            ? "✕"
            : phoneState.outcome === "gone"
              ? "⊘"
              : "⏱";
      phoneScreen.innerHTML = `
        <div class="phone-result outcome-${escapeHtml(phoneState.outcome)}">
          <div class="result-circle">${icon}</div>
          <h3>${escapeHtml(phoneState.title)}</h3>
          <p>${escapeHtml(phoneState.subtitle)}</p>
          ${phoneState.detail ? `<div class="result-detail">${escapeHtml(phoneState.detail)}</div>` : ""}
          <button type="button" class="btn-try-again" data-action="restart">
            Run Scenario Again
          </button>
        </div>
      `;
    }
  }

  function renderInspector(): void {
    inspectorPanel.hidden = !inspectorOpen;
    btnInspect.classList.toggle("active", inspectorOpen);
    if (!inspectorOpen) return;

    const snap = engine.inspectStore();
    const storeTabClass = inspectorTab === "store" ? "ins-tab active" : "ins-tab";
    const htmlTabClass = inspectorTab === "html" ? "ins-tab active" : "ins-tab";

    const content =
      inspectorTab === "store"
        ? `
          <p class="ins-note">
            Live <code>MemoryStore</code> state (<code>sessions: ${snap.sessionCount}</code>).
            Notice that <code>device_code</code>, <code>link_secret</code>, and <code>seat</code> are
            <strong>never stored in plaintext</strong> — only SHA-256 hashes, and <code>linkHash</code>/<code>seatHash</code> burn to <code>null</code> immediately.
          </p>
          <pre class="ins-pre">${escapeHtml(
            snap.session
              ? JSON.stringify(snap.session, null, 2)
              : "// Session purged from MemoryStore (already redeemed, denied, or expired)",
          )}</pre>
        `
        : `
          <p class="ins-note">
            Exact HTML generated by TapGrant's real <code>renderApprovalPage()</code> in <code>ts/src/page.ts</code>:
          </p>
          <pre class="ins-pre">${escapeHtml(
            snap.lastApprovalHtml ||
              "// Open the single-use link on the phone first to generate the rendered TapGrant HTML page.",
          )}</pre>
        `;

    inspectorBody.innerHTML = `
      <div class="ins-tabs">
        <button type="button" class="${storeTabClass}" data-ins-tab="store">MemoryStore (SHA-256 Hashes)</button>
        <button type="button" class="${htmlTabClass}" data-ins-tab="html">renderApprovalPage() HTML</button>
      </div>
      ${content}
    `;
  }

  function renderAll(): void {
    renderScenarioBar();
    renderAgentHeaderAndSummary();
    renderTerminal();
    renderPhone();
    renderInspector();

    const active = engine.active;
    const isWaiting = Boolean(active && active.state === "waiting");
    btnPollNow.disabled = !active;
    btnReplayLink.disabled = !active;
    btnExpireNow.disabled = !isWaiting;
  }

  // Smooth countdown bar & TTL ticker
  tickTimer = window.setInterval(() => {
    const active = engine.active;
    if (!active || active.state !== "waiting") {
      agentPollBar.style.width = "0%";
      agentPollText.textContent = active ? `Polling stopped (${active.state})` : "Idle";
      return;
    }
    const rem = engine.remainingSeconds();
    agentTtl.textContent = `TTL ${formatDuration(rem)}`;

    const intervalMs = Math.max(1000, active.currentInterval * 1000);
    const elapsed = Date.now() - lastPollAtMs;
    const pct = Math.min(100, Math.max(0, (elapsed / intervalMs) * 100));
    const secLeft = Math.max(0, Math.ceil((intervalMs - elapsed) / 1000));
    agentPollBar.style.width = `${pct}%`;
    agentPollText.textContent = `Next POST /oauth/token in ${secLeft}s (interval=${active.currentInterval}s)`;
  }, 150);

  // Event delegation
  scenarioBar.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-scenario]");
    if (!btn) return;
    const id = btn.dataset["scenario"];
    if (id) void launchScenario(id);
  });

  agentSummaryBox.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    const copyBtn = target.closest<HTMLButtonElement>("#btn-copy-link");
    if (copyBtn) {
      const url = copyBtn.dataset["copyUrl"] ?? "";
      try {
        await navigator.clipboard.writeText(url);
        const orig = copyBtn.textContent;
        copyBtn.textContent = "✓ Copied!";
        window.setTimeout(() => {
          copyBtn.textContent = orig;
        }, 1500);
      } catch {
        window.prompt("Copy 2nd-Tab URL:", url);
      }
      return;
    }
    if (target.closest("#btn-restart-scenario")) {
      void launchScenario(selectedScenarioId);
    }
  });

  phoneScreen.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (!btn) return;
    const action = btn.dataset["action"];
    if (action === "open-link") {
      void handleEmbeddedOpenLink();
    } else if (action === "complete-login") {
      void handleEmbeddedLoginComplete();
    } else if (action === "approve") {
      void handleEmbeddedDecision("yes");
    } else if (action === "deny") {
      void handleEmbeddedDecision("no");
    } else if (action === "restart") {
      void launchScenario(selectedScenarioId);
    }
  });

  phoneScreen.addEventListener("change", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "irreversible-confirm" && phoneState.view === "card") {
      phoneState.confirmedIrreversible = target.checked;
      renderPhone();
    }
  });

  loginGateCheckbox.addEventListener("change", () => {
    engine.setLoginGate(loginGateCheckbox.checked);
  });

  btnPollNow.addEventListener("click", async () => {
    await engine.pollOnce(true);
    if (engine.active?.state === "waiting") {
      scheduleNextPoll();
    }
  });

  btnReplayLink.addEventListener("click", async () => {
    const res = await engine.testLinkReplay();
    if (res.kind === "card" || res.kind === "login_required") {
      applyEmbeddedOpenResult(res);
    }
  });

  btnExpireNow.addEventListener("click", async () => {
    stopPolling();
    await engine.forceExpire();
    if (engine.active) {
      postBridge({ type: "HOST_SESSION_ENDED", sid: engine.active.sid, reason: "expired" });
    }
  });

  btnInspect.addEventListener("click", () => {
    inspectorOpen = !inspectorOpen;
    renderInspector();
  });

  inspectorBody.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-ins-tab]");
    if (!btn) return;
    inspectorTab = btn.dataset["insTab"] === "html" ? "html" : "store";
    renderInspector();
  });

  btnClearLog.addEventListener("click", () => {
    engine.clearTraces();
  });

  window.addEventListener("beforeunload", () => {
    stopPolling();
    if (tickTimer !== null) window.clearInterval(tickTimer);
    channel?.close();
  });

  // Launch default scenario right away!
  void launchScenario(selectedScenarioId);
}

// ============================================================================
// MODE 2: STANDALONE 2ND-TAB PHONE VIEW (?mode=phone&sid=...&c=...)
// ============================================================================

function initRemotePhoneTab(params: URLSearchParams): void {
  document.body.classList.add("phone-only-mode");

  const sid = params.get("sid") ?? "";
  const linkSecret = params.get("c") ?? "";
  const scenarioId = params.get("sc") ?? DEMO_SCENARIOS[0]!.id;

  const root = qs("#app-root");
  root.innerHTML = `
    <div class="remote-shell">
      <div class="remote-topbar">
        <div class="brand-lockup">
          <span class="brand-icon" aria-hidden="true">⚡</span>
          <strong>tapgrant</strong>
          <span class="remote-badge" id="remote-sync-badge">Connecting to Agent tab…</span>
        </div>
        <button type="button" class="btn-subtle" id="theme-toggle">☀ Light</button>
      </div>
      <div class="phone-frame phone-frame-standalone">
        <div class="phone-notch" aria-hidden="true"></div>
        <div class="phone-statusbar">
          <span>9:41</span>
          <span class="phone-status-icons">5G · 100%</span>
        </div>
        <div class="phone-addressbar">
          <span class="lock-icon" aria-hidden="true">🔒</span>
          <span id="remote-url-bar">Opening single-use link…</span>
        </div>
        <div class="phone-screen" id="remote-phone-screen">
          <div class="phone-remote-state">
            <div class="remote-pulse"></div>
            <h3>Consuming Single-Use Link…</h3>
            <p>Talking to the Agent tab over <code>BroadcastChannel</code>.</p>
          </div>
        </div>
        <div class="phone-homebar" aria-hidden="true"></div>
      </div>
    </div>
  `;

  applyTheme(getTheme());
  qs("#theme-toggle").addEventListener("click", () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    applyTheme(next);
  });

  const urlBar = qs("#remote-url-bar");
  const screen = qs("#remote-phone-screen");
  const syncBadge = qs("#remote-sync-badge");

  const channel: BroadcastChannel | null =
    typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(DEMO_CHANNEL_NAME) : null;

  let currentSeat = "";
  let currentCard: SerializedCardView | null = null;
  let confirmedIrreversible = false;
  let fallbackEngine: TapGrantDemoEngine | null = null;
  let isFallbackMode = false;

  const pending = new Map<
    string,
    { resolve: (msg: BridgeMessage) => void; timer: number }
  >();

  function rpcToHost(msg: BridgeMessage, timeoutMs = 1300): Promise<BridgeMessage | null> {
    return new Promise((resolve) => {
      if (!channel || !("reqId" in msg)) {
        resolve(null);
        return;
      }
      const reqId = msg.reqId;
      const timer = window.setTimeout(() => {
        pending.delete(reqId);
        resolve(null);
      }, timeoutMs);
      pending.set(reqId, {
        resolve: (reply) => {
          window.clearTimeout(timer);
          resolve(reply);
        },
        timer,
      });
      channel.postMessage(msg);
    });
  }

  if (channel) {
    channel.onmessage = (event: MessageEvent<BridgeMessage>) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      if ("reqId" in msg && pending.has(msg.reqId)) {
        const entry = pending.get(msg.reqId)!;
        pending.delete(msg.reqId);
        entry.resolve(msg);
        return;
      }
      if (msg.type === "HOST_SESSION_ENDED" && msg.sid === sid) {
        renderRemoteResult(
          "expired",
          "Session Ended in Agent Tab",
          "The host tab expired or replaced this authorization session.",
        );
      }
    };
  }

  function renderRemoteResult(
    outcome: "approved" | "denied" | "gone" | "expired",
    title: string,
    subtitle: string,
    detail?: string,
  ): void {
    const icon = outcome === "approved" ? "✓" : outcome === "denied" ? "✕" : outcome === "gone" ? "⊘" : "⏱";
    screen.innerHTML = `
      <div class="phone-result outcome-${escapeHtml(outcome)}">
        <div class="result-circle">${icon}</div>
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(subtitle)}</p>
        ${detail ? `<div class="result-detail">${escapeHtml(detail)}</div>` : ""}
        <a class="btn-try-again" href="${escapeHtml(window.location.pathname)}">
          Open Full Split-Screen Demo
        </a>
      </div>
    `;
  }

  function renderOpenResult(res: PhoneOpenResult): void {
    if (res.kind === "card") {
      currentSeat = res.seat;
      currentCard = res.card;
      confirmedIrreversible = false;
      urlBar.textContent = `${res.card.appDomain}/oauth/connect`;
      screen.innerHTML = renderCardMarkup(res.card, confirmedIrreversible, !isFallbackMode);
    } else if (res.kind === "login_required") {
      currentSeat = res.seat;
      currentCard = null;
      urlBar.textContent = `${res.appDomain}${res.redirectLocation}`;
      screen.innerHTML = renderLoginGateMarkup(res.appName, res.appDomain, res.redirectLocation);
    } else {
      urlBar.textContent = "410 Gone";
      renderRemoteResult(
        "gone",
        `${res.status} Gone`,
        res.reason,
        "Single-use TapGrant links burn atomically on first open.",
      );
    }
  }

  async function bootRemote(): Promise<void> {
    const reqId = randomToken("req_", 6);
    const reply = await rpcToHost({
      type: "PHONE_OPEN_LINK",
      reqId,
      sid,
      linkSecret,
      loggedIn: true,
    });

    if (reply && reply.type === "HOST_OPEN_RESULT") {
      syncBadge.textContent = "🔗 Live BroadcastChannel Sync";
      syncBadge.classList.add("badge-connected");
      renderOpenResult(reply.result);
      return;
    }

    // Graceful standalone preview if scanned on a separate device where BroadcastChannel cannot reach Tab 1
    isFallbackMode = true;
    syncBadge.textContent = "Standalone Device Preview";
    syncBadge.classList.add("badge-standalone");
    const scenario = getScenarioById(scenarioId);
    fallbackEngine = new TapGrantDemoEngine(() => {});
    const started = await fallbackEngine.startScenario(scenario.id);
    const openRes = await fallbackEngine.openPhoneLink(started.linkSecret, {
      loggedIn: true,
      source: "embedded",
    });
    renderOpenResult(openRes);
  }

  async function handleRemoteLogin(): Promise<void> {
    if (isFallbackMode && fallbackEngine) {
      const res = await fallbackEngine.fetchSeatedView(currentSeat, {
        loggedIn: true,
        source: "embedded",
      });
      renderOpenResult(res);
      return;
    }
    const reqId = randomToken("req_", 6);
    const reply = await rpcToHost({
      type: "PHONE_GET_SEATED",
      reqId,
      sid,
      seat: currentSeat,
      loggedIn: true,
    });
    if (reply && reply.type === "HOST_OPEN_RESULT") {
      renderOpenResult(reply.result);
    }
  }

  async function handleRemoteDecide(choice: "yes" | "no"): Promise<void> {
    let result: PhoneDecideResult | null = null;
    if (isFallbackMode && fallbackEngine) {
      result = await fallbackEngine.submitDecision(currentSeat, choice, {
        loggedIn: true,
        source: "embedded",
      });
    } else {
      const reqId = randomToken("req_", 6);
      const reply = await rpcToHost({
        type: "PHONE_DECIDE",
        reqId,
        sid,
        seat: currentSeat,
        choice,
        loggedIn: true,
      });
      if (reply && reply.type === "HOST_DECIDE_RESULT") {
        result = reply.result;
      }
    }

    if (!result) {
      renderRemoteResult("gone", "Host Tab Closed", "Could not reach the Agent tab over BroadcastChannel.");
      return;
    }

    if (result.kind === "approved") {
      renderRemoteResult(
        "approved",
        result.purpose === "step_up" ? "Action Approved" : "Device Connected",
        isFallbackMode
          ? "Approved locally in standalone device preview."
          : "Approved! Switch back to your Agent tab — its poll() loop just received the cryptographic token.",
        `Seat cookie cleared (Max-Age=0) · ${result.clientId}`,
      );
    } else if (result.kind === "denied") {
      renderRemoteResult(
        "denied",
        "Request Denied",
        isFallbackMode
          ? "Denied locally in standalone device preview."
          : "Denied! Switch back to your Agent tab — it received 400 access_denied and halted safely.",
        "Seat cookie cleared · Fail-closed",
      );
    } else {
      renderRemoteResult("gone", `Error ${result.status}`, result.reason);
    }
  }

  screen.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (!btn) return;
    const action = btn.dataset["action"];
    if (action === "complete-login") {
      void handleRemoteLogin();
    } else if (action === "approve") {
      void handleRemoteDecide("yes");
    } else if (action === "deny") {
      void handleRemoteDecide("no");
    }
  });

  screen.addEventListener("change", (e) => {
    const target = e.target as HTMLInputElement;
    if (target.id === "irreversible-confirm" && currentCard) {
      confirmedIrreversible = target.checked;
      screen.innerHTML = renderCardMarkup(currentCard, confirmedIrreversible, !isFallbackMode);
    }
  });

  void bootRemote();
}

// ============================================================================
// BOOTSTRAP
// ============================================================================

function boot(): void {
  applyTheme(getTheme());
  const params = new URLSearchParams(window.location.search);
  if (params.get("mode") === "phone") {
    initRemotePhoneTab(params);
    return;
  }

  const themeBtn = document.getElementById("theme-toggle");
  themeBtn?.addEventListener("click", () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    applyTheme(next);
  });

  initSplitScreenDemo();
}

boot();
