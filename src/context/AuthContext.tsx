import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { User, Role, UserPermissions } from '../types';
import { ApiError, SessionEndReason, api, setAuthToken, setUnauthorizedHandler } from '../services/api';

/**
 * Authentication against the collector.
 *
 * Passwords are verified server-side with bcrypt; the browser only ever holds a JWT.
 * Every mutating call is async — the previous localStorage build could answer
 * synchronously, a real server cannot.
 */
interface AuthResult {
  success: boolean;
  error?: string;
  /** Server error code (e.g. BAD_CREDENTIALS), so a page can show a translated sentence */
  code?: string;
}

/** Reasons that sign the user out; a role change only refreshes the account. */
export type SessionEndedReason = Exclude<SessionEndReason, 'role_changed'>;

/** Outcome of re-reading the signed-in account from `/api/auth/me`. */
export type SessionCheck = 'ok' | 'ended' | 'unreachable';

interface AuthContextType {
  currentUser: User | null;
  users: User[];
  /** True until the stored token has been checked against the server. */
  isRestoringSession: boolean;
  login: (emailOrUser: string, pass: string) => Promise<AuthResult>;
  register: (
    name: string,
    email: string,
    pass: string,
    department: string,
    code?: string
  ) => Promise<AuthResult & { assignedRole?: Role; code?: string }>;
  sendRegisterCode: (email: string) => Promise<AuthResult & { verificationRequired?: boolean; code?: string }>;
  requestPasswordReset: (email: string) => Promise<AuthResult & { code?: string }>;
  resetPassword: (email: string, otp: string, newPass: string) => Promise<AuthResult & { code?: string }>;
  changePassword: (currentPass: string, newPass: string) => Promise<AuthResult>;
  logout: () => void;
  /**
   * Re-read the signed-in account from the server (role, permissions, status).
   * A deleted (401) or suspended (403) account is signed out here.
   */
  refreshCurrentUser: () => Promise<SessionCheck>;
  /** Sign out because the server ended the session, and tell Login why. */
  endSession: (reason: SessionEndedReason) => void;
  /** Why the last session was ended by the server; shown once on the Login page. */
  sessionEndReason: SessionEndedReason | null;
  refreshUsers: () => Promise<void>;
  updateUserPermissions: (userId: string, perms: Partial<UserPermissions>) => Promise<AuthResult>;
  updateUserRole: (userId: string, role: Role) => Promise<AuthResult>;
  updateUserStatus: (userId: string, status: 'Active' | 'Suspended') => Promise<AuthResult>;
  createUser: (user: Omit<User, 'id' | 'createdAt' | 'lastLogin'>) => Promise<AuthResult>;
  isAdmin: boolean;
  isEngineer: boolean;
  isViewer: boolean;
  canAccessUsers: boolean;
  canAccessSettings: boolean;
}

const TOKEN_KEY = 'netmonitor_token';

/** The message shown when the request never reached the collector. */
const describe = (error: unknown): string => {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return 'Unexpected error';
};

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [users, setUsers] = useState<User[]>([]);
  const [isRestoringSession, setIsRestoringSession] = useState<boolean>(true);
  const [sessionEndReason, setSessionEndReason] = useState<SessionEndedReason | null>(null);

  // The token only lives in sessionStorage: closing the tab or browser ends the session.
  // "Remember" on the Login page keeps just the username/email (user decision 2026-12-15).
  // localStorage is cleared too so a token left by the old "stay signed in" option is dropped.
  const persistToken = useCallback((token: string | null): void => {
    localStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(TOKEN_KEY);
    setAuthToken(token);
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
  }, []);

  const readStoredToken = (): { token: string | null } => {
    localStorage.removeItem(TOKEN_KEY);
    return { token: sessionStorage.getItem(TOKEN_KEY) };
  };

  const clearSession = useCallback((): void => {
    persistToken(null);
    setCurrentUser(null);
    setUsers([]);
  }, [persistToken]);

  // Called by the API client on any 401, so an expired token drops straight to Login.
  // An idle timeout says so on the Login page; other 401s just end the session.
  const clearSessionRef = useRef(clearSession);
  clearSessionRef.current = clearSession;
  useEffect(() => {
    setUnauthorizedHandler(reason => {
      if (reason) setSessionEndReason(reason);
      clearSessionRef.current();
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const refreshUsers = useCallback(async (): Promise<void> => {
    try {
      setUsers(await api.users.list());
    } catch (error) {
      // Only an Admin may list users; everyone else just has an empty list
      if (!(error instanceof ApiError && error.status === 403)) {
        console.warn('Could not load the user list:', describe(error));
      }
      setUsers([]);
    }
  }, []);

  /** Restore the session on page load: a stored token still has to be accepted by the server. */
  useEffect(() => {
    let cancelled = false;

    const restore = async (): Promise<void> => {
      // Legacy keys from the localStorage-only build; the data lives on the server now
      localStorage.removeItem('netmonitor_current_user');
      localStorage.removeItem('netmonitor_session');
      sessionStorage.removeItem('netmonitor_session');

      const { token } = readStoredToken();
      if (!token) {
        if (!cancelled) setIsRestoringSession(false);
        return;
      }

      setAuthToken(token);
      try {
        const { user } = await api.auth.me();
        if (cancelled) return;
        setCurrentUser(user);
        if (user.role === 'Admin') void refreshUsers();
      } catch {
        // Expired, revoked, or the server was rebuilt: start at Login
        if (!cancelled) clearSession();
      } finally {
        if (!cancelled) setIsRestoringSession(false);
      }
    };

    void restore();
    return () => {
      cancelled = true;
    };
  }, [clearSession, refreshUsers]);

  // ---------------------------------------------------------------- session

  const login = async (emailOrUser: string, pass: string): Promise<AuthResult> => {
    try {
      const { token, user } = await api.auth.login(emailOrUser, pass);
      setSessionEndReason(null);
      persistToken(token);
      setCurrentUser(user);
      if (user.role === 'Admin') void refreshUsers();
      return { success: true };
    } catch (error) {
      return { success: false, error: describe(error), code: error instanceof ApiError ? error.code : undefined };
    }
  };

  const sendRegisterCode = async (
    email: string
  ): Promise<AuthResult & { verificationRequired?: boolean; code?: string }> => {
    try {
      const { verificationRequired } = await api.auth.sendRegisterCode(email);
      return { success: true, verificationRequired };
    } catch (error) {
      return { success: false, error: describe(error), code: error instanceof ApiError ? error.code : undefined };
    }
  };

  const register = async (
    name: string,
    email: string,
    pass: string,
    department: string,
    code?: string
  ): Promise<AuthResult & { assignedRole?: Role; code?: string }> => {
    try {
      const { token, user, assignedRole } = await api.auth.register(name, email, pass, department, code);
      setSessionEndReason(null);
      persistToken(token);
      setCurrentUser(user);
      if (user.role === 'Admin') void refreshUsers();
      return { success: true, assignedRole };
    } catch (error) {
      return { success: false, error: describe(error), code: error instanceof ApiError ? error.code : undefined };
    }
  };

  const requestPasswordReset = async (email: string): Promise<AuthResult & { code?: string }> => {
    try {
      await api.auth.forgotPassword(email);
      return { success: true };
    } catch (error) {
      return { success: false, error: describe(error), code: error instanceof ApiError ? error.code : undefined };
    }
  };

  const resetPassword = async (email: string, otp: string, newPass: string): Promise<AuthResult & { code?: string }> => {
    try {
      await api.auth.resetPassword(email, otp, newPass);
      return { success: true };
    } catch (error) {
      return { success: false, error: describe(error), code: error instanceof ApiError ? error.code : undefined };
    }
  };

  const changePassword = async (currentPass: string, newPass: string): Promise<AuthResult> => {
    try {
      await api.auth.changePassword(currentPass, newPass);
      return { success: true };
    } catch (error) {
      return { success: false, error: describe(error) };
    }
  };

  const logout = (): void => {
    setSessionEndReason(null);
    clearSession();
  };

  const endSession = useCallback(
    (reason: SessionEndedReason): void => {
      setSessionEndReason(reason);
      clearSession();
    },
    [clearSession]
  );

  const refreshCurrentUser = useCallback(async (): Promise<SessionCheck> => {
    try {
      const { user } = await api.auth.me();
      setCurrentUser(user);
      if (user.role === 'Admin') void refreshUsers();
      else setUsers([]);
      return 'ok';
    } catch (error) {
      if (!(error instanceof ApiError)) return 'unreachable';
      // Codes from server/src/middleware/auth.ts; any other 401 (expired token) has
      // already been signed out by the API client's 401 handler, without a reason
      if (error.code === 'NO_USER') {
        endSession('account_deleted');
        return 'ended';
      }
      if (error.code === 'SUSPENDED') {
        endSession('account_suspended');
        return 'ended';
      }
      if (error.status === 401) return 'ended';
      return 'unreachable';
    }
  }, [endSession, refreshUsers]);

  // ---------------------------------------------------------------- user administration

  /** Keep `currentUser` in step when an Admin edits their own account. */
  const applyUser = (updated: User): void => {
    setUsers(prev => prev.map(u => (u.id === updated.id ? updated : u)));
    setCurrentUser(prev => (prev && prev.id === updated.id ? updated : prev));
  };

  const updateUserPermissions = async (
    userId: string,
    perms: Partial<UserPermissions>
  ): Promise<AuthResult> => {
    try {
      applyUser(await api.users.update(userId, { permissions: perms }));
      return { success: true };
    } catch (error) {
      return { success: false, error: describe(error) };
    }
  };

  const updateUserRole = async (userId: string, role: Role): Promise<AuthResult> => {
    try {
      applyUser(await api.users.update(userId, { role }));
      return { success: true };
    } catch (error) {
      return { success: false, error: describe(error) };
    }
  };

  const updateUserStatus = async (userId: string, status: 'Active' | 'Suspended'): Promise<AuthResult> => {
    try {
      applyUser(await api.users.update(userId, { status }));
      return { success: true };
    } catch (error) {
      return { success: false, error: describe(error) };
    }
  };

  const createUser = async (userData: Omit<User, 'id' | 'createdAt' | 'lastLogin'>): Promise<AuthResult> => {
    if (!userData.password) {
      return { success: false, error: 'A password is required' };
    }
    try {
      const created = await api.users.create({
        name: userData.name,
        email: userData.email,
        password: userData.password,
        role: userData.role,
        department: userData.department,
        status: userData.status,
        permissions: userData.permissions,
      });
      setUsers(prev => [...prev, created]);
      return { success: true };
    } catch (error) {
      return { success: false, error: describe(error) };
    }
  };

  const role = currentUser?.role || 'Viewer';
  const isAdmin = role === 'Admin';
  const isEngineer = role === 'Engineer';
  const isViewer = role === 'Viewer';

  return (
    <AuthContext.Provider
      value={{
        currentUser,
        users,
        isRestoringSession,
        login,
        register,
        sendRegisterCode,
        requestPasswordReset,
        resetPassword,
        changePassword,
        logout,
        refreshCurrentUser,
        endSession,
        sessionEndReason,
        refreshUsers,
        updateUserPermissions,
        updateUserRole,
        updateUserStatus,
        createUser,
        isAdmin,
        isEngineer,
        isViewer,
        canAccessUsers: isAdmin,
        canAccessSettings: isAdmin || isEngineer,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
