import { useEffect, useRef, useState } from 'react';
import { ScrollView, TextInput, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import Head from 'expo-router/head';

import AppButton from '../components/ui/AppButton';
import AppText from '../components/ui/AppText';
import Card from '../components/ui/Card';
import Header from '../components/ui/Header';
import Screen from '../components/ui/Screen';
import { acceptGuardianAccountLink } from '../features/families/services/guardians.service';
import {
  captureWebGuardianInvitationFragment,
  getGuardianInvitationErrorMessage,
  subscribeToGuardianInvitationCaptures,
  takeGuardianInvitationCapture,
  type GuardianInvitationCapture,
} from '../features/families/utils/guardian-invitation-security';
import {
  isIsolatedFamilyTestSignInEnabled,
  signInWithGoogle,
  signInWithIsolatedGuardianInvitationIdentity,
} from '../services/auth/google-auth.service';
import { SPACING } from '../theme';

export default function GuardianInvitationScreen() {
  const router = useRouter();
  const { operationId } = useLocalSearchParams<{
    operationId?: string;
  }>();
  const [invitation, setInvitation] = useState<GuardianInvitationCapture | null>(null);
  const invitationRef = useRef<GuardianInvitationCapture | null>(null);
  const latestCaptureIdRef = useRef<string | null>(null);
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [testEmail, setTestEmail] = useState('');
  const isolatedEmulatorMode = isIsolatedFamilyTestSignInEnabled();
  const localHostBlocked = typeof window !== 'undefined'
    && ['localhost', '127.0.0.1'].includes(window.location.hostname)
    && !isolatedEmulatorMode;

  useEffect(() => {
    const applyCapture = (
      capture: GuardianInvitationCapture | null,
      latestCaptureId: string | null = capture?.captureId ?? null,
    ) => {
      const matchingCapture = capture?.operationId === operationId ? capture : null;
      latestCaptureIdRef.current = latestCaptureId;
      invitationRef.current = matchingCapture;
      setInvitation(matchingCapture);
      setError(null);
      setAccepted(false);
    };
    if (typeof window !== 'undefined') {
      // Capture an already-present fragment before subscribing. This covers
      // same-document Expo Router navigation where hashchange may have fired
      // before this screen mounted, without double-consuming the initial pair.
      captureWebGuardianInvitationFragment();
    }
    const unsubscribe = subscribeToGuardianInvitationCaptures((newCapture) => {
      const matchingCapture = newCapture?.operationId === operationId
        ? takeGuardianInvitationCapture(operationId)
        : null;
      applyCapture(matchingCapture, newCapture?.captureId ?? null);
    });
    if (typeof window !== 'undefined') {
      const captureWebLink = () => captureWebGuardianInvitationFragment();
      window.addEventListener('hashchange', captureWebLink);
      applyCapture(takeGuardianInvitationCapture(operationId));
      return () => {
        window.removeEventListener('hashchange', captureWebLink);
        unsubscribe();
      };
    }
    applyCapture(takeGuardianInvitationCapture(operationId));
    return unsubscribe;
  }, [operationId]);

  async function handleAccept() {
    if (submittingRef.current || accepted) return;
    const consumedCapture = invitationRef.current;
    if (!consumedCapture) return;
    submittingRef.current = true;
    invitationRef.current = null;
    setInvitation(null);
    setSubmitting(true);
    setError(null);
    try {
      if (isolatedEmulatorMode) {
        await signInWithIsolatedGuardianInvitationIdentity(testEmail);
      } else {
        await signInWithGoogle();
      }
      await acceptGuardianAccountLink(consumedCapture.operationId, consumedCapture.token);
      if (latestCaptureIdRef.current === consumedCapture.captureId) setAccepted(true);
    } catch (acceptError) {
      setError(`${getGuardianInvitationErrorMessage(acceptError)} Abrí nuevamente el enlace recibido por correo para iniciar otro intento.`);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <>
      <Head>
        <meta name="referrer" content="no-referrer" />
      </Head>
      <Screen>
        <Header title="Vincular cuenta familiar" />
        <ScrollView
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: 'center',
            padding: SPACING.md,
            gap: SPACING.md,
          }}
        >
          {accepted ? (
            <Card>
              <View style={{ gap: SPACING.md }}>
                <AppText style={{ fontSize: 20, fontWeight: '700' }}>
                  La cuenta Google quedó vinculada al perfil familiar.
                </AppText>
                <AppButton
                  title="Ir a Mi familia"
                  onPress={() => router.replace('/my-family')}
                />
              </View>
            </Card>
          ) : (
            <Card>
              <View style={{ gap: SPACING.md }}>
                <AppText style={{ fontSize: 20, fontWeight: '700' }}>
                  Invitación para responsables
                </AppText>
                <AppText>
                  Continuá con la cuenta Google cuyo email fue confirmado por administración. El servidor verificará la identidad y aplicará el vínculo; no elijas ni ingreses IDs de perfil o familia.
                </AppText>
                {localHostBlocked ? (
                  <AppText style={{ color: '#b00020' }}>
                    La aceptación local está bloqueada porque Auth y Functions no están conectados al proyecto aislado esperado.
                  </AppText>
                ) : null}
                {isolatedEmulatorMode ? (
                  <>
                    <AppText>Prueba local: ingresá el correo nuevo confirmado en el perfil del responsable.</AppText>
                    <TextInput
                      accessibilityLabel="Correo del responsable de prueba"
                      autoCapitalize="none"
                      autoComplete="email"
                      keyboardType="email-address"
                      onChangeText={setTestEmail}
                      placeholder="responsable.prueba@efmg.test"
                      value={testEmail}
                      style={{ borderWidth: 1, borderRadius: 8, padding: 12, color: '#111' }}
                    />
                  </>
                ) : null}
                {!invitation ? (
                  <AppText>El enlace de invitación está incompleto. Abrí el enlace original o pedí uno nuevo.</AppText>
                ) : null}
                {error ? <AppText style={{ color: '#b00020' }}>{error}</AppText> : null}
                <AppButton
                  title={isolatedEmulatorMode ? 'Usar identidad del emulador y aceptar' : 'Continuar con Google y aceptar'}
                  onPress={() => void handleAccept()}
                  loading={submitting}
                  disabled={!invitation || submitting || localHostBlocked || (isolatedEmulatorMode && !testEmail.trim())}
                />
              </View>
            </Card>
          )}
        </ScrollView>
      </Screen>
    </>
  );
}
