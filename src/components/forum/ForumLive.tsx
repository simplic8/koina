"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  applyTalliesToIframe,
  wireIframeActivities,
  type TalliesPayload,
} from "@/lib/forum/activity-dom";
import { createClient } from "@/lib/supabase/client";
import type { ForumPresenterState, ForumSession } from "@/lib/types";
import { useLocale } from "@/components/i18n/LocaleProvider";
import type { MessageKey } from "@/lib/i18n/messages";

type Props = {
  session: ForumSession;
  mode: "present" | "view" | "browse";
  isAdmin: boolean;
};

/** Message key (+ optional slide number) so status text re-translates on locale change. */
type StatusMsg = { key: MessageKey; n?: number };
/** Either a translatable fallback key or a server-provided message. */
type ErrorMsg = { key: MessageKey } | { text: string };

function errorFrom(text: string | null | undefined, key: MessageKey): ErrorMsg {
  return text != null ? { text } : { key };
}

function modeLabelKey(mode: Props["mode"]): MessageKey {
  if (mode === "present") return "forum.presenterLabel";
  if (mode === "browse") return "forum.browseLabel";
  return "forum.modeViewer";
}

function participantKey() {
  if (typeof window === "undefined") return "server";
  const key = "koina-forum-participant";
  const existing = window.localStorage.getItem(key);
  if (existing) return existing;
  const next =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `p-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  window.localStorage.setItem(key, next);
  return next;
}

/** Per-tab id so present + view in the same browser never collide. */
function connectionKey(role: "present" | "view" | "browse") {
  if (typeof window === "undefined") return `server:${role}`;
  const key = "koina-forum-tab";
  let tab = window.sessionStorage.getItem(key);
  if (!tab) {
    tab =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `t-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    window.sessionStorage.setItem(key, tab);
  }
  return `${role}:${tab}`;
}

function withSlideIndex(
  state: ForumPresenterState,
  fallback?: ForumPresenterState,
): ForumPresenterState & { slideIndex: number } {
  const slideIndex =
    typeof state.slideIndex === "number" && Number.isFinite(state.slideIndex)
      ? state.slideIndex
      : typeof fallback?.slideIndex === "number" &&
          Number.isFinite(fallback.slideIndex)
        ? fallback.slideIndex
        : 0;
  return {
    ...fallback,
    ...state,
    slideIndex: Math.max(0, Math.floor(slideIndex)),
  };
}

/** Same-origin deck iframe — read the real slide without postMessage. */
function readDeckStateFromIframe(
  iframe: HTMLIFrameElement | null,
): ForumPresenterState | null {
  try {
    const doc = iframe?.contentDocument;
    if (!doc?.body) return null;

    let slideIndex = 0;
    const slides = Array.from(doc.querySelectorAll(".slide"));
    // Prefer active slide class over #pg — some decks update .cur/.on without #pg
    const onIdx = slides.findIndex(
      (s) => s.classList.contains("cur") || s.classList.contains("on"),
    );
    if (onIdx >= 0) {
      slideIndex = onIdx;
    } else {
      const pg = doc.querySelector("#pg") as HTMLInputElement | null;
      if (pg) {
        const n = parseInt(pg.value, 10);
        if (Number.isFinite(n) && n >= 1) slideIndex = n - 1;
      } else {
        const countText = doc.querySelector("#count")?.textContent || "";
        const countMatch = countText.match(/(\d+)\s*\/\s*(\d+)/);
        if (countMatch) {
          const n = parseInt(countMatch[1], 10);
          if (Number.isFinite(n) && n >= 1) slideIndex = n - 1;
        } else {
          const hash = doc.defaultView?.location.hash.match(/^#s(\d+)$/);
          if (hash) slideIndex = Math.max(0, parseInt(hash[1], 10) - 1);
        }
      }
    }

    let step = 0;
    const active = slides[slideIndex];
    if (active) {
      active.querySelectorAll("[data-step]").forEach((el) => {
        if (el.classList.contains("pending")) return;
        const n = parseInt(el.getAttribute("data-step") || "0", 10);
        if (Number.isFinite(n) && n > step) step = n;
      });
    }

    let lang: ForumPresenterState["lang"] = "both";
    if (doc.body.classList.contains("m-ja")) lang = "ja";
    else if (doc.body.classList.contains("m-en")) lang = "en";

    const lb = doc.querySelector("#lightbox, #lb") as HTMLElement | null;
    let lightbox: ForumPresenterState["lightbox"] = { open: false };
    if (lb && !lb.hidden) {
      const src = doc.querySelector("#lbImg")?.getAttribute("src") || "";
      let group: string | null = null;
      let index: number | null = null;
      const countText = doc.querySelector("#lbCount")?.textContent || "";
      const countMatch = countText.match(/^(.+?)\s*·\s*(\d+)\s*\/\s*(\d+)/);
      if (countMatch) {
        group = countMatch[1].trim();
        index = Math.max(0, parseInt(countMatch[2], 10) - 1);
      } else if (src) {
        doc.querySelectorAll(".thumbs").forEach((g) => {
          if (group != null) return;
          const gName = g.getAttribute("data-group");
          g.querySelectorAll("img").forEach((img, i) => {
            if (group != null) return;
            if (img.getAttribute("src") === src) {
              group = gName;
              index = i;
            }
          });
        });
      }
      lightbox = {
        open: true,
        group,
        index,
        // Never put data: URLs on the wire
        src: src && !/^data:/i.test(src) && src.length < 2000 ? src : "",
        alt: doc.querySelector("#lbImg")?.getAttribute("alt") || "",
        capHtml:
          doc.querySelector("#lbCap")?.textContent ||
          doc.querySelector("#lbCap")?.innerHTML ||
          "",
      };
    }

    const qv = doc.querySelector("#qview") as HTMLElement | null;
    const qview =
      qv && !qv.hidden
        ? { open: true as const, index: null }
        : { open: false as const, index: null };

    return { slideIndex, step, lang, lightbox, qview };
  } catch {
    return null;
  }
}

type DeckWindow = Window & {
  __koinaForceGo?: (index: number, fromRemote?: boolean) => void;
  __koinaApplying?: boolean;
};

/** Apply presenter state directly into the same-origin deck iframe. */
function applySlideToIframe(
  iframe: HTMLIFrameElement | null,
  state: ForumPresenterState,
): boolean {
  try {
    const doc = iframe?.contentDocument;
    const win = iframe?.contentWindow as DeckWindow | null;
    if (!doc?.body || typeof state.slideIndex !== "number") return false;

    const slides = Array.from(doc.querySelectorAll<HTMLElement>(".slide"));
    if (!slides.length) return false;

    const i = Math.max(0, Math.min(slides.length - 1, state.slideIndex));
    const usesCur =
      slides.some((s) => s.classList.contains("cur")) ||
      Boolean(doc.getElementById("stage"));

    if (typeof win?.__koinaForceGo === "function") {
      win.__koinaApplying = true;
      try {
        win.__koinaForceGo(i, true);
      } finally {
        window.setTimeout(() => {
          if (win) win.__koinaApplying = false;
        }, 80);
      }
    } else if (usesCur) {
      slides.forEach((slide, idx) => {
        const on = idx === i;
        slide.classList.toggle("cur", on);
        slide.classList.remove("push-in", "push-out");
        slide.style.removeProperty("display");
        if (on) {
          slide.removeAttribute("aria-hidden");
          try {
            slide.inert = false;
          } catch {
            /* ignore */
          }
        } else {
          slide.setAttribute("aria-hidden", "true");
          try {
            slide.inert = true;
          } catch {
            /* ignore */
          }
        }
      });
      const count = doc.querySelector("#count");
      if (count) count.textContent = `${i + 1} / ${slides.length}`;
      const ttl = doc.querySelector("#ttl");
      if (ttl) ttl.textContent = slides[i]?.dataset.title || "";
    } else {
      slides.forEach((slide, idx) => {
        const on = idx === i;
        slide.classList.toggle("on", on);
        slide.style.setProperty("display", on ? "flex" : "none", "important");
      });
      const pg = doc.querySelector("#pg") as HTMLInputElement | null;
      if (pg) pg.value = String(i + 1);
    }

    if (typeof state.step === "number") {
      const active = slides[i];
      if (active) {
        active.querySelectorAll("[data-step]").forEach((el) => {
          const n = parseInt(el.getAttribute("data-step") || "0", 10) || 0;
          const shouldPending = n > state.step!;
          if (el.classList.contains("pending") !== shouldPending) {
            el.classList.toggle("pending", shouldPending);
          }
        });
      }
    }

    const lb = doc.querySelector("#lightbox, #lb") as HTMLElement | null;
    if (lb && state.lightbox) {
      if (!state.lightbox.open) {
        lb.hidden = true;
      } else if (typeof state.lightbox.index === "number") {
        const group = state.lightbox.group;
        const root = group
          ? (doc.querySelector(
              `.thumbs[data-group="${CSS.escape(group)}"]`,
            ) as HTMLElement | null)
          : (doc.querySelector(".thumbs") as HTMLElement | null);
        const current = readDeckStateFromIframe(iframe);
        const already =
          current?.lightbox?.open &&
          (current.lightbox.group || "") === (group || "") &&
          current.lightbox.index === state.lightbox.index;
        if (!already) {
          const btn = root?.querySelectorAll(".thumb")[
            state.lightbox.index
          ] as HTMLElement | undefined;
          if (btn && typeof btn.click === "function") btn.click();
        }
      }
    }

    return true;
  } catch {
    return false;
  }
}

export function ForumLive({ session, mode, isAdmin }: Props) {
  const router = useRouter();
  const { t } = useLocale();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const channelRef = useRef<ReturnType<
    NonNullable<ReturnType<typeof createClient>>["channel"]
  > | null>(null);
  const subscribedRef = useRef(false);
  const pendingBroadcastRef = useRef<ForumPresenterState | null>(null);
  const frameReadyRef = useRef(false);
  const persistChainRef = useRef(Promise.resolve());
  const persistLatestRef = useRef<ForumPresenterState | null>(null);
  const persistTimerRef = useRef<number | null>(null);
  const persistPendingRef = useRef<ForumPresenterState | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<ErrorMsg | null>(null);
  const [live, setLive] = useState(session.is_live);
  const [status, setStatus] = useState<StatusMsg>({
    key: mode === "browse" ? "forum.statusBrowsing" : "forum.statusConnecting",
  });
  const [slideNumber, setSlideNumber] = useState<number | null>(() =>
    typeof session.presenter_state?.slideIndex === "number"
      ? session.presenter_state.slideIndex + 1
      : null,
  );
  const [promptNote, setPromptNote] = useState<StatusMsg | null>(null);
  const [viewerCount, setViewerCount] = useState(0);
  const [presenterCount, setPresenterCount] = useState(0);
  const presenceFromDbRef = useRef(false);
  const participantKeyRef = useRef(participantKey());
  const connectionKeyRef = useRef(connectionKey(mode));
  const unwireActivitiesRef = useRef<(() => void) | null>(null);
  const lastTalliesRef = useRef<TalliesPayload | null>(null);
  const lastStateRef = useRef<ForumPresenterState>(
    session.presenter_state ?? {},
  );
  // Do not seed from session — iframe always starts at slide 0 until we push once
  const lastAppliedSlideRef = useRef<number | undefined>(undefined);
  const hasPushedRef = useRef(false);
  const lastSyncTokenRef = useRef<number | undefined>(
    session.presenter_state?.syncToken,
  );
  const lastBringTokenRef = useRef<number | undefined>(
    session.presenter_state?.bringToken,
  );
  const lastUpdatedAtRef = useRef<string | undefined>(session.updated_at);

  const postToFrame = useCallback((type: string, payload?: unknown) => {
    iframeRef.current?.contentWindow?.postMessage(
      { source: "koina-forum-host", type, payload },
      "*",
    );
  }, []);

  const markFrameReady = useCallback(() => {
    frameReadyRef.current = true;
    setReady(true);
  }, []);

  const flushPersist = useCallback(
    (state: ForumPresenterState) => {
      if (mode !== "present") return;
      const normalized = withSlideIndex(state, lastStateRef.current);

      const body: ForumPresenterState = {
        slideIndex: normalized.slideIndex,
        step: normalized.step ?? 0,
        lang: normalized.lang,
        lightbox: normalized.lightbox ?? { open: false },
        qview: normalized.qview ?? { open: false, index: null },
        lastClick: normalized.lastClick ?? null,
        syncToken: normalized.syncToken ?? Date.now(),
        bringToken: normalized.bringToken,
      };

      // Serialize PUTs and always write the latest body — parallel
      // Promise.resolve().then() races let an older slide overwrite a newer one.
      persistLatestRef.current = body;
      persistChainRef.current = persistChainRef.current
        .catch(() => undefined)
        .then(async () => {
          const latest = persistLatestRef.current;
          if (!latest) return;
          persistLatestRef.current = null;
          try {
            const res = await fetch(`/api/forum/sessions/${session.id}/sync`, {
              method: "PUT",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ presenter_state: latest }),
              cache: "no-store",
            });
            if (!res.ok) {
              const data = (await res.json()) as { error?: string };
              setError(errorFrom(data.error, "forum.errSync"));
              return;
            }
            setLive(true);
            setError(null);
          } catch {
            setError({ key: "forum.errSync" });
          }
        });
    },
    [mode, session.id],
  );

  /** Live viewers use realtime; debounce HTTP persist so PUT queues don't lag. */
  const persistState = useCallback(
    (state: ForumPresenterState, opts?: { immediate?: boolean }) => {
      if (mode !== "present") return;
      if (opts?.immediate) {
        if (persistTimerRef.current != null) {
          window.clearTimeout(persistTimerRef.current);
          persistTimerRef.current = null;
        }
        persistPendingRef.current = null;
        flushPersist(state);
        return;
      }
      persistPendingRef.current = state;
      if (persistTimerRef.current != null) return;
      persistTimerRef.current = window.setTimeout(() => {
        persistTimerRef.current = null;
        const pending = persistPendingRef.current;
        persistPendingRef.current = null;
        if (pending) flushPersist(pending);
      }, 100);
    },
    [flushPersist, mode],
  );

  const sendBroadcast = useCallback(
    (state: ForumPresenterState, event = "presenter-state") => {
      const channel = channelRef.current;
      if (!channel || !subscribedRef.current) {
        pendingBroadcastRef.current = state;
        return;
      }
      void channel.send({
        type: "broadcast",
        event,
        payload: state,
      });
    },
    [],
  );

  const pushToFrame = useCallback(
    (state: ForumPresenterState) => {
      if (!frameReadyRef.current) return;
      // Direct same-origin apply first (reliable). Bridge paintCurSlides no-ops
      // class changes when already on the target, so the follow-up postMessage
      // does not restart CSS transitions.
      const applied = applySlideToIframe(iframeRef.current, state);
      postToFrame("force-slide", { ...state, force: true });
      if (!applied) {
        window.setTimeout(() => {
          applySlideToIframe(iframeRef.current, state);
          postToFrame("force-slide", { ...state, force: true });
        }, 100);
      }
    },
    [postToFrame],
  );

  const applyViewerState = useCallback(
    (state: ForumPresenterState, updatedAt?: string) => {
      const normalized = withSlideIndex(state, lastStateRef.current);

      // HTTP poll often lags debounced persist — never rewind past a newer realtime state
      if (
        typeof normalized.syncToken === "number" &&
        typeof lastSyncTokenRef.current === "number" &&
        normalized.syncToken < lastSyncTokenRef.current &&
        !state.force &&
        !state.prompt
      ) {
        return;
      }

      const bringChanged =
        typeof normalized.bringToken === "number" &&
        normalized.bringToken !== lastBringTokenRef.current;
      const slideChanged =
        normalized.slideIndex !== lastAppliedSlideRef.current;
      const clickChanged =
        (normalized.lastClick?.at ?? null) !==
        (lastStateRef.current.lastClick?.at ?? null);
      const stepChanged =
        (normalized.step ?? 0) !== (lastStateRef.current.step ?? 0);
      const lightboxChanged =
        Boolean(normalized.lightbox?.open) !==
          Boolean(lastStateRef.current.lightbox?.open) ||
        (normalized.lightbox?.group || "") !==
          (lastStateRef.current.lightbox?.group || "") ||
        (normalized.lightbox?.index ?? null) !==
          (lastStateRef.current.lightbox?.index ?? null);
      const forced = Boolean(state.force || state.prompt || bringChanged);
      const tokenNewer =
        typeof normalized.syncToken === "number" &&
        (typeof lastSyncTokenRef.current !== "number" ||
          normalized.syncToken > lastSyncTokenRef.current);
      const needsPush =
        !hasPushedRef.current ||
        forced ||
        slideChanged ||
        stepChanged ||
        lightboxChanged ||
        clickChanged ||
        tokenNewer;

      if (!needsPush) {
        if (updatedAt) lastUpdatedAtRef.current = updatedAt;
        return;
      }

      lastStateRef.current = normalized;
      lastAppliedSlideRef.current = normalized.slideIndex;
      hasPushedRef.current = true;
      if (typeof normalized.syncToken === "number") {
        lastSyncTokenRef.current = normalized.syncToken;
      }
      if (typeof normalized.bringToken === "number") {
        lastBringTokenRef.current = normalized.bringToken;
      }
      if (updatedAt) lastUpdatedAtRef.current = updatedAt;
      setSlideNumber(normalized.slideIndex + 1);

      pushToFrame({
        ...normalized,
        force: true,
        // Flash outline only for explicit bring-viewers, not every sync
        prompt: Boolean(state.prompt || bringChanged),
      });

      if (state.prompt || bringChanged) {
        setPromptNote({ key: "forum.noteMoved" });
        window.setTimeout(() => setPromptNote(null), 2500);
      }
      setStatus({ key: "forum.statusSynced", n: normalized.slideIndex + 1 });
    },
    [pushToFrame],
  );

  const broadcastState = useCallback(
    (state: ForumPresenterState, opts?: { bring?: boolean }) => {
      const normalized = withSlideIndex(state, lastStateRef.current);
      const token = state.syncToken ?? Date.now();
      const next: ForumPresenterState = {
        ...normalized,
        syncToken: token,
        bringToken: opts?.bring ? token : normalized.bringToken,
        force: opts?.bring || state.force,
        prompt: opts?.bring || state.prompt,
      };
      const slideChanged =
        next.slideIndex !== lastStateRef.current.slideIndex;
      lastStateRef.current = next;
      if (typeof next.slideIndex === "number") {
        setSlideNumber(next.slideIndex + 1);
        setStatus({ key: "forum.statusBroadcasting", n: next.slideIndex + 1 });
      }
      sendBroadcast(next);
      if (opts?.bring) {
        sendBroadcast(next, "bring-viewers");
        persistState(next, { immediate: true });
      } else {
        // Persist slide moves immediately so HTTP-poll viewers don't lag
        persistState(next, { immediate: slideChanged || Boolean(next.force) });
      }
    },
    [persistState, sendBroadcast],
  );

  const broadcastTallies = useCallback(
    (payload: TalliesPayload | { tallies?: unknown; meta?: unknown }) => {
      const normalized: TalliesPayload = {
        tallies: (payload.tallies as TalliesPayload["tallies"]) || {},
        meta: (payload.meta as TalliesPayload["meta"]) || {},
      };
      lastTalliesRef.current = normalized;
      applyTalliesToIframe(iframeRef.current, normalized);
      const channel = channelRef.current;
      if (channel && subscribedRef.current) {
        void channel.send({
          type: "broadcast",
          event: "tallies",
          payload: normalized,
        });
      }
    },
    [],
  );

  const loadTallies = useCallback(async () => {
    try {
      const res = await fetch(`/api/forum/sessions/${session.id}/responses`, {
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = (await res.json()) as TalliesPayload;
      if (data.tallies) {
        const normalized: TalliesPayload = {
          tallies: data.tallies,
          meta: data.meta ?? {},
        };
        lastTalliesRef.current = normalized;
        applyTalliesToIframe(iframeRef.current, normalized);
      }
    } catch {
      // Transient network / HMR / tab sleep — retry on next poll
    }
  }, [session.id]);

  // Realtime (best-effort) + flush queued broadcasts
  useEffect(() => {
    if (mode === "browse") {
      setStatus({ key: "forum.statusBrowsing" });
      return;
    }

    const supabase = createClient();
    if (!supabase) {
      setStatus({
        key:
          mode === "present"
            ? "forum.statusPresentingServer"
            : "forum.statusWatchingServer",
      });
      return;
    }

    const presenceKey = connectionKeyRef.current;
    const channel = supabase.channel(`forum:${session.id}`, {
      config: {
        broadcast: { ack: false, self: false },
        presence: { key: presenceKey },
      },
    });
    channelRef.current = channel;

    const syncPresenceCount = () => {
      // DB heartbeats are authoritative when available (Realtime can lag/miss)
      if (presenceFromDbRef.current) return;
      const state = channel.presenceState() as Record<
        string,
        Array<{ mode?: string }>
      >;
      let viewers = 0;
      let presenters = 0;
      for (const metas of Object.values(state)) {
        if (metas.some((meta) => meta.mode === "view")) viewers += 1;
        if (metas.some((meta) => meta.mode === "present")) presenters += 1;
      }
      setViewerCount(viewers);
      setPresenterCount(presenters);
    };

    channel
      .on("broadcast", { event: "presenter-state" }, ({ payload }) => {
        if (mode === "view") {
          applyViewerState(payload as ForumPresenterState);
        }
      })
      .on("broadcast", { event: "bring-viewers" }, ({ payload }) => {
        if (mode === "view") {
          applyViewerState({
            ...(payload as ForumPresenterState),
            force: true,
            prompt: true,
          });
        }
      })
      .on("broadcast", { event: "tallies" }, ({ payload }) => {
        const data = payload as TalliesPayload;
        const normalized: TalliesPayload = {
          tallies: data?.tallies || (payload as TalliesPayload["tallies"]) || {},
          meta: data?.meta || {},
        };
        // If payload was a bare tallies map, detect networks key at top level
        if (
          !data?.tallies &&
          payload &&
          typeof payload === "object" &&
          ("networks" in (payload as object) ||
            "spaces" in (payload as object))
        ) {
          normalized.tallies = payload as TalliesPayload["tallies"];
        }
        lastTalliesRef.current = normalized;
        applyTalliesToIframe(iframeRef.current, normalized);
      })
      .on("presence", { event: "sync" }, syncPresenceCount)
      .on("presence", { event: "join" }, syncPresenceCount)
      .on("presence", { event: "leave" }, syncPresenceCount)
      .subscribe((statusName) => {
        if (statusName === "SUBSCRIBED") {
          subscribedRef.current = true;
          setStatus({
            key:
              mode === "present"
                ? "forum.statusPresentingLive"
                : "forum.statusWatchingLive",
          });
          void channel.track({
            mode,
            at: Date.now(),
          });
          if (pendingBroadcastRef.current) {
            sendBroadcast(pendingBroadcastRef.current);
            pendingBroadcastRef.current = null;
          }
        } else if (
          statusName === "CHANNEL_ERROR" ||
          statusName === "TIMED_OUT"
        ) {
          subscribedRef.current = false;
          setStatus({
            key:
              mode === "present"
                ? "forum.statusPresentingServer"
                : "forum.statusWatchingServer",
          });
        }
      });

    return () => {
      subscribedRef.current = false;
      void supabase.removeChannel(channel);
      channelRef.current = null;
    };
  }, [applyViewerState, mode, postToFrame, sendBroadcast, session.id]);

  // Presence heartbeat — tracks connected viewers (works without Realtime)
  useEffect(() => {
    // Browse mode: free navigation, do not join viewer/presenter presence
    if (mode === "browse") return;

    let cancelled = false;

    async function beat() {
      try {
        const res = await fetch(`/api/forum/sessions/${session.id}/presence`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            participantKey: connectionKeyRef.current,
            role: mode === "present" ? "present" : "view",
          }),
          cache: "no-store",
        });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          viewers?: number;
          presenters?: number;
          unavailable?: boolean;
        };
        if (data.unavailable) return;
        if (typeof data.viewers === "number") {
          presenceFromDbRef.current = true;
          setViewerCount(data.viewers);
        }
        if (typeof data.presenters === "number") {
          setPresenterCount(data.presenters);
        }
      } catch {
        // ignore transient errors
      }
    }

    async function pullCount() {
      try {
        const res = await fetch(`/api/forum/sessions/${session.id}/presence`, {
          cache: "no-store",
        });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          viewers?: number;
          presenters?: number;
          unavailable?: boolean;
        };
        if (data.unavailable) return;
        if (typeof data.viewers === "number") {
          presenceFromDbRef.current = true;
          setViewerCount(data.viewers);
        }
        if (typeof data.presenters === "number") {
          setPresenterCount(data.presenters);
        }
      } catch {
        // ignore
      }
    }

    void beat();
    const beatId = window.setInterval(beat, 10_000);
    const pullId = window.setInterval(pullCount, 4_000);
    return () => {
      cancelled = true;
      window.clearInterval(beatId);
      window.clearInterval(pullId);
    };
  }, [mode, session.id]);

  // Primary sync path for viewers: poll server
  useEffect(() => {
    if (mode !== "view") return;

    let cancelled = false;

    async function pull() {
      try {
        const res = await fetch(`/api/forum/sessions/${session.id}/sync`, {
          cache: "no-store",
        });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          presenter_state?: ForumPresenterState;
          updated_at?: string;
        };
        if (data.presenter_state) {
          applyViewerState(data.presenter_state, data.updated_at);
        }
      } catch {
        // ignore transient errors
      }
    }

    void pull();
    // HTTP fallback when realtime is slow/unavailable
    const id = window.setInterval(pull, 400);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [applyViewerState, mode, session.id]);

  // Presenter heartbeat: read the deck DOM directly (private go() never exposes window.go)
  useEffect(() => {
    if (mode !== "present") return;
    const id = window.setInterval(() => {
      if (!frameReadyRef.current) return;
      const deck = readDeckStateFromIframe(iframeRef.current);
      if (!deck) {
        postToFrame("request-state");
        return;
      }
      const prev = lastStateRef.current;
      if (
        deck.slideIndex === prev.slideIndex &&
        (deck.step ?? 0) === (prev.step ?? 0) &&
        deck.lang === prev.lang &&
        Boolean(deck.lightbox?.open) === Boolean(prev.lightbox?.open) &&
        (deck.lightbox?.group || "") === (prev.lightbox?.group || "") &&
        (deck.lightbox?.index ?? null) === (prev.lightbox?.index ?? null)
      ) {
        return;
      }
      broadcastState({
        ...deck,
        syncToken: Date.now(),
      });
    }, 120);
    return () => window.clearInterval(id);
  }, [broadcastState, mode, postToFrame]);

  // Viewer: re-assert when the deck visually drifted from the last known presenter state
  useEffect(() => {
    if (mode !== "view") return;
    const id = window.setInterval(() => {
      if (!frameReadyRef.current) return;
      const want = lastStateRef.current;
      if (typeof want.slideIndex !== "number") return;
      const deck = readDeckStateFromIframe(iframeRef.current);
      if (!deck) return;
      const drifted =
        deck.slideIndex !== want.slideIndex ||
        (deck.step ?? 0) !== (want.step ?? 0) ||
        Boolean(deck.lightbox?.open) !== Boolean(want.lightbox?.open) ||
        (deck.lightbox?.group || "") !== (want.lightbox?.group || "") ||
        (deck.lightbox?.index ?? null) !== (want.lightbox?.index ?? null);
      if (!drifted) return;
      applySlideToIframe(iframeRef.current, want);
      postToFrame("force-slide", { ...want, force: true });
    }, 500);
    return () => window.clearInterval(id);
  }, [mode, postToFrame]);

  // Live activity results for presenter + viewers (poll / word cloud / spaces)
  useEffect(() => {
    let cancelled = false;
    async function pull() {
      if (!frameReadyRef.current || cancelled) return;
      await loadTallies();
    }
    void pull();
    const id = window.setInterval(pull, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [loadTallies]);

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const data = event.data as {
        source?: string;
        type?: string;
        payload?: Record<string, unknown>;
      };
      if (!data || data.source !== "koina-forum") return;

      if (data.type === "ready") {
        markFrameReady();
        if (mode === "view") {
          applyViewerState({ ...lastStateRef.current, force: true });
        } else if (mode === "present") {
          postToFrame("request-state");
        }
        // browse: free navigation — do not force presenter slide
        void loadTallies();
        return;
      }

      if (data.type === "bring-viewers" && mode === "present") {
        const payload = data.payload as ForumPresenterState;
        broadcastState(
          {
            ...payload,
            syncToken: Date.now(),
            force: true,
            prompt: true,
          },
          { bring: true },
        );
        setPromptNote({ key: "forum.noteViewersPrompted" });
        window.setTimeout(() => setPromptNote(null), 2500);
        return;
      }

      if (data.type === "presenter-state" && mode === "present") {
        const payload = data.payload as ForumPresenterState;
        const normalized = withSlideIndex(payload, lastStateRef.current);
        const prev = lastStateRef.current;

        // Skip no-op spam from the poller / heartbeat
        if (
          normalized.slideIndex === prev.slideIndex &&
          (normalized.step ?? 0) === (prev.step ?? 0) &&
          normalized.lang === prev.lang &&
          Boolean(normalized.lightbox?.open) === Boolean(prev.lightbox?.open) &&
          (normalized.lightbox?.group || "") === (prev.lightbox?.group || "") &&
          (normalized.lightbox?.index ?? null) ===
            (prev.lightbox?.index ?? null) &&
          Boolean(normalized.qview?.open) === Boolean(prev.qview?.open) &&
          (normalized.lastClick?.at ?? null) === (prev.lastClick?.at ?? null) &&
          !payload.force &&
          !payload.prompt
        ) {
          return;
        }
        broadcastState(payload);
        return;
      }

      // Deck iframe saves activities itself; host only relays tallies to peers
      if (data.type === "tallies-updated") {
        const payload = data.payload as {
          tallies?: unknown;
          meta?: unknown;
        };
        if (payload?.tallies) {
          broadcastTallies({
            tallies: payload.tallies,
            meta: payload.meta ?? {},
          });
        }
        return;
      }

      if (data.type === "activity-error") {
        const payload = data.payload as { error?: string };
        setError(errorFrom(payload?.error, "forum.errSave"));
        return;
      }

      if (data.type === "activity") {
        // Fallback if the deck could not reach the API directly
        void (async () => {
          const res = await fetch(
            `/api/forum/sessions/${session.id}/responses`,
            {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ...data.payload,
                participantKey: participantKey(),
              }),
            },
          );
          const json = (await res.json()) as {
            tallies?: unknown;
            meta?: unknown;
            error?: string;
          };
          if (!res.ok) {
            setError(errorFrom(json.error, "forum.errSave"));
            return;
          }
          if (json.tallies) {
            broadcastTallies({
              tallies: json.tallies,
              meta: json.meta ?? {},
            });
          }
        })();
        return;
      }

      if (data.type === "activity-reset") {
        // Presenter/admin can clear; viewers' reset clicks are ignored server-side
        if (mode !== "present" || !isAdmin) return;
        void (async () => {
          const res = await fetch(
            `/api/forum/sessions/${session.id}/responses`,
            {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                activityKey: data.payload?.activityKey,
                reset: true,
              }),
            },
          );
          const json = (await res.json()) as {
            tallies?: unknown;
            meta?: unknown;
          };
          if (res.ok && json.tallies) {
            const activityKey = String(data.payload?.activityKey || "");
            const tallies = {
              ...(json.tallies as Record<string, unknown>),
              // Keep empty map so the deck clears after reset
              ...(activityKey
                ? {
                    [activityKey]:
                      (json.tallies as Record<string, unknown>)[activityKey] ??
                      {},
                  }
                : {}),
            };
            broadcastTallies({
              tallies,
              meta: json.meta ?? {},
            });
          }
        })();
      }
    }

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    applyViewerState,
    broadcastState,
    broadcastTallies,
    isAdmin,
    loadTallies,
    markFrameReady,
    mode,
    postToFrame,
    session.id,
  ]);

  async function toggleLive() {
    if (!isAdmin || mode !== "present") return;
    const next = !live;
    try {
      const res = await fetch(`/api/forum/sessions/${session.id}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_live: next }),
      });
      const data = (await res.json()) as {
        error?: string;
        session?: { is_live?: boolean };
      };
      if (!res.ok) {
        setError(errorFrom(data.error, "forum.errLive"));
        return;
      }
      setLive(
        typeof data.session?.is_live === "boolean"
          ? data.session.is_live
          : next,
      );
      setError(null);
    } catch {
      setError({ key: "forum.errLive" });
    }
  }

  function bringViewers() {
    if (mode !== "present") return;
    const token = Date.now();
    // Prefer live DOM read from the same-origin deck iframe
    const deck = readDeckStateFromIframe(iframeRef.current);
    const payload: ForumPresenterState = {
      ...(deck ?? lastStateRef.current),
      syncToken: token,
      bringToken: token,
      force: true,
      prompt: true,
    };
    broadcastState(payload, { bring: true });
    setPromptNote({
      key: "forum.noteViewersPromptedSlide",
      n: (payload.slideIndex ?? 0) + 1,
    });
    window.setTimeout(() => setPromptNote(null), 2500);
    // Also poke the bridge in case DOM read failed
    if (!deck && frameReadyRef.current) {
      postToFrame("request-bring");
    }
  }

  function onIframeLoad() {
    markFrameReady();
    if (mode === "present") {
      postToFrame("request-state");
    } else if (mode === "view") {
      applyViewerState({ ...lastStateRef.current, force: true });
    }

    // Host-side activity wiring — reliable even when deck private handlers win
    unwireActivitiesRef.current?.();
    unwireActivitiesRef.current = wireIframeActivities(iframeRef.current, {
      sessionId: session.id,
      participantKey: participantKeyRef.current,
      isPresenter: mode === "present" && isAdmin,
      onTallies: (payload) => {
        if (mode === "browse") {
          lastTalliesRef.current = payload;
          applyTalliesToIframe(iframeRef.current, payload);
          return;
        }
        broadcastTallies(payload);
      },
      onError: (message) => setError({ text: message }),
    });

    void loadTallies();
    // Re-apply after deck scripts finish mutating the cloud
    window.setTimeout(() => {
      if (lastTalliesRef.current) {
        applyTalliesToIframe(iframeRef.current, lastTalliesRef.current);
      } else {
        void loadTallies();
      }
    }, 400);
    window.setTimeout(() => {
      if (lastTalliesRef.current) {
        applyTalliesToIframe(iframeRef.current, lastTalliesRef.current);
      }
    }, 1200);
  }

  useEffect(() => {
    return () => {
      unwireActivitiesRef.current?.();
      unwireActivitiesRef.current = null;
    };
  }, []);

  const src = `/api/forum/sessions/${session.id}/html?mode=${mode}`;

  const tMsg = (msg: StatusMsg) =>
    t(msg.key, msg.n != null ? { n: msg.n } : undefined);
  const promptText = promptNote ? tMsg(promptNote) : null;
  const statusLine = [
    t(modeLabelKey(mode)),
    tMsg(status),
    mode !== "browse" && slideNumber != null
      ? t("forum.slide", { n: slideNumber })
      : "",
    ready ? "" : t("forum.loadingDeck"),
  ]
    .filter(Boolean)
    .join(" · ");
  const errorText = error
    ? "text" in error
      ? error.text
      : t(error.key)
    : null;
  const viewerText = (count: number) =>
    t(count === 1 ? "forum.viewerOne" : "forum.viewerMany", { count });
  const presenterSuffix =
    presenterCount > 0
      ? ` · ${t("forum.presentingCount", { count: presenterCount })}`
      : "";

  return (
    <div className="fixed inset-0 z-[200] flex flex-col bg-[#0a0d18] text-[#edeff7]">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-4 py-2.5 text-sm">
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold">{session.title}</p>
          <p
            className={`truncate text-xs ${promptText ? "text-[#f5a524]" : "text-white/55"}`}
            title={promptText || statusLine}
          >
            {promptText ? promptText : statusLine}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {mode === "present" ? (
            <span
              className="rounded border border-white/15 px-3 py-1.5 text-xs font-semibold text-white/80"
              title={t("forum.connectedHint")}
            >
              {viewerText(viewerCount)}
              {presenterSuffix}
            </span>
          ) : (
            <>
              <span
                className="rounded border border-white/15 px-3 py-1.5 text-xs font-semibold text-white/80"
                title={
                  mode === "view"
                    ? t("forum.connectedHint")
                    : t("forum.notFollowingHint")
                }
              >
                {mode === "view"
                  ? `${viewerText(viewerCount)}${presenterSuffix}`
                  : t("forum.notSynced")}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={mode === "view"}
                aria-label={
                  mode === "view"
                    ? t("forum.syncOnAria")
                    : t("forum.syncOffAria")
                }
                title={
                  mode === "view"
                    ? t("forum.syncOnTitle")
                    : t("forum.syncOffTitle")
                }
                onClick={() => {
                  router.replace(
                    mode === "view"
                      ? `/forum/${session.id}/browse`
                      : `/forum/${session.id}/view`,
                  );
                }}
                className={`inline-flex items-center gap-2 rounded border px-3 py-1.5 text-xs font-semibold transition-colors ${
                  mode === "view"
                    ? "border-[#f5a524]/50 text-[#f5a524] hover:bg-[#f5a524]/10"
                    : "border-white/20 text-white/80 hover:border-white/40"
                }`}
              >
                <span
                  className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${
                    mode === "view" ? "bg-[#f5a524]" : "bg-white/25"
                  }`}
                  aria-hidden
                >
                  <span
                    className={`absolute top-0.5 h-3 w-3 rounded-full bg-[#0a0d18] transition-transform ${
                      mode === "view" ? "left-3.5" : "left-0.5"
                    }`}
                  />
                </span>
                {mode === "view" ? t("forum.syncOn") : t("forum.syncOff")}
              </button>
            </>
          )}
          {mode === "present" ? (
            <button
              type="button"
              onClick={bringViewers}
              title={t("forum.bringViewersHint")}
              aria-label={t("forum.bringViewersHint")}
              className="rounded border border-[#f5a524]/50 px-3 py-1.5 text-xs font-semibold text-[#f5a524] hover:border-[#f5a524] hover:bg-[#f5a524]/10"
            >
              {t("forum.bringViewers")}
            </button>
          ) : null}
          {mode === "present" && isAdmin ? (
            <button
              type="button"
              onClick={() => void toggleLive()}
              className="rounded border border-white/20 px-3 py-1.5 text-xs font-semibold hover:border-white/40"
            >
              {live ? t("forum.live") : t("forum.markLive")}
            </button>
          ) : null}
          <Link
            href={`/forum/${session.id}`}
            className="rounded border border-white/20 px-3 py-1.5 text-xs font-semibold no-underline text-inherit hover:border-white/40"
          >
            {t("forum.exit")}
          </Link>
        </div>
      </header>
      {errorText ? (
        <p className="bg-red-900/40 px-4 py-2 text-sm text-red-100">
          {errorText}
        </p>
      ) : null}
      <iframe
        ref={iframeRef}
        title={session.title}
        src={src}
        onLoad={onIframeLoad}
        className="h-full w-full flex-1 border-0 bg-white"
        allow="fullscreen"
      />
    </div>
  );
}
