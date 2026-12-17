/**
 * TapGrant Interactive 1-Tap Approval Demo — Browser UI Controller.
 *
 * Supports two modes in a single zero-CDN static app:
 * 1. Split-screen mode (default): Simple 2-step AI Agent + Your Phone view,
 *    with a collapsible "Under the hood" Developer Tools section below the fold.
 * 2. Standalone Phone Tab (?mode=phone&sid=...&sc=...&c=...): Syncs live with
 *    the Agent tab via BroadcastChannel, or runs standalone if opened on another device.
 */

import { escapeHtml, randomToken } from "../../ts/src/index.ts";
import {
  DEMO_CHANNEL_NAME,
  DEMO_USER,
  TapGrantDemoEngine,
  type BridgeMessage,
  type PhoneDecideResult,
  type PhoneOpenResult,
  type SerializedCardView,
} from "./engine.ts";
import { renderQrSvg } from "./qr.ts";
import { DEMO_SCENARIOS, getScenarioById } from "./scenarios.ts";

type EmbeddedPhoneState =
  | { view: "loading" }
  | { view: "login"; seat: string; redirectLocation: string; appName: string; appDomain: string }
  | { view: "card"; seat: string; card: SerializedCardView }
  | { view: "remote_active" }
  | { view: "result"; outcome: "approved" | "denied" | "gone" | "expired"; title: string; subtitle: string };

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

function truncateToken(token: unknown): string {
  if (typeof token !== "string" || token.length === 0) return "tpo_…";
  if (token.length <= 18) return token;
  return `${token.slice(0, 14)}…${token.slice(-4)}`;
}

/**
 * Clean, 1-tap mobile Approval Card used in both embedded phone and 2nd tab (?mode=phone).
 */
function renderApprovalCardMarkup(card: SerializedCardView): string {
  const scenario = getScenarioById(card.scenarioId);
  const compareBlock =
    card.codeMode === "compare_only" && card.userCode
      ? `
        <div class="phone-compare-box">
          <div class="phone-compare-code">${escapeHtml(card.userCode)}</div>
          <div class="phone-compare-hint">Matches your agent screen — never typed</div>
        </div>
      `
      : "";

  const bulletsHtml = scenario.phoneBullets
    .map((line) => `<li>${escapeHtml(line)}</li>`)
    .join("");
  const diffBlock = scenario.diff
    ? `
      <section class="phone-diff" aria-label="Proposed document changes">
        <div class="phone-diff-file">${escapeHtml(scenario.diff.file)}</div>
        <div class="phone-diff-line phone-diff-before"><span aria-hidden="true">−</span>${escapeHtml(scenario.diff.before)}</div>
        <div class="phone-diff-line phone-diff-after"><span aria-hidden="true">+</span>${escapeHtml(scenario.diff.after)}</div>
      </section>
    `
    : "";

  return `
    <div class="approval-card">
      <div class="approval-card-top">
        <span class="risk-pill pill-${escapeHtml(scenario.phoneRiskRank)}">${escapeHtml(scenario.phoneRiskLabel)}</span>
        <span class="approval-app-name">${escapeHtml(card.appName)}</span>
      </div>

      <h3 class="approval-title">${escapeHtml(scenario.title)}</h3>
      <p class="approval-summary">${escapeHtml(scenario.phoneSummary)}</p>

      ${diffBlock}
      ${compareBlock}

      <ul class="consequence-list">
        ${bulletsHtml}
      </ul>

      <div class="approval-actions">
        <button type="button" class="btn-allow" data-action="approve">
          ${escapeHtml(scenario.allowButtonLabel)}
        </button>
        <button type="button" class="btn-deny" data-action="deny">
          Deny
        </button>
      </div>
    </div>
  `;
}

function renderLoginRedirectMarkup(
  appName: string,
  appDomain: string,
  redirectLocation: string,
): string {
  return `
    <div class="phone-login-card">
      <span class="login-http-pill">303 → ${escapeHtml(redirectLocation)}</span>
      <h3>Sign in to ${escapeHtml(appName)}</h3>
      <p>
        Your phone wasn't signed in to <strong>${escapeHtml(appDomain)}</strong> yet.
        TapGrant redirected to your app's own login page without losing the request.
      </p>
      <div class="seat-note">
        ✓ <code>tapgrant_seat</code> HttpOnly cookie preserved · single-use link already burned
      </div>
      <button type="button" class="btn-passkey" data-action="complete-login">
        Sign in as ${escapeHtml(DEMO_USER.name)} (Passkey)
      </button>
    </div>
  `;
}

// ============================================================================
// MODE 1: SPLIT-SCREEN DEMO CONTROLLER
// ============================================================================

function initSplitScreenDemo(): void {
  const actionList = qs("#action-list");
  const agentStatusCard = qs("#agent-status-card");
  const phoneUrlBar = qs("#phone-url-bar");
  const phoneScreen = qs("#phone-screen");

  // Collapsible Developer Tools elements
  const devEventCount = qs("#dev-event-count");
  const protocolLog = qs("#protocol-log");
  const storeInspector = qs("#store-inspector");
  const devQrFrame = qs("#dev-qr-frame");
  const devTestFeedback = qs("#dev-test-feedback");
  const btnReplayLink = qs<HTMLButtonElement>("#btn-replay-link");
  const btnSlowDown = qs<HTMLButtonElement>("#btn-slow-down");
  const btnLoginRedirect = qs<HTMLButtonElement>("#btn-login-redirect");
  const btnExpireNow = qs<HTMLButtonElement>("#btn-expire-now");
  const btnClearLog = qs<HTMLButtonElement>("#btn-clear-log");
  const btnOpenSecondTab = qs<HTMLButtonElement>("#btn-open-second-tab");
  const btnCopyLink = qs<HTMLButtonElement>("#btn-copy-link");

  let selectedScenarioId = DEMO_SCENARIOS[0]!.id;
  let phoneState: EmbeddedPhoneState = { view: "loading" };
  let inspectorTab: "store" | "html" = "store";
  let pollTimer: number | null = null;
  let cachedQrSid = "";
  let cachedQrSvg = "";
  let renewalMismatchNotice = "";

  const channel: BroadcastChannel | null =
    typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(DEMO_CHANNEL_NAME) : null;

  const engine = new TapGrantDemoEngine(() => {
    renderAll();
  });

  function postBridge(msg: BridgeMessage): void {
    channel?.postMessage(msg);
  }

  function showDevFeedback(text: string, tone: "info" | "warn" | "ok" = "info"): void {
    devTestFeedback.hidden = false;
    devTestFeedback.className = `dev-test-feedback ${tone === "warn" ? "fb-warn" : tone === "ok" ? "fb-ok" : ""}`;
    devTestFeedback.textContent = text;
  }

  function clearDevFeedback(): void {
    devTestFeedback.hidden = true;
    devTestFeedback.textContent = "";
  }

  function stopPolling(): void {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function scheduleNextPoll(delayMs?: number): void {
    stopPolling();
    if (!engine.active || engine.active.state !== "waiting") return;
    const waitMs = delayMs ?? Math.max(1000, engine.active.currentInterval * 1000);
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

  function triggerPromptPollAfterDecision(): void {
    stopPolling();
    pollTimer = window.setTimeout(async () => {
      if (!engine.active || engine.active.state !== "waiting") return;
      await engine.pollOnce(false);
    }, 320);
  }

  function applyEmbeddedOpenResult(res: PhoneOpenResult): void {
    if (res.kind === "card") {
      phoneState = {
        view: "card",
        seat: res.seat,
        card: res.card,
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
      };
    }
    renderAll();
  }

  /**
   * Start a scenario and IMMEDIATELY open the real TapGrant Approval Card on the phone.
   */
  async function launchScenario(
    scenarioId: string,
    opts: {
      withLoginGate?: boolean;
      autoOpenOnPhone?: boolean;
      renewalMismatchNotice?: string;
    } = {},
  ): Promise<void> {
    const withLoginGate = opts.withLoginGate ?? false;
    const autoOpenOnPhone = opts.autoOpenOnPhone ?? true;
    renewalMismatchNotice = opts.renewalMismatchNotice ?? "";

    if (engine.active && engine.active.state === "waiting") {
      postBridge({ type: "HOST_SESSION_ENDED", sid: engine.active.sid, reason: "replaced" });
    }
    selectedScenarioId = scenarioId;
    stopPolling();
    clearDevFeedback();
    engine.loginGateEnabled = withLoginGate;

    const session = await engine.startScenario(scenarioId);

    if (autoOpenOnPhone) {
      const openRes = await engine.openPhoneLink(session.linkSecret, {
        loggedIn: !withLoginGate,
        source: "embedded",
      });
      applyEmbeddedOpenResult(openRes);
    } else {
      phoneState = { view: "remote_active" };
      renderAll();
    }

    // Run first poll shortly after start so live protocol log captures 202 authorization_pending
    scheduleNextPoll(650);
  }

  function nextScenarioId(): string {
    const idx = DEMO_SCENARIOS.findIndex((s) => s.id === selectedScenarioId);
    const next = DEMO_SCENARIOS[(idx + 1) % DEMO_SCENARIOS.length]!;
    return next.id;
  }

  async function handleEmbeddedLoginComplete(): Promise<void> {
    if (phoneState.view !== "login") return;
    engine.loginGateEnabled = false;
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
        title: "Approved",
        subtitle: "Single-use token sent to the AI agent.",
      };
      triggerPromptPollAfterDecision();
    } else if (res.kind === "denied") {
      phoneState = {
        view: "result",
        outcome: "denied",
        title: "Denied",
        subtitle: "Agent was blocked — action never ran.",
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

  // BroadcastChannel listener for 2nd Tab (?mode=phone)
  if (channel) {
    channel.onmessage = async (event: MessageEvent<BridgeMessage>) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "PHONE_OPEN_LINK") {
        if (!engine.active || engine.active.sid !== msg.sid) return;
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
            subtitle: "Resolved live over BroadcastChannel.",
          };
          triggerPromptPollAfterDecision();
        } else if (result.kind === "denied") {
          phoneState = {
            view: "result",
            outcome: "denied",
            title: "Denied in 2nd Tab",
            subtitle: "Blocked live over BroadcastChannel.",
          };
          triggerPromptPollAfterDecision();
        }
        postBridge({ type: "HOST_DECIDE_RESULT", reqId: msg.reqId, sid: msg.sid, result });
        renderAll();
      }
    };
  }

  // ==========================================================================
  // RENDERERS
  // ==========================================================================

  function renderActionButtons(): void {
    actionList.innerHTML = DEMO_SCENARIOS.map((sc) => {
      const isActive = sc.id === selectedScenarioId ? "active" : "";
      return `
        <button
          type="button"
          class="action-btn rank-${escapeHtml(sc.badgeRank)} ${isActive}"
          data-scenario="${escapeHtml(sc.id)}"
        >
          <span class="action-btn-left">
            <span class="action-emoji" aria-hidden="true">${sc.emoji}</span>
            <span class="action-label">${escapeHtml(sc.actionLabel)}</span>
          </span>
          <span class="risk-pill pill-${escapeHtml(sc.badgeRank)}">${escapeHtml(sc.pillText)}</span>
        </button>
      `;
    }).join("");
  }

  function renderAgentStatusCard(): void {
    const active = engine.active;
    if (!active) {
      agentStatusCard.className = "agent-status-card state-waiting";
      agentStatusCard.innerHTML = `<div class="status-headline">Pick an action above to start.</div>`;
      return;
    }

    if (active.state === "waiting") {
      const mismatchNotice = renewalMismatchNotice
        ? `<div class="action-mismatch-notice">${escapeHtml(renewalMismatchNotice)}</div>`
        : "";
      const compareHtml = active.authResponse.user_code
        ? `
          <div class="status-compare-box">
            <span class="status-compare-label">Compare code</span>
            <span class="status-compare-code">${escapeHtml(active.authResponse.user_code)}</span>
          </div>
        `
        : "";
      const subText =
        phoneState.view === "remote_active"
          ? "Approve or deny in the 2nd browser tab to continue."
          : phoneState.view === "login"
            ? "Sign in on the phone first — your approval request is preserved."
            : "Tap Allow or Deny on the phone to continue.";

      agentStatusCard.className = "agent-status-card state-waiting";
      agentStatusCard.innerHTML = `
        <div class="status-main-row">
          <span class="pulse-dot" aria-hidden="true"></span>
          <span class="status-headline">⏳ Waiting for human approval…</span>
        </div>
        ${compareHtml}
        ${mismatchNotice}
        <p class="status-sub">${escapeHtml(subText)}</p>
      `;
      return;
    }

    if (active.state === "approved") {
      const tokenPreview = truncateToken(active.tokenResponse?.["access_token"]);
      const renewalButton = active.scenario.changedActionScenarioId
        ? `<button type="button" class="btn-next-action" data-renew-scenario="${escapeHtml(active.scenario.changedActionScenarioId)}">Change beneficiary · request new approval</button>`
        : "";
      const actionBindingStatus =
        active.actionBinding?.state === "consumed"
          ? `<p class="status-sub">TapGrant consume matched the fresh action descriptor. External payment was not executed.</p>`
          : active.actionBinding?.state === "approved"
            ? `<p class="status-sub">Action-bound approval staged; use the changed-beneficiary step to test fail-closed consumption.</p>`
            : "";
      const receiptMarkup =
        active.scenario.showReceipt && active.receipt
          ? `
            <details class="receipt-inspector">
              <summary>TapGrant authorization receipt · ${active.receiptVerified ? "verified" : "verification failed"}</summary>
              <pre>${escapeHtml(JSON.stringify(active.receipt, null, 2))}</pre>
              <p>${active.receiptVerified ? "Unsigned receipt structure verified; no signature or execution proof is claimed." : "Receipt verification failed."}</p>
            </details>
          `
          : "";
      agentStatusCard.className = "agent-status-card state-approved";
      agentStatusCard.innerHTML = `
        <div class="status-headline">✅ Approved! Agent received a single-use token.</div>
        <div class="status-token-line">Token: ${escapeHtml(tokenPreview)}</div>
        <p class="status-sub">This browser demo does not execute the external action.</p>
        ${actionBindingStatus}
        ${receiptMarkup}
        ${renewalButton}
      `;
      return;
    }

    if (active.state === "denied") {
      agentStatusCard.className = "agent-status-card state-denied";
      agentStatusCard.innerHTML = `
        <div class="status-headline">🛑 Denied. Agent stopped — action was never executed.</div>
      `;
      return;
    }

    agentStatusCard.className = "agent-status-card state-expired";
    agentStatusCard.innerHTML = `
      <div class="status-headline">⏱ Expired. Request timed out.</div>
    `;
  }

  function renderPhone(): void {
    const active = engine.active;
    if (!active) {
      phoneUrlBar.textContent = "tapgrant.local";
      phoneScreen.innerHTML = "";
      return;
    }

    if (active.state === "expired" && phoneState.view !== "result") {
      phoneState = {
        view: "result",
        outcome: "expired",
        title: "Expired",
        subtitle: "This approval request timed out.",
      };
    }

    if (phoneState.view === "card") {
      phoneUrlBar.textContent = `${phoneState.card.appDomain}/oauth/connect`;
      phoneScreen.innerHTML = renderApprovalCardMarkup(phoneState.card);
      return;
    }

    if (phoneState.view === "login") {
      phoneUrlBar.textContent = `${phoneState.appDomain}${phoneState.redirectLocation}`;
      phoneScreen.innerHTML = renderLoginRedirectMarkup(
        phoneState.appName,
        phoneState.appDomain,
        phoneState.redirectLocation,
      );
      return;
    }

    if (phoneState.view === "remote_active") {
      phoneUrlBar.textContent = `${active.scenario.appDomain}/oauth/connect`;
      phoneScreen.innerHTML = `
        <div class="phone-remote-state">
          <span class="pulse-dot" aria-hidden="true"></span>
          <h3>Opened in 2nd Browser Tab</h3>
          <p>Tap Allow or Deny in your second tab — this screen syncs live via <code>BroadcastChannel</code>.</p>
          <button type="button" class="btn-next-action" data-action="restart-current">
            Show card here instead
          </button>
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
          <div class="result-icon">${icon}</div>
          <h3>${escapeHtml(phoneState.title)}</h3>
          <p>${escapeHtml(phoneState.subtitle)}</p>
          <button type="button" class="btn-next-action" data-action="try-another">
            Try another action
          </button>
        </div>
      `;
    }
  }

  function renderDevTools(): void {
    const active = engine.active;
    const isWaiting = Boolean(active && active.state === "waiting");

    devEventCount.textContent = `${engine.traces.length} ${engine.traces.length === 1 ? "event" : "events"}`;

    btnReplayLink.disabled = !active;
    btnSlowDown.disabled = !isWaiting;
    btnExpireNow.disabled = !isWaiting;

    // 1. Live HTTP / JSON-RPC protocol log
    const logHtml = engine.traces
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
    protocolLog.innerHTML = logHtml || `<div class="dev-muted">No protocol events yet.</div>`;
    protocolLog.scrollTop = protocolLog.scrollHeight;

    // 2. Scannable QR Code for current session
    if (active && cachedQrSid !== active.sid) {
      cachedQrSid = active.sid;
      const tabUrl = buildSecondTabUrl(active.sid, active.scenario.id, active.linkSecret);
      cachedQrSvg = renderQrSvg(tabUrl, { moduleSize: 4, quiet: 2, ecc: "L" });
      devQrFrame.innerHTML = cachedQrSvg;
    }

    // 3. Live MemoryStore SHA-256 Hash Inspector
    const snap = engine.inspectStore();
    document.querySelectorAll<HTMLButtonElement>("[data-ins-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset["insTab"] === inspectorTab);
    });

    if (inspectorTab === "store") {
      storeInspector.innerHTML = `
        <pre class="ins-pre">${escapeHtml(
          snap.session
            ? JSON.stringify(snap.session, null, 2)
            : "// Session purged from MemoryStore (redeemed, denied, or expired)",
        )}</pre>
      `;
    } else {
      storeInspector.innerHTML = `
        <pre class="ins-pre">${escapeHtml(
          snap.lastApprovalHtml || "// No approval page HTML rendered yet.",
        )}</pre>
      `;
    }
  }

  function renderAll(): void {
    renderActionButtons();
    renderAgentStatusCard();
    renderPhone();
    renderDevTools();
  }

  // ==========================================================================
  // EVENT HANDLERS
  // ==========================================================================

  actionList.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-scenario]");
    if (!btn) return;
    const id = btn.dataset["scenario"];
    if (id) void launchScenario(id);
  });

  agentStatusCard.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-renew-scenario]");
    if (!btn || engine.active?.state !== "approved") return;
    const scenarioId = btn.dataset["renewScenario"];
    if (scenarioId) {
      void (async () => {
        try {
          const mismatch = await engine.rejectChangedAction();
          const notice = `TapGrant consume returned action_mismatch (${mismatch.expectedDigest.slice(0, 12)}… ≠ ${mismatch.actualDigest.slice(0, 12)}…); the prior grant was consumed fail-closed. A fresh approval is now required.`;
          await launchScenario(scenarioId, { renewalMismatchNotice: notice });
        } catch (error) {
          showDevFeedback(error instanceof Error ? error.message : "Could not verify changed action.", "warn");
        }
      })();
    }
  });

  phoneScreen.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (!btn) return;
    const action = btn.dataset["action"];
    if (action === "approve") {
      void handleEmbeddedDecision("yes");
    } else if (action === "deny") {
      void handleEmbeddedDecision("no");
    } else if (action === "complete-login") {
      void handleEmbeddedLoginComplete();
    } else if (action === "try-another") {
      void launchScenario(nextScenarioId());
    } else if (action === "restart-current") {
      void launchScenario(selectedScenarioId);
    }
  });

  // Protocol Test 1: 410 Link Replay
  btnReplayLink.addEventListener("click", async () => {
    const res = await engine.testLinkReplay();
    if (res.kind === "gone") {
      showDevFeedback(
        `✓ ${res.status} Gone — replaying ?c= was rejected because the single-use link burned on first open.`,
        "ok",
      );
    } else {
      showDevFeedback("Link was still unconsumed and has now been opened.", "info");
    }
  });

  // Protocol Test 2: 429 Slow Down
  btnSlowDown.addEventListener("click", async () => {
    if (!engine.active || engine.active.state !== "waiting") return;
    let res = await engine.pollOnce(true);
    // If more than `interval` seconds elapsed since last poll, send an immediate back-to-back poll to trigger real 429
    if (res.status === 202 && engine.active.state === "waiting") {
      res = await engine.pollOnce(true);
    }
    if (res.status === 429) {
      showDevFeedback(
        `✓ 429 slow_down — polled too fast! Interval escalated to ${engine.active.currentInterval}s.`,
        "warn",
      );
      scheduleNextPoll();
    }
  });

  // Protocol Test 3: App Login Redirect (loginUrl)
  btnLoginRedirect.addEventListener("click", async () => {
    await launchScenario(selectedScenarioId, { withLoginGate: true, autoOpenOnPhone: true });
    showDevFeedback(
      '✓ 303 → /login?next=/oauth/connect — phone redirected to app login while preserving the HttpOnly tapgrant_seat cookie.',
      "ok",
    );
  });

  // Protocol Test 4: Expire Now
  btnExpireNow.addEventListener("click", async () => {
    stopPolling();
    await engine.forceExpire();
    if (engine.active) {
      postBridge({ type: "HOST_SESSION_ENDED", sid: engine.active.sid, reason: "expired" });
    }
    showDevFeedback(
      "✓ 400 expired_token — virtual clock advanced past TTL and session purged from MemoryStore.",
      "warn",
    );
  });

  // Open Phone in 2nd Tab (BroadcastChannel)
  btnOpenSecondTab.addEventListener("click", async () => {
    // Open synchronously in click handler to avoid browser popup blockers
    const tabWin = window.open("about:blank", "_blank");
    await launchScenario(selectedScenarioId, { withLoginGate: false, autoOpenOnPhone: false });
    if (!engine.active) return;
    const tabUrl = buildSecondTabUrl(
      engine.active.sid,
      engine.active.scenario.id,
      engine.active.linkSecret,
    );
    if (tabWin) {
      tabWin.opener = null;
      tabWin.location.href = tabUrl;
      showDevFeedback(
        "✓ Fresh single-use link opened in 2nd tab — approve or deny there to watch live BroadcastChannel sync.",
        "ok",
      );
    } else {
      showDevFeedback(`Popup blocked — copy or open this link in a new tab: ${tabUrl}`, "warn");
    }
  });

  // Copy Link for 2nd Tab
  btnCopyLink.addEventListener("click", async () => {
    if (!engine.active || engine.active.linkConsumed || engine.active.state !== "waiting") {
      await launchScenario(selectedScenarioId, { withLoginGate: false, autoOpenOnPhone: false });
    }
    if (!engine.active) return;
    const tabUrl = buildSecondTabUrl(
      engine.active.sid,
      engine.active.scenario.id,
      engine.active.linkSecret,
    );
    try {
      await navigator.clipboard.writeText(tabUrl);
      const orig = btnCopyLink.textContent;
      btnCopyLink.textContent = "✓ Copied!";
      showDevFeedback("✓ Copied fresh single-use 2nd-tab link to clipboard.", "ok");
      window.setTimeout(() => {
        btnCopyLink.textContent = orig;
      }, 1500);
    } catch {
      window.prompt("Copy 2nd-Tab URL:", tabUrl);
    }
  });

  // Inspector tabs (Hashes / Raw HTML)
  document.querySelectorAll<HTMLButtonElement>("[data-ins-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      inspectorTab = btn.dataset["insTab"] === "html" ? "html" : "store";
      renderDevTools();
    });
  });

  btnClearLog.addEventListener("click", () => {
    engine.clearTraces();
  });

  window.addEventListener("beforeunload", () => {
    stopPolling();
    channel?.close();
  });

  // Start immediately with the first scenario and Approval Card open!
  void launchScenario(selectedScenarioId);
}

// ============================================================================
// MODE 2: STANDALONE 2ND-TAB PHONE VIEW (?mode=phone&sid=...&sc=...&c=...)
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
        <div class="remote-brand">
          <strong>TapGrant</strong>
          <span class="remote-badge" id="remote-sync-badge">Connecting…</span>
        </div>
        <button type="button" class="btn-top" id="theme-toggle">☀ Light</button>
      </div>
      <div class="phone-frame">
        <div class="phone-notch" aria-hidden="true"></div>
        <div class="phone-statusbar">
          <span>9:41</span>
          <span class="phone-status-icons">5G · 100%</span>
        </div>
        <div class="phone-addressbar">
          <span class="lock-icon" aria-hidden="true">🔒</span>
          <span id="remote-url-bar">Opening link…</span>
        </div>
        <div class="phone-screen" id="remote-phone-screen">
          <div class="phone-remote-state">
            <span class="pulse-dot" aria-hidden="true"></span>
            <h3>Loading approval request…</h3>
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
  let fallbackEngine: TapGrantDemoEngine | null = null;
  let isFallbackMode = false;

  const pending = new Map<string, { resolve: (msg: BridgeMessage) => void; timer: number }>();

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
        renderRemoteResult("expired", "Expired", "The request ended in the Agent tab.");
      }
    };
  }

  function renderRemoteResult(
    outcome: "approved" | "denied" | "gone" | "expired",
    title: string,
    subtitle: string,
  ): void {
    const icon = outcome === "approved" ? "✓" : outcome === "denied" ? "✕" : outcome === "gone" ? "⊘" : "⏱";
    screen.innerHTML = `
      <div class="phone-result outcome-${escapeHtml(outcome)}">
        <div class="result-icon">${icon}</div>
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(subtitle)}</p>
        <a class="btn-next-action" href="${escapeHtml(window.location.pathname)}">
          Back to Full Demo
        </a>
      </div>
    `;
  }

  function renderOpenResult(res: PhoneOpenResult): void {
    if (res.kind === "card") {
      currentSeat = res.seat;
      urlBar.textContent = `${res.card.appDomain}/oauth/connect`;
      screen.innerHTML = renderApprovalCardMarkup(res.card);
    } else if (res.kind === "login_required") {
      currentSeat = res.seat;
      urlBar.textContent = `${res.appDomain}${res.redirectLocation}`;
      screen.innerHTML = renderLoginRedirectMarkup(res.appName, res.appDomain, res.redirectLocation);
    } else {
      urlBar.textContent = "410 Gone";
      renderRemoteResult("gone", `${res.status} Gone`, res.reason);
    }
  }

  async function bootRemote(): Promise<void> {
    const reqId = randomToken("req_", 6);
    const reply = await rpcToHost(
      {
        type: "PHONE_OPEN_LINK",
        reqId,
        sid,
        linkSecret,
        loggedIn: true,
      },
      550,
    );

    if (reply && reply.type === "HOST_OPEN_RESULT") {
      syncBadge.textContent = "🔗 Live BroadcastChannel Sync";
      syncBadge.classList.add("badge-connected");
      renderOpenResult(reply.result);
      return;
    }

    // Standalone fallback if opened on another device (e.g. via QR scan)
    isFallbackMode = true;
    syncBadge.textContent = "Standalone Mode";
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
      renderRemoteResult("gone", "Agent Tab Closed", "Could not reach the Agent tab over BroadcastChannel.");
      return;
    }

    if (result.kind === "approved") {
      renderRemoteResult(
        "approved",
        "Approved",
        isFallbackMode
          ? "Approved locally in standalone mode."
          : "Switch back to the Agent tab — it just received the single-use token!",
      );
    } else if (result.kind === "denied") {
      renderRemoteResult(
        "denied",
        "Denied",
        isFallbackMode
          ? "Denied locally in standalone mode."
          : "Switch back to the Agent tab — the agent was blocked immediately.",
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
