"use client";

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/auth-store";
import { useLoginMutation } from "@/lib/api-client/mutations/auth.mutations";
import { getErrorMessage } from "@/lib/api-client/client";
import { authApi } from "@/lib/api-client/endpoints/auth.api";
import { attendanceApi } from "@/lib/api-client/endpoints/attendance.api";
import type { LoginPayload } from "@/lib/api-client/types/auth.types";
import { hasShift } from "@/lib/attendance";
import { clearDemoToken } from "@/lib/demo";

export function useAuth() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const token = useAuthStore((s) => s.token);
  const setSession = useAuthStore((s) => s.setSession);
  const clearSession = useAuthStore((s) => s.logout);

  const loginMutation = useLoginMutation();

  const login = useCallback(
    (payload: LoginPayload) => {
      loginMutation.mutate(payload, {
        onSuccess: (result) => {
          // Drop any cached /me or /dashboard data from a previous session —
          // those queries are keyed by endpoint, not by user, so without this
          // a stale cache entry from the last logged-in user leaks into this one.
          queryClient.clear();
          setSession(result.accessToken, result.user);
          router.push("/dashboard");
        },
      });
    },
    [loginMutation, setSession, router, queryClient],
  );

  const logout = useCallback(async () => {
    // Leaving a DEMO session ends only the demo: nothing real is called, and the demo landing page is where you land.
    if (useAuthStore.getState().user?.demo) {
      clearDemoToken();
      queryClient.clear();
      clearSession();
      router.push("/demo");
      return;
    }
    // Close the user's shift while the token still works. Best effort: a failure must never
    // trap someone in a logged-in state (the server also closes abandoned shifts on its own).
    if (hasShift(useAuthStore.getState().user?.role)) {
      await attendanceApi.end().catch(() => {});
    }
    // Revoke the refresh cookie server-side too, so a copy of it dies with this logout. Best effort, same reasoning as above.
    await authApi.logout().catch(() => {});
    queryClient.clear();
    clearSession();
    router.push("/login");
  }, [clearSession, router, queryClient]);

  return {
    user,
    token,
    isAuthenticated: Boolean(token),
    login,
    logout,
    isLoggingIn: loginMutation.isPending,
    loginError: loginMutation.error ? getErrorMessage(loginMutation.error, "Invalid username or password.") : null,
  };
}
