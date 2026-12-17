/**
 * Optional, application-owned N-of-M authorization quorum state machine.
 * Quorum approval does not consume a TapGrant action or authorize execution.
 */

export type QuorumStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

export interface Quorum {
  readonly quorum_id: string;
  readonly initiator: string;
  readonly approvers: readonly string[];
  readonly required: number;
  readonly deadline: number;
  readonly separation_of_duties: boolean;
  readonly approvals: readonly string[];
  readonly denied_by: string | null;
  readonly status: QuorumStatus;
}

export class QuorumError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuorumError";
  }
}

export class QuorumNotFoundError extends QuorumError {
  constructor() {
    super("quorum not found");
    this.name = "QuorumNotFoundError";
  }
}

export class QuorumStoreFullError extends QuorumError {
  constructor() {
    super("quorum store is full");
    this.name = "QuorumStoreFullError";
  }
}

export interface QuorumStore {
  create(quorum: Quorum): Quorum;
  get(quorum_id: string, now: number): Quorum;
  /** Must atomically validate and record at most one vote per approver. */
  vote(quorum_id: string, approver: string, approve: boolean, now: number): Quorum;
  cancel(quorum_id: string, actor: string, now: number): Quorum;
}

const MAX_APPROVERS = 256;
const MAX_IDENTIFIER_LENGTH = 256;

function identifier(value: unknown, field: string): string {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || [...value].length > MAX_IDENTIFIER_LENGTH
  ) {
    throw new QuorumError(`${field} must be a non-empty string of at most ${MAX_IDENTIFIER_LENGTH} characters`);
  }
  return value;
}

function timestamp(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new QuorumError(`${field} must be a non-negative safe integer timestamp`);
  }
  return value as number;
}

function snapshot(quorum: Quorum): Quorum {
  return Object.freeze({
    ...quorum,
    approvers: Object.freeze([...quorum.approvers]),
    approvals: Object.freeze([...quorum.approvals]),
  });
}

export function createQuorum(
  store: QuorumStore,
  quorum_id: string,
  options: {
    initiator: string;
    approvers: readonly string[];
    required: number;
    deadline: number;
    now: number;
    separation_of_duties?: boolean;
  },
): Quorum {
  const id = identifier(quorum_id, "quorum_id");
  const initiator = identifier(options.initiator, "initiator");
  const now = timestamp(options.now, "now");
  const deadline = timestamp(options.deadline, "deadline");
  if (deadline <= now) throw new QuorumError("deadline must be later than now");
  if (!Array.isArray(options.approvers) || options.approvers.length < 1 || options.approvers.length > MAX_APPROVERS) {
    throw new QuorumError(`approvers must contain between 1 and ${MAX_APPROVERS} identities`);
  }
  const approvers = Array.from(options.approvers, (approver) => identifier(approver, "approver"));
  if (new Set(approvers).size !== approvers.length) throw new QuorumError("approvers must be distinct");
  if (!Number.isSafeInteger(options.required) || options.required < 1 || options.required > approvers.length) {
    throw new QuorumError("required must be an integer between 1 and the number of approvers");
  }
  const separation = options.separation_of_duties ?? false;
  if (typeof separation !== "boolean") throw new QuorumError("separation_of_duties must be a boolean");
  return store.create(snapshot({
    quorum_id: id,
    initiator,
    approvers,
    required: options.required,
    deadline,
    separation_of_duties: separation,
    approvals: [],
    denied_by: null,
    status: "pending",
  }));
}

export function getQuorum(store: QuorumStore, quorum_id: string, now: number): Quorum {
  return store.get(identifier(quorum_id, "quorum_id"), timestamp(now, "now"));
}

export function castVote(
  store: QuorumStore,
  quorum_id: string,
  approver: string,
  approve: boolean,
  now: number,
): Quorum {
  if (typeof approve !== "boolean") throw new QuorumError("approve must be a boolean");
  return store.vote(
    identifier(quorum_id, "quorum_id"),
    identifier(approver, "approver"),
    approve,
    timestamp(now, "now"),
  );
}

export function cancelQuorum(store: QuorumStore, quorum_id: string, actor: string, now: number): Quorum {
  return store.cancel(
    identifier(quorum_id, "quorum_id"),
    identifier(actor, "actor"),
    timestamp(now, "now"),
  );
}

/** Bounded process-local reference store, serialized within this JS isolate. */
export class MemoryQuorumStore implements QuorumStore {
  private readonly quorums = new Map<string, Quorum>();
  private readonly max_quorums: number;

  constructor(max_quorums = 10_000) {
    if (!Number.isSafeInteger(max_quorums) || max_quorums < 1) {
      throw new QuorumError("max_quorums must be a positive safe integer");
    }
    this.max_quorums = max_quorums;
  }

  private existing(quorum_id: string): Quorum {
    const quorum = this.quorums.get(quorum_id);
    if (quorum === undefined) throw new QuorumNotFoundError();
    return quorum;
  }

  private expire(quorum: Quorum, now: number): Quorum {
    return quorum.status === "pending" && now >= quorum.deadline
      ? snapshot({ ...quorum, status: "expired" })
      : quorum;
  }

  create(quorum: Quorum): Quorum {
    if (this.quorums.has(quorum.quorum_id)) throw new QuorumError("quorum_id already exists");
    if (this.quorums.size >= this.max_quorums) throw new QuorumStoreFullError();
    const stored = snapshot(quorum);
    this.quorums.set(stored.quorum_id, stored);
    return stored;
  }

  get(quorum_id: string, now: number): Quorum {
    const quorum = this.expire(this.existing(quorum_id), now);
    this.quorums.set(quorum_id, quorum);
    return quorum;
  }

  vote(quorum_id: string, approver: string, approve: boolean, now: number): Quorum {
    let quorum = this.expire(this.existing(quorum_id), now);
    this.quorums.set(quorum_id, quorum);
    if (quorum.status !== "pending") throw new QuorumError(`cannot vote on a ${quorum.status} quorum`);
    if (!quorum.approvers.includes(approver)) throw new QuorumError("approver is not eligible");
    if (quorum.separation_of_duties && approver === quorum.initiator) {
      throw new QuorumError("initiator cannot approve under separation of duties");
    }
    if (quorum.approvals.includes(approver)) throw new QuorumError("approver has already voted");
    quorum = approve
      ? snapshot({
        ...quorum,
        approvals: [...quorum.approvals, approver],
        status: quorum.approvals.length + 1 >= quorum.required ? "approved" : "pending",
      })
      : snapshot({ ...quorum, denied_by: approver, status: "denied" });
    this.quorums.set(quorum_id, quorum);
    return quorum;
  }

  cancel(quorum_id: string, actor: string, now: number): Quorum {
    let quorum = this.expire(this.existing(quorum_id), now);
    this.quorums.set(quorum_id, quorum);
    if (quorum.status !== "pending") throw new QuorumError(`cannot cancel a ${quorum.status} quorum`);
    if (actor !== quorum.initiator) throw new QuorumError("only the initiator may cancel");
    quorum = snapshot({ ...quorum, status: "cancelled" });
    this.quorums.set(quorum_id, quorum);
    return quorum;
  }
}
