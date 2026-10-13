import { useCallback, useEffect, useState } from 'react';

/**
 * Fetch-on-mount with a retry, shaped the way every screen needs: `data` keeps its last
 * value while a reload is in flight so a pull-to-refresh does not blank the list.
 *
 * `key` is what to re-fetch when it changes — a string, not an array, so a caller passes
 * `JSON.stringify(query)` and the dependency list stays an honest literal.
 *
 * State only settles in the promise continuation, never in the effect body: React
 * treats a synchronous setState in an effect as a cascading-render smell.
 */
export function useResource(loader, key = null) {
  const [state, setState] = useState({ data: null, error: null, loading: true, run: 0 });
  const { data, error, loading, run } = state;

  const refetch = useCallback(() => {
    setState((s) => ({ ...s, loading: true, run: s.run + 1 }));
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await loader();
        if (!cancelled) setState({ data: result, error: null, loading: false, run });
      } catch (err) {
        if (!cancelled) setState((s) => ({ ...s, error: err, loading: false, run }));
      }
    })();
    return () => { cancelled = true; };
    // `loader` is re-created every render on purpose; `key` and `run` decide when to re-fetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, key]);

  return { data, error, loading, refetch };
}
