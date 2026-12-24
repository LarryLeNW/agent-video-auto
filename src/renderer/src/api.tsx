import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Entity } from '../../shared/ipc';
import type { Job } from '../../shared/types';

export const invoke = window.bridge.invoke;
export const onEvent = window.bridge.onEvent;

/** Local file → URL served by main's media:// protocol. */
export function mediaUrl(path: string | null | undefined): string | undefined {
  return path ? `media://local/?path=${encodeURIComponent(path)}` : undefined;
}

/** "Error invoking remote method 'x': Error: msg" → "msg". */
export function errorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '');
}

/** Loads data from main and reloads it when one of `entities` changes there. */
export function useData<T>(load: () => Promise<T>, deps: unknown[], entities: Entity[] = []) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const loadRef = useRef(load);
  loadRef.current = load;
  const seq = useRef(0);

  const reload = useCallback(() => {
    const id = ++seq.current;
    loadRef.current().then(
      (value) => id === seq.current && (setData(value), setError(undefined)),
      (err) => id === seq.current && setError(errorMessage(err)),
    );
  }, []);

  useEffect(reload, deps); // eslint-disable-line react-hooks/exhaustive-deps
  const watched = entities.join();
  useEffect(
    () => onEvent((e) => e.type === 'changed' && watched.split(',').includes(e.entity) && reload()),
    [watched, reload],
  );
  return { data, error, reload };
}

/** useState persisted in localStorage (UI choices such as the selected provider). */
export function usePersistentState<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      if (raw === null) return initial;
      const parsed = JSON.parse(raw) as T;
      return typeof initial === 'object' && initial !== null && !Array.isArray(initial) ? { ...initial, ...parsed } : parsed;
    } catch {
      return initial;
    }
  });
  useEffect(() => localStorage.setItem(key, JSON.stringify(value)), [key, value]);
  return [value, setValue] as const;
}

// ---------- Live jobs ----------

const JobsContext = createContext<Map<number, Job>>(new Map());

export function JobsProvider({ children }: { children: ReactNode }) {
  const [jobs, setJobs] = useState<Map<number, Job>>(new Map());
  useEffect(() => {
    const load = (replace: boolean) =>
      invoke('jobs:list').then((list) =>
        setJobs((prev) => {
          const next = new Map(list.map((j) => [j.id, j]));
          if (replace) return next;
          // Keep updates that arrived while the list was loading.
          for (const j of prev.values()) if ((next.get(j.id)?.updatedAt ?? 0) <= j.updatedAt) next.set(j.id, j);
          return next;
        }),
      );
    void load(false);
    return onEvent((e) => {
      if (e.type === 'jobs') {
        setJobs((prev) => {
          const next = new Map(prev);
          for (const j of e.jobs) next.set(j.id, j);
          return next;
        });
      } else if (e.entity === 'jobs') void load(true);
    });
  }, []);
  return <JobsContext.Provider value={jobs}>{children}</JobsContext.Provider>;
}

export const useJobs = () => useContext(JobsContext);

// ---------- Toasts + actions ----------

type Toast = { id: number; text: string; kind: 'info' | 'error' };
const ToastContext = createContext<(text: string, kind?: Toast['kind']) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((text: string, kind: Toast['kind'] = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 8_000 : 4_000);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`} onClick={() => setToasts((all) => all.filter((x) => x.id !== t.id))}>
            {t.text}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/** Runs an async action, showing errors (and optionally a success message) as toasts. */
export function useAction() {
  const toast = useContext(ToastContext);
  return useCallback(
    async <T,>(fn: () => Promise<T>, success?: string | ((result: T) => string)): Promise<T | undefined> => {
      try {
        const result = await fn();
        if (success) toast(typeof success === 'function' ? success(result) : success);
        return result;
      } catch (err) {
        toast(errorMessage(err), 'error');
        return undefined;
      }
    },
    [toast],
  );
}
