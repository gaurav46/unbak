export const title = "Partition lease queue";

export const state = (v) => {
  const statuses = Object.values(v.status);
  const leased = statuses.filter((s) => s === "leased").length;
  const completed = statuses.filter((s) => s === "completed").length;
  const failed = statuses.filter((s) => s === "failed").length;
  if (v.runStatus === "committed") return "Run committed";
  if (v.runStatus === "aborted") return "Run aborted";
  if (v.runStatus === "failed") return "Run failed";
  if (completed === statuses.length) return "All partitions completed";
  if (leased > 0) return "Lease held, write pending";
  if (failed > 0) return "A partition failed";
  return "Partitions waiting for a worker";
};

export const group = (v) => {
  if (v.runStatus === "committed") return "committed";
  if (v.runStatus === "aborted" || v.runStatus === "failed") return "stopped";
  return "active";
};

export const colors = {
  active: "blue",
  committed: "teal",
  stopped: "orange",
};

export const step = (action, from, to) => {
  if (action.startsWith("Lease")) return "a worker leases the next partition";
  if (action.startsWith("Heartbeat")) return "the lease owner renews the lease";
  if (action.startsWith("Complete")) return "a worker calls complete_partition";
  if (action.startsWith("FailRetry")) return "the lease owner reports a retryable failure";
  if (action.startsWith("FailTerminal")) return "the lease owner reports a terminal failure";
  if (action === "Commit") return "the coordinator commits the run";
  if (action === "Abort") return "an operator aborts the run";
  if (action === "Tick") return "time advances and a lease may expire";
  if (action === "Done") return null;
  return action;
};
