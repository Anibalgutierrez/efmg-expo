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
  signInWithGoogle,
} from '../services/auth/google-auth.service';

import {
  useUserStore,
} from '../store/useUserStore';

export default function LoginScreen() {

  const setLoading =
    useUserStore(
      (state) => state.setLoading
    );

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

          <AppButton
            title=
              "Continuar con Google"

            onPress={
              handleGoogleLogin
            }
          />

        </View>

      </Container>

    </Screen>
  );
}
