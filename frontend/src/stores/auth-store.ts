import { create } from 'zustand';

import { api, onSessionExpired } from '@/lib/api';
import { getApiErrorStatus } from '@/lib/api-error';
import {
  publishAuthSessionChange,
  subscribeAuthSessionChanges,
} from '@/stores/auth-session-sync';
import type { AuthUser } from '@/types/auth';

type UpdateProfileInput = {
  name?: string;
  salary?: number;
  salaryReceiveDay?: number | null;
  notes?: string | null;
};

type RegisterResult = {
  ok: true;
  message: string;
};

type RecoveryResult = {
  user: AuthUser;
  recoveryCode: string;
};

export type TrustedDevice = {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
};

type AuthState = {
  user: AuthUser | null;
  /** Volatile one-time code, cleared only by acknowledgement or session exit. */
  pendingRecoveryCode: string | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  sessionRevision: number;
  setUser: (user: AuthUser | null) => void;
  fetchMe: () => Promise<AuthUser | null>;
  login: (email: string, password: string) => Promise<AuthUser>;
  trustedDeviceLogin: (email: string, password: string) => Promise<AuthUser>;
  completeVirkiLogin: () => Promise<AuthUser | null>;
  listTrustedDevices: () => Promise<TrustedDevice[]>;
  enrollTrustedDevice: (
    currentPassword: string,
    label: string,
  ) => Promise<void>;
  revokeTrustedDevice: (
    deviceId: string,
    currentPassword: string,
  ) => Promise<void>;
  /** Without SMTP the account is created and signed in; with it, only a link is sent. */
  register: (
    name: string,
    email: string,
    password?: string,
  ) => Promise<RegisterResult | RecoveryResult>;
  verifyEmail: (token: string, newPassword: string) => Promise<AuthUser>;
  resendVerificationEmail: (email: string) => Promise<void>;
  requestPasswordReset: (email: string) => Promise<void>;
  resetPasswordWithEmail: (
    token: string,
    newPassword: string,
  ) => Promise<string>;
  recoverWithCode: (
    email: string,
    recoveryCode: string,
    newPassword: string,
  ) => Promise<string>;
  acknowledgeRecoveryCode: () => void;
  changePassword: (
    currentPassword: string,
    newPassword: string,
  ) => Promise<AuthUser>;
  updateProfile: (input: UpdateProfileInput) => Promise<AuthUser>;
  generateRecoveryCode: (currentPassword?: string) => Promise<string>;
  logout: () => Promise<void>;
  deleteAccount: (
    currentPassword: string | undefined,
    confirmation: string,
  ) => Promise<void>;
  externalSessionChanged: () => void;
};

// An earlier /auth/me response must never restore a previous user's session
// after login, registration or logout has changed the cookie.
let meRequestVersion = 0;

// A failed /auth/logout can leave the HttpOnly cookie active. Keep a
// per-browser local logout fence until explicit authentication succeeds.
// This stores no user data, tokens, cookies or recovery secrets.
const LOCAL_LOGOUT_KEY = 'demanage:local-logout-pending';
let logoutPendingInMemory = false;

function localLogoutPending() {
  if (logoutPendingInMemory) return true;
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(LOCAL_LOGOUT_KEY) === '1';
  } catch {
    return false;
  }
}

function setLocalLogoutPending(pending: boolean) {
  logoutPendingInMemory = pending;
  if (typeof window === 'undefined') return;
  try {
    if (pending) window.localStorage.setItem(LOCAL_LOGOUT_KEY, '1');
    else window.localStorage.removeItem(LOCAL_LOGOUT_KEY);
  } catch {
    // Storage disabled: the in-memory fence still protects this tab.
  }
}

// Set only by an explicit click, so a crafted ?virki=entrou URL cannot lift
// the local logout fence.
const VIRKI_LOGIN_KEY = 'demanage:virki-login';

export function markVirkiLoginStarted() {
  try {
    window.sessionStorage.setItem(VIRKI_LOGIN_KEY, '1');
  } catch {
    // Storage disabled: the logout fence is memory-only and gone after reload.
  }
}

function takeVirkiLoginStarted() {
  try {
    const started = window.sessionStorage.getItem(VIRKI_LOGIN_KEY) === '1';
    window.sessionStorage.removeItem(VIRKI_LOGIN_KEY);
    return started;
  } catch {
    return false;
  }
}

export const useAuthStore = create<AuthState>((set, get) => {
  function setSessionUser(
    user: AuthUser | null,
    forceNewSession = false,
    newRecoveryCode?: string,
  ) {
    const sessionChanged = forceNewSession || get().user?.id !== user?.id;

    set((state) => ({
      user,
      pendingRecoveryCode:
        newRecoveryCode ?? (sessionChanged ? null : state.pendingRecoveryCode),
      isAuthenticated: Boolean(user),
      isLoading: false,
      sessionRevision: state.sessionRevision + (sessionChanged ? 1 : 0),
    }));
  }

  return {
    user: null,
    pendingRecoveryCode: null,
    isAuthenticated: false,
    isLoading: true,
    sessionRevision: 0,

    setUser: (user) => {
      if (user) setLocalLogoutPending(false);
      const previousUser = get().user;
      ++meRequestVersion;
      setSessionUser(user);
      if (previousUser && !user) publishAuthSessionChange();
    },

    fetchMe: async () => {
      const requestVersion = ++meRequestVersion;
      if (localLogoutPending()) {
        setSessionUser(null);
        return null;
      }
      try {
        const { data } = await api.get<{ user: AuthUser }>('/auth/me');
        if (requestVersion !== meRequestVersion) return get().user;
        setSessionUser(data.user);
        return data.user;
      } catch (error) {
        if (requestVersion !== meRequestVersion) return get().user;
        // Only an explicit 401 ends the session; a network blip or a 5xx
        // must not log the user out.
        if (getApiErrorStatus(error) === 401 || !get().user) {
          setSessionUser(null);
          return null;
        }
        set({ isLoading: false });
        return get().user;
      }
    },

    login: async (email, password) => {
      ++meRequestVersion;
      const { data } = await api.post<{ user: AuthUser }>('/auth/login', {
        email,
        password,
      });
      ++meRequestVersion;
      setLocalLogoutPending(false);
      setSessionUser(data.user, true);
      publishAuthSessionChange();
      return data.user;
    },

    completeVirkiLogin: async () => {
      // The server already set the cookie; this is the explicit authentication
      // that ends a previous local logout.
      if (takeVirkiLoginStarted()) {
        setLocalLogoutPending(false);
        publishAuthSessionChange();
      }
      return get().fetchMe();
    },

    trustedDeviceLogin: async (email, password) => {
      ++meRequestVersion;
      // The HttpOnly possession cookie is never read by JavaScript. Both
      // requests are origin-checked and the server burns the challenge once.
      const { data: challenge } = await api.post<{
        challengeId: string;
        nonce: string;
      }>('/auth/trusted-device/challenge', {});
      const { data } = await api.post<{ user: AuthUser }>(
        '/auth/trusted-device/login',
        {
          email,
          password,
          challengeId: challenge.challengeId,
          nonce: challenge.nonce,
        },
      );
      ++meRequestVersion;
      setLocalLogoutPending(false);
      setSessionUser(data.user, true);
      publishAuthSessionChange();
      return data.user;
    },

    listTrustedDevices: async () => {
      const { data } = await api.get<{ devices: TrustedDevice[] }>(
        '/auth/trusted-device',
      );
      return data.devices;
    },
    enrollTrustedDevice: async (currentPassword, label) => {
      await api.post('/auth/trusted-device/enroll', { currentPassword, label });
    },
    revokeTrustedDevice: async (deviceId, currentPassword) => {
      await api.post('/auth/trusted-device/revoke', {
        deviceId,
        currentPassword,
      });
    },

    register: async (name, email, password) => {
      ++meRequestVersion;
      const { data } = await api.post<RegisterResult | RecoveryResult>(
        '/auth/register',
        { name, email, password },
      );
      if ('recoveryCode' in data) {
        ++meRequestVersion;
        setLocalLogoutPending(false);
        setSessionUser(data.user, true, data.recoveryCode);
        publishAuthSessionChange();
      }
      return data;
    },
    verifyEmail: async (token, newPassword) => {
      ++meRequestVersion;
      const { data } = await api.post<RecoveryResult>('/auth/verify-email', {
        token,
        newPassword,
      });
      ++meRequestVersion;
      setLocalLogoutPending(false);
      setSessionUser(data.user, true, data.recoveryCode);
      publishAuthSessionChange();
      return data.user;
    },
    resendVerificationEmail: async (email) => {
      await api.post('/auth/resend-verification', { email });
    },
    requestPasswordReset: async (email) => {
      await api.post('/auth/request-password-reset', { email });
    },
    resetPasswordWithEmail: async (token, newPassword) => {
      ++meRequestVersion;
      const { data } = await api.post<RecoveryResult>('/auth/reset-password', {
        token,
        newPassword,
      });
      ++meRequestVersion;
      setLocalLogoutPending(false);
      setSessionUser(data.user, true, data.recoveryCode);
      publishAuthSessionChange();
      return data.recoveryCode;
    },
    recoverWithCode: async (email, recoveryCode, newPassword) => {
      ++meRequestVersion;
      const { data } = await api.post<RecoveryResult>(
        '/auth/recover-password',
        { email, recoveryCode, newPassword },
      );
      ++meRequestVersion;
      setLocalLogoutPending(false);
      // App keys its RouterProvider by sessionRevision. Keep the rotated
      // one-time code in volatile store before that remount, just like signup.
      setSessionUser(data.user, true, data.recoveryCode);
      publishAuthSessionChange();
      return data.recoveryCode;
    },
    acknowledgeRecoveryCode: () => {
      set({ pendingRecoveryCode: null });
    },
    changePassword: async (currentPassword, newPassword) => {
      ++meRequestVersion;
      const { data } = await api.post<{ user: AuthUser }>(
        '/auth/change-password',
        { currentPassword, newPassword },
      );
      ++meRequestVersion;
      setLocalLogoutPending(false);
      setSessionUser(data.user, true);
      publishAuthSessionChange();
      return data.user;
    },

    updateProfile: async (input) => {
      const revision = get().sessionRevision;
      const { data } = await api.patch<{ user: AuthUser }>('/auth/me', {
        name: input.name,
        salary: input.salary,
        salaryReceiveDay: input.salaryReceiveDay,
        notes: input.notes,
      });
      if (revision === get().sessionRevision) {
        setSessionUser(data.user);
      }
      return data.user;
    },

    generateRecoveryCode: async (currentPassword) => {
      const revision = get().sessionRevision;
      const { data } = await api.post<{ recoveryCode: string }>(
        '/auth/recovery-code',
        currentPassword ? { currentPassword } : {},
      );
      if (revision === get().sessionRevision) {
        set((state) => ({
          user: state.user ? { ...state.user, hasRecoveryCode: true } : null,
        }));
      }
      return data.recoveryCode;
    },

    logout: async () => {
      ++meRequestVersion;
      // Remove financial UI / cache before any network request. Do not
      // advertise remote revocation if the server could not be contacted.
      setLocalLogoutPending(true);
      setSessionUser(null, true);
      publishAuthSessionChange();
      await api.post('/auth/logout');
    },

    deleteAccount: async (currentPassword, confirmation) => {
      // The session stays intact until the server confirms the deletion, so
      // a rejected confirmation/password or network error keeps it signed in.
      await api.delete('/auth/me', {
        data: {
          confirmation,
          ...(currentPassword ? { currentPassword } : {}),
        },
      });
      ++meRequestVersion;
      setSessionUser(null, true);
      publishAuthSessionChange();
    },
    externalSessionChanged: () => {
      // Drop the previous account immediately; only /auth/me can establish
      // which account currently owns the shared cookie.
      ++meRequestVersion;
      setSessionUser(null, true);
      void get().fetchMe();
    },
  };
});

/** Register once at application entry; returns cleanup for deterministic tests. */
export function startAuthSessionSync() {
  return subscribeAuthSessionChanges(() => {
    useAuthStore.getState().externalSessionChanged();
  });
}

onSessionExpired(
  () => {
    const { user, setUser } = useAuthStore.getState();
    if (user) setUser(null);
  },
  () => useAuthStore.getState().sessionRevision,
);
