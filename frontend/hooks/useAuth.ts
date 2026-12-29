"use client";

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/auth-store";
import { useLoginMutation } from "@/lib/api-client/mutations/auth.mutations";
import { getErrorMessage } from "@/lib/api-client/client";
import { authApi } from "@/lib/api-client/endpoints/auth.api";
import { attendanceApi } from "@/lib/api-client/endpoints/attendance.api";
import type { LoginPayload, LoginResult } from "@/lib/api-client/types/auth.types";
import { hasShift } from "@/lib/attendance";
import { clearDemoToken } from "@/lib/demo";
import { isAiAdoptionUser } from "@/lib/workspace";

/** Begins a session with nothing left over from the previous one: cached data is keyed by endpoint, not by user, so without the clear the last user's (or the other side's) data would show. */
export function startSession(queryClient: QueryClient, result: LoginResult) {
  queryClient.clear();
  useAuthStore.getState().setSession(result.accessToken, result.user);
}

export function useAuth() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const token = useAuthStore((s) => s.token);
  const clearSession = useAuthStore((s) => s.logout);

  const loginMutation = useLoginMutation();

  const login = useCallback(
    (payload: LoginPayload) => {
      loginMutation.mutate(payload, {
        onSuccess: (result) => {
          startSession(queryClient, result);
          router.push("/dashboard");
        },
      });
    },
    [loginMutation, router, queryClient],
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
    const leaving = useAuthStore.getState().user;
    if (hasShift(leaving?.role) && !isAiAdoptionUser(leaving)) {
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
