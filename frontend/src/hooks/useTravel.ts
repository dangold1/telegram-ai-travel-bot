import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api/client";
import type { TravelSnapshot } from "../types/travel";

export type UseTravelResult = {
  travel: TravelSnapshot | null;
  setTravel: (travel: TravelSnapshot) => void; // called on a flight_results event
  reload: () => Promise<void>; // GET /api/conversations/:id/travel
};

/** The travel context and latest flight results of the active conversation. */
export function useTravel(conversationId: string | null): UseTravelResult {
  const [travel, setTravel] = useState<TravelSnapshot | null>(null);

  const current = useRef(conversationId);
  current.current = conversationId;

  const reload = useCallback(async () => {
    if (!conversationId) return;
    try {
      const loaded = await api.getTravel(conversationId);
      // Ignore an answer that arrives after the user moved to another conversation.
      if (current.current === conversationId) setTravel(loaded);
    } catch {
      // The summary and cards are an enhancement of the chat: a failed load leaves them as they are.
    }
  }, [conversationId]);

  useEffect(() => {
    setTravel(null);
    void reload();
  }, [reload]);

  return { travel, setTravel, reload };
}
