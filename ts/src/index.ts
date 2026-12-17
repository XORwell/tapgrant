/**
 * TapGrant — Zero-dependency TypeScript implementation of OAuth 2.0
 * Device Authorization Grant with bound single-use verification links.
 */

export * from "./spec.ts";
export {
  DeviceState,
  ERROR_STATUS_CODES,
  Policy,
  StoreFullError,
  TapGrantError,
  getSessionEffects,
  getSessionPurpose,
  getSessionSummary,
  normalizeEffect,
  type ApprovalContext,
  type DeviceAuthorizationResponse,
  type DeviceSession,
  type Effect,
  type GrantToken,
  type IssuedDevice,
  type PageAction,
  type PageDetails,
  type PolicyOptions,
  type PollResult,
} from "./models.ts";
export {
  MemoryStore,
  type DeviceStore,
  type MaybePromise,
  type MemoryStoreOptions,
} from "./store.ts";
export {
  approve,
  base64UrlEncode,
  constantTimeEqual,
  consume,
  currentTimestamp,
  decide,
  deny,
  findByCode,
  formatUserCode,
  generateUserCode,
  getSeated,
  normalizeUserCode,
  openLink,
  poll,
  randomToken,
  recordSessionCodeFailure,
  sha256Hex,
  startDevice,
  verifyAction,
  type StartDeviceOptions,
} from "./core.ts";
export {
  ACTION_DESCRIPTOR_VERSION,
  ActionBindingError,
  actionDigest,
  canonicalize,
  canonicalizeDescriptor,
  descriptorDigest,
  descriptorFromDict,
  descriptorIsExpired,
  descriptorToDict,
  digestsMatch,
  type ActionDescriptor,
} from "./action.ts";
export {
  escapeHtml,
  renderApprovalPage,
  renderApprovedPage,
  renderDeniedPage,
  renderNeedsLoginPage,
  renderOpenLinkPage,
} from "./page.ts";
export {
  CODE_FAILURE_WINDOW_S,
  EXPIRE_SWEEP_INTERVAL_S,
  MAX_CLIENT_ID_LEN,
  MAX_RESOURCE_LEN,
  MAX_SCOPE_LEN,
  MAX_TRACKED_CODE_FAILURES,
  TapGrant,
  type GetPersonFn,
  type OnApproveFn,
  type PersonIdentity,
  type RenderPageFn,
  type TapGrantOptions,
} from "./http.ts";
