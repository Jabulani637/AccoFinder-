import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import * as Client from '../api/client';
import { api, bootstrap } from '../api/config';

/**
 * Who is signed in, read from the identity service rather than stored by the app:
 * the only credential is the HttpOnly `cf_session` cookie in the platform jar, so a
 * cold app start asks `/api/me` and either gets a user or is a guest.
 */

const SessionContext = createContext(null);

export function SessionProvider({ children }) {
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState(null);
  const [status, setStatus] = useState('loading');
  const [error, setError] = useState(null);

  const refresh = useCallback(async () => {
    try {
      const me = await Client.currentUser();
      setUser(me);
      setStatus(me ? 'member' : 'guest');
      setError(null);
      return me;
    } catch (err) {
      // A phone that cannot see the PC is a different problem from a guest.
      setUser(null);
      setStatus('offline');
      setError(err);
      return null;
    }
  }, []);

  useEffect(() => {
    (async () => {
      await bootstrap();
      setReady(true);
      if (api.ready) await refresh();
      else setStatus('offline');
    })();
  }, [refresh]);

  const signIn = useCallback(async (email, password) => {
    const result = await Client.login({ email, password });
    setUser(result.user);
    setStatus('member');
    setError(null);
    return result.user;
  }, []);

  const signOut = useCallback(async () => {
    await Client.logout().catch(() => {});
    setUser(null);
    setStatus('guest');
  }, []);

  /** After /api/verify the service has already minted the session, so re-read /api/me. */
  const afterVerification = useCallback(async () => {
    await refresh();
  }, [refresh]);

  const value = useMemo(() => ({
    ready,
    host: api.host,
    user,
    status,
    error,
    isMember: status === 'member',
    /** The apply gate is the same one the web's RoleGate enforces server-side. */
    canApply: Boolean(user && user.role === 'seeker' && user.is_verified),
    /** The portal's own rule (`role === 'landlord' AND NOT is_suspended`), read from the same
     *  session — the app shows the landlord tools, the portal decides whether they work. */
    isLandlord: Boolean(user && user.role === 'landlord' && !user.is_suspended),
    refresh,
    signIn,
    signOut,
    afterVerification,
  }), [ready, user, status, error, refresh, signIn, signOut, afterVerification]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}
