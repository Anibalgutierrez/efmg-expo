import {
  useState,
} from 'react';

import {
  View,
} from 'react-native';

import Screen
from '../components/ui/Screen';

import Container
from '../components/ui/Container';

import AppButton
from '../components/ui/AppButton';

import AppText
from '../components/ui/AppText';

import {
  SPACING,
} from '../theme';

import {
  isIsolatedFamilyTestSignInEnabled,
  signInWithIsolatedFamilyTestAccount,
  signInWithGoogle,
} from '../services/auth/google-auth.service';

import type {
  IsolatedFamilyTestAccount,
} from '../services/auth/google-auth.service';

import {
  useUserStore,
} from '../store/useUserStore';

export default function LoginScreen() {

  const setLoading =
    useUserStore(
      (state) => state.setLoading
    );

  const [testSignInError, setTestSignInError] = useState<string | null>(null);
  const isolatedTestSignInEnabled = isIsolatedFamilyTestSignInEnabled();

  async function handleGoogleLogin() {

    try {

      setLoading(true);

      const firebaseUser =
        await signInWithGoogle();

      if (!firebaseUser) {

        setLoading(false);

        return;
      }

      // The root auth listener creates/loads the profile and redirects after
      // the profile snapshot updates Zustand.

    } catch (error) {

      setLoading(false);

      console.log(
        'Google login error:',
        error
      );
    }
  }

  async function handleIsolatedTestSignIn(account: IsolatedFamilyTestAccount) {
    setTestSignInError(null);
    setLoading(true);

    try {
      await signInWithIsolatedFamilyTestAccount(account);
    } catch (error) {
      setLoading(false);
      setTestSignInError(
        error instanceof Error
          ? error.message
          : 'No se pudo iniciar sesión con la cuenta de prueba.',
      );
    }
  }

  return (
    <Screen>

      <Container>

        <View
          style={{
            flex: 1,

            justifyContent:
              'center',

            alignItems:
              'center',
          }}
        >

          <AppText
            style={{
              fontSize: 32,

              fontWeight:
                'bold',

              marginBottom:
                SPACING.xl,
            }}
          >
            EFMG Social
          </AppText>

          {isolatedTestSignInEnabled ? (
            <View style={{ width: '100%', gap: SPACING.md }}>
              <AppText style={{ textAlign: 'center' }}>
                Acceso local de pruebas
              </AppText>
              <AppButton
                title="Entrar como administrador (prueba)"
                onPress={() => void handleIsolatedTestSignIn('admin')}
              />
              <AppButton
                title="Entrar como usuario familiar (prueba)"
                onPress={() => void handleIsolatedTestSignIn('user')}
              />
              {testSignInError && (
                <AppText>{testSignInError}</AppText>
              )}
            </View>
          ) : (
            <AppButton
              title="Continuar con Google"
              onPress={handleGoogleLogin}
            />
          )}

        </View>

      </Container>

    </Screen>
  );
}
