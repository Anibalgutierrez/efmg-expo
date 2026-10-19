import {
  Stack,
  Redirect,
  useGlobalSearchParams,
  usePathname,
  type Href,
} from 'expo-router';

import { Platform } from 'react-native';

import {
  useEffect,
} from 'react';

import * as SplashScreen
from 'expo-splash-screen';

import LoaderFullScreen
from '@/components/ui/LoaderFullScreen';

import {
  useUserStore,
} from '../store/useUserStore';

import {
  initAuthListener,
} from '../services/auth/auth-listener.service';

import {
  TabBarProvider,
} from '../context/TabBarContext';

const DEFAULT_AUTHENTICATED_PATH = "/(tabs)";

function getSafeReturnTo(value: string | string[] | undefined): string {
  const candidate = Array.isArray(value) ? value[0] : value;

  if (!candidate || !candidate.startsWith("/") || candidate.startsWith("//")) {
    return DEFAULT_AUTHENTICATED_PATH;
  }

  try {
    const target = new URL(candidate, "https://efmg.invalid");

    if (target.origin !== "https://efmg.invalid" || target.pathname === "/login") {
      return DEFAULT_AUTHENTICATED_PATH;
    }

    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return DEFAULT_AUTHENTICATED_PATH;
  }
}

function getCurrentDestination(pathname: string): string {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    return pathname;
  }

  return `${window.location.pathname}${window.location.search}${window.location.hash}` || pathname;
}
// =========================
// KEEP SPLASH
// =========================
SplashScreen.preventAutoHideAsync();

export default function RootLayout() {

  const user =
    useUserStore(
      (state) => state.user
    );

  const loading =
    useUserStore(
      (state) => state.loading
    );

  const pathname =
    usePathname();

  const { returnTo } = useGlobalSearchParams<{ returnTo?: string | string[] }>();

  // =========================
  // INIT AUTH
  // =========================
  useEffect(() => {

    return initAuthListener();

  }, []);

  // =========================
  // HIDE SPLASH
  // =========================
  useEffect(() => {

    if (!loading) {

      SplashScreen.hideAsync();
    }

  }, [loading]);

  // =========================
  // GLOBAL LOADING
  // =========================
  if (loading) {

    return (
      <LoaderFullScreen />
    );
  }

  const isAuthRoute =
    pathname === '/login';

  // =========================
  // REDIRECT TO LOGIN
  // =========================
  if (
    !user &&
    !isAuthRoute
  ) {
    const destination = getCurrentDestination(pathname);

    return (
      <Redirect
        href={`/login?returnTo=${encodeURIComponent(destination)}` as Href}
      />
    );
  }

  // =========================
  // REDIRECT TO APP
  // =========================
  if (
    user &&
    isAuthRoute
  ) {
    const destination = getSafeReturnTo(returnTo);

    return (
      <Redirect
        href={destination as Href}
      />
    );
  }

  // =========================

  return (

    <TabBarProvider>

      <Stack
        screenOptions={{
          headerShown: false,
        }}
      />

    </TabBarProvider>
  );
}
