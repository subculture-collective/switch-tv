// The follow store (follow-store.ts) as React state: the list and the actions on it.
import { useSyncExternalStore } from "react";
import { type FollowStore, followStore, type State } from "../follow-store.ts";

export function useFollows(): [State, FollowStore] {
  const store = followStore();
  return [useSyncExternalStore(store.subscribe, store.getState), store];
}
