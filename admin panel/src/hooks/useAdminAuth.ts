import { useState, useEffect, useCallback } from 'react';
import type { User } from '@supabase/supabase-js';
import { hasSQLInjectionThreat, stripControlCharacters } from '../utils/sanitize';
import type { RegisteredAdmin } from '../types/admin';
import { supabase, isSupabaseConfigured } from '../lib/supabase';

const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_SECONDS = 30;
const LOCKOUT_STORAGE_KEY = 'samarthya_auth_lockout';
const LEGACY_INSECURE_KEYS = [
  'samarthya_admin_session',
  'samarthya_admin_users_list',
  'samarthya_admin_applications',
];

export interface AuthResult {
  success: boolean;
  error?: string;
  message?: string;
}

export interface AdminUser {
  username: string;
  email: string;
  role: 'head_admin' | 'lead_admin' | 'moderator';
}

interface LockoutState {
  attempts: number;
  lockedUntil: number;
}

function readLockoutState(): LockoutState {
  if (typeof window === 'undefined') return { attempts: 0, lockedUntil: 0 };
  try {
    const raw = localStorage.getItem(LOCKOUT_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<LockoutState>;
      return {
        attempts: typeof parsed.attempts === 'number' ? parsed.attempts : 0,
        lockedUntil: typeof parsed.lockedUntil === 'number' ? parsed.lockedUntil : 0,
      };
    }
  } catch {
    // ignore
  }
  return { attempts: 0, lockedUntil: 0 };
}

function writeLockoutState(state: LockoutState): void {
  if (typeof window === 'undefined') return;
  try {
    if (state.attempts === 0 && state.lockedUntil === 0) {
      localStorage.removeItem(LOCKOUT_STORAGE_KEY);
    } else {
      localStorage.setItem(LOCKOUT_STORAGE_KEY, JSON.stringify(state));
    }
  } catch {
    // ignore
  }
}

function clearLegacyInsecureStorage(): void {
  if (typeof window === 'undefined') return;
  for (const key of LEGACY_INSECURE_KEYS) {
    try {
      sessionStorage.removeItem(key);
      localStorage.removeItem(key);
    } catch {
      // ignore
    }
  }
}

function normalizeAdminEmail(identifier: string): string {
  const clean = stripControlCharacters(identifier).trim().toLowerCase();
  if (clean.includes('@')) return clean;
  return `${clean}@samarthya.sjec.ac.in`;
}

function isValidRole(role: unknown): role is AdminUser['role'] {
  return role === 'head_admin' || role === 'lead_admin' || role === 'moderator';
}

async function verifyAuthorizedAdmin(
  user: User
): Promise<{ authorized: boolean; adminUser?: AdminUser; error?: string }> {
  const email = (user.email || '').toLowerCase();
  const metaUsername =
    typeof user.user_metadata?.username === 'string' && user.user_metadata.username.trim()
      ? user.user_metadata.username.trim()
      : email.split('@')[0] || 'admin';

  // Server-controlled app_metadata role cannot be spoofed by client signUp.
  const serverRole = user.app_metadata?.role;
  if (isValidRole(serverRole)) {
    return {
      authorized: true,
      adminUser: { username: metaUsername, email, role: serverRole },
    };
  }

  // Otherwise check approval status in club_content (no passwords stored).
  const { data: userListRow, error } = await supabase
    .from('club_content')
    .select('value')
    .eq('key', 'admin_users_list')
    .maybeSingle();

  if (!error && Array.isArray(userListRow?.value)) {
    const list = userListRow.value as RegisteredAdmin[];
    const matched = list.find(
      (u) =>
        u.email?.toLowerCase() === email ||
        u.username.toLowerCase() === metaUsername.toLowerCase() ||
        `${u.username.toLowerCase()}@samarthya.sjec.ac.in` === email
    );

    if (matched) {
      if (matched.status === 'pending') {
        return {
          authorized: false,
          error:
            'Registration pending. Your account is awaiting authorization from the Head Administrator.',
        };
      }
      if (matched.status === 'rejected') {
        return {
          authorized: false,
          error: 'Account access has been rejected by the administrator.',
        };
      }
      if (matched.status === 'approved') {
        const role = isValidRole(matched.role) ? matched.role : 'lead_admin';
        return {
          authorized: true,
          adminUser: { username: matched.username, email, role },
        };
      }
    }
  }

  return {
    authorized: false,
    error:
      'Account is not authorized for admin access. Contact the Head Administrator to approve your account.',
  };
}

export function useAdminAuth() {
  const [currentUser, setCurrentUser] = useState<AdminUser | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [failedAttempts, setFailedAttempts] = useState<number>(() => readLockoutState().attempts);
  const [lockoutTimer, setLockoutTimer] = useState<number>(() => {
    const { lockedUntil } = readLockoutState();
    const remaining = Math.ceil((lockedUntil - Date.now()) / 1000);
    return remaining > 0 ? remaining : 0;
  });

  // Countdown timer for brute force lockout
  useEffect(() => {
    if (lockoutTimer <= 0) return;
    const interval = setInterval(() => {
      setLockoutTimer((prev) => {
        if (prev <= 1) {
          writeLockoutState({ attempts: 0, lockedUntil: 0 });
          setFailedAttempts(0);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [lockoutTimer]);

  const syncSession = useCallback(async () => {
    clearLegacyInsecureStorage();

    if (!isSupabaseConfigured) {
      setCurrentUser(null);
      setIsAuthenticated(false);
      setIsLoading(false);
      return false;
    }

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();

      if (!session?.user) {
        setCurrentUser(null);
        setIsAuthenticated(false);
        setIsLoading(false);
        return false;
      }

      const check = await verifyAuthorizedAdmin(session.user);
      if (check.authorized && check.adminUser) {
        setCurrentUser(check.adminUser);
        setIsAuthenticated(true);
        setIsLoading(false);
        return true;
      }

      await supabase.auth.signOut();
      setCurrentUser(null);
      setIsAuthenticated(false);
      setIsLoading(false);
      return false;
    } catch {
      setCurrentUser(null);
      setIsAuthenticated(false);
      setIsLoading(false);
      return false;
    }
  }, []);

  useEffect(() => {
    syncSession();

    if (!isSupabaseConfigured) return;

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT' || !session?.user) {
        setCurrentUser(null);
        setIsAuthenticated(false);
        setIsLoading(false);
        return;
      }
      if (event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN') {
        void syncSession();
      }
    });

    return () => subscription.unsubscribe();
  }, [syncSession]);

  const refreshAuth = useCallback(() => {
    void syncSession();
    return isAuthenticated;
  }, [syncSession, isAuthenticated]);

  const recordFailedAttempt = useCallback((): AuthResult => {
    const newAttempts = failedAttempts + 1;
    setFailedAttempts(newAttempts);

    if (newAttempts >= MAX_LOGIN_ATTEMPTS) {
      const lockedUntil = Date.now() + LOCKOUT_DURATION_SECONDS * 1000;
      writeLockoutState({ attempts: newAttempts, lockedUntil });
      setLockoutTimer(LOCKOUT_DURATION_SECONDS);
      return {
        success: false,
        error: `Too many failed attempts. Security terminal locked for ${LOCKOUT_DURATION_SECONDS} seconds.`,
      };
    }

    writeLockoutState({ attempts: newAttempts, lockedUntil: 0 });
    return {
      success: false,
      error: `Invalid credentials. ${MAX_LOGIN_ATTEMPTS - newAttempts} attempt(s) remaining before security lockout.`,
    };
  }, [failedAttempts]);

  // Login handler via Supabase Auth (server-verified JWT; no client-side passwords)
  const login = useCallback(
    async (rawUsername: string, rawPassword: string): Promise<AuthResult> => {
      if (lockoutTimer > 0) {
        return {
          success: false,
          error: `Security lock active. Please wait ${lockoutTimer} seconds before retrying.`,
        };
      }

      if (!isSupabaseConfigured) {
        return {
          success: false,
          error: 'Authentication service is not configured. Check Supabase environment variables.',
        };
      }

      if (hasSQLInjectionThreat(rawUsername)) {
        return recordFailedAttempt();
      }

      const identifier = stripControlCharacters(rawUsername).trim();
      const password = stripControlCharacters(rawPassword);

      if (!identifier || !password) {
        return { success: false, error: 'Email/username and password cannot be empty.' };
      }

      const email = normalizeAdminEmail(identifier);

      const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password,
      });

      if (error || !data.user) {
        return recordFailedAttempt();
      }

      const check = await verifyAuthorizedAdmin(data.user);
      if (!check.authorized || !check.adminUser) {
        await supabase.auth.signOut();
        return {
          success: false,
          error: check.error || 'Account is not authorized.',
        };
      }

      writeLockoutState({ attempts: 0, lockedUntil: 0 });
      setFailedAttempts(0);
      setLockoutTimer(0);
      setCurrentUser(check.adminUser);
      setIsAuthenticated(true);
      return { success: true };
    },
    [lockoutTimer, recordFailedAttempt]
  );

  // Register Admin Handler via Supabase Auth (never stores passwords in club_content/localStorage)
  const registerAdmin = useCallback(
    async (rawUsername: string, rawPassword: string): Promise<AuthResult> => {
      if (!isSupabaseConfigured) {
        return {
          success: false,
          error: 'Authentication service is not configured.',
        };
      }

      if (hasSQLInjectionThreat(rawUsername)) {
        return {
          success: false,
          error: 'Invalid characters detected in username.',
        };
      }

      const cleanInput = stripControlCharacters(rawUsername).trim();
      const password = stripControlCharacters(rawPassword);

      const email = normalizeAdminEmail(cleanInput);
      const username = cleanInput.includes('@') ? cleanInput.split('@')[0].trim() : cleanInput;

      if (!/^[a-zA-Z0-9._-]{3,40}$/.test(username)) {
        return {
          success: false,
          error: 'Username must be 3–40 characters (letters, numbers, ".", "_", "-").',
        };
      }
      if (password.length < 8 || !/[a-zA-Z]/.test(password) || !/\d/.test(password)) {
        return {
          success: false,
          error: 'Password must be at least 8 characters and include both letters and numbers.',
        };
      }
      if (username.toLowerCase() === 'admin') {
        return { success: false, error: 'Username "admin" is reserved.' };
      }

      const { data: signUpData, error: signUpError } = await supabase.auth.signUp({
        email,
        password,
        options: {
          data: {
            username,
          },
        },
      });

      if (signUpError) {
        return { success: false, error: signUpError.message };
      }

      // Sign out immediately so unapproved registrants do not hold an active session
      if (signUpData.session) {
        await supabase.auth.signOut();
      }

      // Record pending approval entry without any password
      try {
        const { data: existingRow } = await supabase
          .from('club_content')
          .select('value')
          .eq('key', 'admin_users_list')
          .maybeSingle();

        const list: RegisteredAdmin[] = Array.isArray(existingRow?.value)
          ? existingRow.value.map((entry: RegisteredAdmin & { password?: string }) => {
              const { password: _omitted, ...safeEntry } = entry;
              return safeEntry;
            })
          : [];

        if (!list.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
          const newAdmin: RegisteredAdmin = {
            username,
            email,
            status: 'pending',
            role: 'lead_admin',
            registeredAt: new Date().toISOString(),
          };
          await supabase.from('club_content').upsert(
            {
              key: 'admin_users_list',
              value: [...list, newAdmin],
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'key' }
          );
        }
      } catch {
        // If RLS restricts anonymous writes to club_content, Head Admin can still assign role in Supabase Auth.
      }

      return {
        success: true,
        message:
          'Admin registration submitted! Please wait for Head Administrator approval before signing in.',
      };
    },
    []
  );

  // Logout handler
  const logout = useCallback(async () => {
    clearLegacyInsecureStorage();
    setCurrentUser(null);
    setIsAuthenticated(false);
    if (isSupabaseConfigured) {
      try {
        await supabase.auth.signOut();
      } catch {
        // ignore
      }
    }
  }, []);

  return {
    currentUser,
    isAuthenticated,
    setIsAuthenticated,
    isLoading,
    lockoutTimer,
    login,
    registerAdmin,
    refreshAuth,
    logout,
  };
}
