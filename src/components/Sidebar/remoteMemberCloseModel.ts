export type RemoteMemberCloseDecision = "inspect" | "uninspected" | "already_gone" | "offline_release";

/** What closing a remote Team member does, from one read of its machine. */
export function remoteMemberCloseDecision(observed: {
  peerReachable: boolean;
  tabListed: boolean;
  workspaceListed: boolean;
}): RemoteMemberCloseDecision {
  if (!observed.peerReachable) return "offline_release";
  if (!observed.tabListed) return "already_gone";
  // A listed tab still gets a real close; only its workspace's Blueprint inventory cannot be read.
  return observed.workspaceListed ? "inspect" : "uninspected";
}
