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
import {
  buildCurrentDestination,
  buildLoginRedirectHref,
  isGuardianInvitationPath,
  resolveSafeReturnTo,
  shouldRedirectUnauthenticatedToLogin,
} from '../features/families/utils/guardian-invitation-navigation';

function getCurrentDestination(
  pathname: string,
  searchParams: Record<string, string | string[]>,
): string {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    const query = new URLSearchParams();
    Object.entries(searchParams).forEach(([key, value]) => {
      if (key === 'returnTo') return;
      if (Array.isArray(value)) {
        value.forEach((item) => query.append(key, item));
      } else {
        query.set(key, value);
      }
    });
    const search = query.toString();
    return buildCurrentDestination(pathname, search ? `?${search}` : '', '');
  }

  return buildCurrentDestination(
    window.location.pathname,
    window.location.search,
    window.location.hash,
  );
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

  const isAuthRoute =
    pathname === '/login';
  const isGuardianInvitationRoute =
    isGuardianInvitationPath(pathname);

  const searchParams = useGlobalSearchParams<Record<string, string | string[]>>();
  const { returnTo } = searchParams;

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
  if (loading && !isGuardianInvitationRoute) {

    return (
      <LoaderFullScreen />
    );
  }

  // =========================
  // REDIRECT TO LOGIN
  // =========================
  if (shouldRedirectUnauthenticatedToLogin(Boolean(user), pathname)) {
    const destination = getCurrentDestination(pathname, searchParams);

    return (
      <Redirect
        href={buildLoginRedirectHref(destination) as Href}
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
    const loginFragment = Platform.OS === 'web' && typeof window !== 'undefined'
      ? window.location.hash
      : '';
    const destination = resolveSafeReturnTo(returnTo, loginFragment);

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
