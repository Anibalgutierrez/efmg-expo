import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, TextInput, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';

import AppButton from '../../../components/ui/AppButton';
import AppText from '../../../components/ui/AppText';
import Card from '../../../components/ui/Card';
import Header from '../../../components/ui/Header';
import Input from '../../../components/ui/Input';
import Screen from '../../../components/ui/Screen';
import useTheme from '../../../hooks/useTheme';
import {
  cancelGuardianAccountLinkOperation,
  createGuardianAccountLinkIdempotencyKey,
  getGuardianAccountLinkState,
  getGuardianProfile,
  revokeGuardianAccount,
  startManualGuardianAccountLink,
  updateGuardianProfile,
} from '../../../features/families/services/guardians.service';
import { rewriteGuardianInvitationUrlForLocalEmulator } from '../../../features/families/utils/guardian-invitation-security';
import { isIsolatedFamilyTestSignInEnabled } from '../../../services/auth/google-auth.service';
import { getFamilyErrorMessage } from '../../../features/families/utils/family-error';
import type { Guardian } from '../../../features/families/types/guardian.types';
import type { GuardianAccountLinkState } from '../../../features/families/services/guardians.service';
import { SPACING } from '../../../theme';

export default function GuardianAccountScreen() {
  const router = useRouter();
  const { guardianId, familyId } = useLocalSearchParams<{
    guardianId: string;
    familyId?: string;
  }>();
  const { COLORS } = useTheme();
  const [guardian, setGuardian] = useState<Guardian | null>(null);
  const [accountState, setAccountState] = useState<GuardianAccountLinkState | null>(null);
  const [emailDraft, setEmailDraft] = useState('');
  const [confirmEmailAcknowledged, setConfirmEmailAcknowledged] = useState(false);
  const [loading, setLoading] = useState(true);
  const [savingAction, setSavingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [manualInvitationUrl, setManualInvitationUrl] = useState<string | null>(null);
  const [clipboardFailed, setClipboardFailed] = useState(false);
  const manualInvitationInputRef = useRef<TextInput>(null);
  const focusedRef = useRef(false);
  const focusGenerationRef = useRef(0);
  const manualInvitationUrlRef = useRef<string | null>(null);
  const [invitationKey, setInvitationKey] = useState(createGuardianAccountLinkIdempotencyKey);
  const [revocationKey, setRevocationKey] = useState(createGuardianAccountLinkIdempotencyKey);

  const isFocusCurrent = useCallback((generation: number) => (
    focusedRef.current && focusGenerationRef.current === generation
  ), []);

  const loadData = useCallback(async (generation = focusGenerationRef.current) => {
    if (!isFocusCurrent(generation)) return;
    setLoading(true);
    setError(null);
    try {
      const [profile, state] = await Promise.all([
        getGuardianProfile(guardianId),
        getGuardianAccountLinkState(guardianId),
      ]);
      if (!isFocusCurrent(generation)) return;
      if (!profile) {
        setGuardian(null);
        setAccountState(null);
        setError('No se encontró el perfil del responsable.');
        return;
      }
      setGuardian(profile);
      setAccountState(state);
      setEmailDraft(profile.email ?? '');
      setConfirmEmailAcknowledged(false);
    } catch (loadError) {
      if (isFocusCurrent(generation)) setError(getFamilyErrorMessage(loadError));
    } finally {
      if (isFocusCurrent(generation)) setLoading(false);
    }
  }, [guardianId, isFocusCurrent]);

  useFocusEffect(
    useCallback(() => {
      focusedRef.current = true;
      const generation = ++focusGenerationRef.current;
      void loadData(generation);
      return () => {
        focusedRef.current = false;
        focusGenerationRef.current += 1;
        manualInvitationUrlRef.current = null;
        setManualInvitationUrl(null);
        setClipboardFailed(false);
        setSavingAction(null);
      };
    }, [loadData]),
  );

  async function handleSaveEmail() {
    if (!guardian || savingAction) return;
    const generation = focusGenerationRef.current;
    setSavingAction('email');
    manualInvitationUrlRef.current = null;
    setManualInvitationUrl(null);
    setClipboardFailed(false);
    setError(null);
    setSuccess(null);
    try {
      await updateGuardianProfile(guardian.id, {
        email: emailDraft.trim() || null,
      });
      if (!isFocusCurrent(generation)) return;
      setSuccess('Email de contacto actualizado. Debe confirmarse explícitamente antes de invitar.');
      await loadData(generation);
    } catch (saveError) {
      if (isFocusCurrent(generation)) setError(getFamilyErrorMessage(saveError));
    } finally {
      if (isFocusCurrent(generation)) setSavingAction(null);
    }
  }

  async function handleConfirmEmail() {
    if (!guardian || savingAction) return;
    const generation = focusGenerationRef.current;
    setSavingAction('confirm');
    setError(null);
    setSuccess(null);
    try {
      await updateGuardianProfile(guardian.id, { confirmEmail: true });
      if (!isFocusCurrent(generation)) return;
      setSuccess('Email confirmado administrativamente.');
      setConfirmEmailAcknowledged(false);
      await loadData(generation);
    } catch (confirmError) {
      if (isFocusCurrent(generation)) setError(getFamilyErrorMessage(confirmError));
    } finally {
      if (isFocusCurrent(generation)) setSavingAction(null);
    }
  }

  async function handleStartInvitation() {
    if (!guardian || savingAction) return;
    const generation = focusGenerationRef.current;
    setSavingAction('invite');
    setError(null);
    setSuccess(null);
    manualInvitationUrlRef.current = null;
    setManualInvitationUrl(null);
    setClipboardFailed(false);
    try {
      const response = await startManualGuardianAccountLink(guardian.id, invitationKey);
      if (!isFocusCurrent(generation)) return;
      if (response.operation.status !== 'pending' || !response.invitationUrl) {
        setInvitationKey(createGuardianAccountLinkIdempotencyKey());
        await loadData(generation);
        if (!isFocusCurrent(generation)) return;
        setError('No se recibió un enlace nuevo. Si la invitación quedó pendiente, cancelala y generá otra.');
        return;
      }
      setInvitationKey(createGuardianAccountLinkIdempotencyKey());
      const invitationUrl = isIsolatedFamilyTestSignInEnabled()
        ? rewriteGuardianInvitationUrlForLocalEmulator(response.invitationUrl)
        : response.invitationUrl;
      manualInvitationUrlRef.current = invitationUrl;
      setManualInvitationUrl(invitationUrl);
      setSuccess('Enlace generado. Copialo y envialo desde Gmail a la dirección registrada.');
      await loadData(generation);
    } catch (inviteError) {
      if (isFocusCurrent(generation)) setError(getFamilyErrorMessage(inviteError));
    } finally {
      if (isFocusCurrent(generation)) setSavingAction(null);
    }
  }

  async function handleCopyManualInvitation() {
    const generation = focusGenerationRef.current;
    const invitationUrl = manualInvitationUrlRef.current;
    if (!isFocusCurrent(generation) || !invitationUrl) return;
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable.');
      }
      await navigator.clipboard.writeText(invitationUrl);
      if (!isFocusCurrent(generation)) return;
      setClipboardFailed(false);
      setSuccess('Enlace copiado. Pegalo en un correo de Gmail dirigido al responsable.');
    } catch {
      if (!isFocusCurrent(generation)) return;
      setClipboardFailed(true);
      setSuccess(null);
    }
  }

  async function handleCancelInvitation() {
    if (!accountState?.invitation || savingAction) return;
    const generation = focusGenerationRef.current;
    setSavingAction('cancel');
    manualInvitationUrlRef.current = null;
    setManualInvitationUrl(null);
    setClipboardFailed(false);
    setError(null);
    setSuccess(null);
    try {
      const operation = await cancelGuardianAccountLinkOperation(
        accountState.invitation.operationId,
      );
      if (!isFocusCurrent(generation)) return;
      setSuccess(operation.status === 'expired'
        ? 'La invitación vencida fue cerrada.'
        : 'Invitación cancelada.');
      await loadData(generation);
    } catch (cancelError) {
      if (isFocusCurrent(generation)) setError(getFamilyErrorMessage(cancelError));
    } finally {
      if (isFocusCurrent(generation)) setSavingAction(null);
    }
  }

  async function handleRevokeAccount() {
    if (!guardian || !accountState?.account || savingAction) return;
    const generation = focusGenerationRef.current;
    setSavingAction('revoke');
    setError(null);
    setSuccess(null);
    try {
      await revokeGuardianAccount(
        guardian.id,
        accountState.account.uid,
        accountState.account.lastOperationId,
        revocationKey,
      );
      if (!isFocusCurrent(generation)) return;
      setRevocationKey(createGuardianAccountLinkIdempotencyKey());
      setSuccess('Cuenta revocada. Su acceso familiar quedó deshabilitado.');
      await loadData(generation);
    } catch (revokeError) {
      if (isFocusCurrent(generation)) setError(getFamilyErrorMessage(revokeError));
    } finally {
      if (isFocusCurrent(generation)) setSavingAction(null);
    }
  }

  const isEmailConfirmed = Boolean(guardian?.emailConfirmedByAdminAt);
  const profileEmail = guardian?.email?.trim().toLowerCase();
  const emailDraftMatchesProfile = Boolean(profileEmail)
    && emailDraft.trim().toLowerCase() === profileEmail;
  const canStartInvitation = guardian?.status === 'active'
    && isEmailConfirmed
    && emailDraftMatchesProfile
    && !accountState?.account
    && !accountState?.invitation;

  return (
    <Screen>
      <Header
        title="Cuenta del responsable"
        onBack={() => {
          if (router.canGoBack()) router.back();
          else if (familyId) router.replace(`/admin/families/${encodeURIComponent(familyId)}/guardians`);
          else router.replace('/admin/guardians');
        }}
      />
      <ScrollView
        contentContainerStyle={{
          padding: SPACING.md,
          paddingBottom: SPACING.xxl,
          gap: SPACING.md,
        }}
      >
        {loading ? <ActivityIndicator color={COLORS.primary} /> : null}
        {!loading && guardian ? (
          <>
            <Card>
              <View style={{ gap: SPACING.sm }}>
                <AppText style={{ fontSize: 20, fontWeight: '700' }}>
                  {[guardian.firstName, guardian.lastName].filter(Boolean).join(' ') || 'Responsable sin nombre'}
                </AppText>
                <AppText>ID del perfil: {guardian.id}</AppText>
                <AppText>Teléfono: {guardian.phone ?? 'No registrado'}</AppText>
                <AppText>
                  Estado del perfil: {guardian.status === 'active' ? 'Activo' : 'Inactivo'}
                </AppText>
                <AppText>
                  Email confirmado: {isEmailConfirmed ? 'Sí' : 'No'}
                  {guardian.emailConfirmedByAdminAt
                    ? ` · ${guardian.emailConfirmedByAdminAt.toDate().toLocaleString()}`
                    : ''}
                </AppText>
              </View>
            </Card>

            <Card>
              <View style={{ gap: SPACING.md }}>
                <AppText style={{ fontWeight: '700' }}>Email de contacto</AppText>
                <Input
                  label="Email"
                  placeholder="responsable@example.com"
                  value={emailDraft}
                  onChangeText={(value) => {
                    setEmailDraft(value);
                    setConfirmEmailAcknowledged(false);
                  }}
                />
                <AppText>
                  El email de contacto no es la identidad vinculada. Cambiarlo no transfiere ni revoca una cuenta existente.
                </AppText>
                <AppButton
                  title="Guardar email de contacto"
                  onPress={() => void handleSaveEmail()}
                  loading={savingAction === 'email'}
                  disabled={
                    Boolean(savingAction)
                    || emailDraft.trim().toLowerCase() === (guardian.email ?? '').trim().toLowerCase()
                  }
                />
                {!isEmailConfirmed && guardian.email ? (
                  <>
                    <Pressable
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: confirmEmailAcknowledged }}
                      onPress={() => setConfirmEmailAcknowledged((value) => !value)}
                      style={{ flexDirection: 'row', alignItems: 'center', gap: SPACING.sm }}
                    >
                      <View
                        style={{
                          width: 22,
                          height: 22,
                          borderWidth: 1,
                          borderColor: COLORS.border,
                          backgroundColor: confirmEmailAcknowledged ? COLORS.primary : COLORS.surface,
                          justifyContent: 'center',
                          alignItems: 'center',
                        }}
                      >
                        {confirmEmailAcknowledged ? (
                          <AppText style={{ color: COLORS.buttonText }}>✓</AppText>
                        ) : null}
                      </View>
                      <AppText>Confirmo que verifiqué este email con el responsable.</AppText>
                    </Pressable>
                    <AppButton
                      title="Confirmar email"
                      onPress={() => void handleConfirmEmail()}
                      loading={savingAction === 'confirm'}
                      disabled={
                        Boolean(savingAction)
                        || !confirmEmailAcknowledged
                        || !emailDraftMatchesProfile
                      }
                    />
                  </>
                ) : null}
              </View>
            </Card>

            <Card>
              <View style={{ gap: SPACING.md }}>
                <AppText style={{ fontWeight: '700' }}>Vinculación Google</AppText>
                {!accountState ? (
                  <AppText>No se pudo consultar el estado de la cuenta.</AppText>
                ) : accountState.account ? (
                  <>
                    <AppText>Estado: cuenta vinculada y activa.</AppText>
                    <AppText>UID vinculado: {accountState.account.uid}</AppText>
                    <AppButton
                      title="Revocar cuenta vinculada"
                      onPress={() => void handleRevokeAccount()}
                      loading={savingAction === 'revoke'}
                      disabled={Boolean(savingAction)}
                    />
                  </>
                ) : accountState.invitation ? (
                  <>
                    <AppText>
                      Invitación {accountState.invitation.status === 'expired' ? 'vencida' : 'pendiente'}.
                    </AppText>
                    <AppText>
                      Vence: {new Date(accountState.invitation.expiresAtMillis).toLocaleString()}
                    </AppText>
                    <AppButton
                      title={accountState.invitation.status === 'expired'
                        ? 'Cerrar invitación vencida'
                        : 'Cancelar invitación'}
                      onPress={() => void handleCancelInvitation()}
                      loading={savingAction === 'cancel'}
                      disabled={Boolean(savingAction)}
                    />
                  </>
                ) : (
                  <>
                    <AppText>Estado: sin cuenta vinculada ni invitación pendiente.</AppText>
                    <AppButton
                      title="Generar invitación"
                      onPress={() => void handleStartInvitation()}
                      loading={savingAction === 'invite'}
                      disabled={Boolean(savingAction) || !canStartInvitation}
                    />
                    {!isEmailConfirmed ? (
                      <AppText>Confirmá explícitamente el email antes de invitar.</AppText>
                    ) : null}
                    {guardian.status !== 'active' ? (
                      <AppText>El perfil debe estar activo para iniciar una invitación.</AppText>
                    ) : null}
                    {guardian.email && !accountState.account && !accountState.invitation ? null : (
                      !guardian.email
                        ? <AppText>Registrá un email de contacto antes de invitar.</AppText>
                        : null
                    )}
                  </>
                )}
                {manualInvitationUrl ? (
                  <View style={{ gap: SPACING.sm }}>
                    <AppText>
                      Enviá este enlace desde Gmail a {guardian.email}. El enlace se mantiene solo mientras esta pantalla está abierta.
                    </AppText>
                    <TextInput
                      ref={manualInvitationInputRef}
                      value={manualInvitationUrl}
                      editable={false}
                      selectTextOnFocus
                      accessibilityLabel="Enlace de invitación para copiar manualmente"
                      style={{
                        color: COLORS.text,
                        backgroundColor: COLORS.surface,
                        borderColor: COLORS.border,
                        borderWidth: 1,
                        borderRadius: 8,
                        padding: SPACING.md,
                      }}
                    />
                    <AppButton
                      title="Copiar enlace"
                      onPress={() => void handleCopyManualInvitation()}
                      disabled={Boolean(savingAction)}
                    />
                    {clipboardFailed ? (
                      <>
                        <AppText>
                          El navegador no permitió copiarlo. Tocá el enlace para seleccionarlo y copialo manualmente.
                        </AppText>
                        <AppButton
                          title="Seleccionar enlace"
                          onPress={() => manualInvitationInputRef.current?.focus()}
                        />
                      </>
                    ) : null}
                  </View>
                ) : null}
              </View>
            </Card>
          </>
        ) : null}
        {error ? <AppText style={{ color: COLORS.danger }}>{error}</AppText> : null}
        {success ? <AppText style={{ color: COLORS.success }}>{success}</AppText> : null}
        {!loading && error ? (
          <AppButton title="Reintentar" onPress={() => void loadData()} />
        ) : null}
      </ScrollView>
    </Screen>
  );
}
