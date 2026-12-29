import { useCallback, useState } from 'react';
import { ActivityIndicator, ScrollView, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';

import AppButton from '../../../components/ui/AppButton';
import AppText from '../../../components/ui/AppText';
import Card from '../../../components/ui/Card';
import Header from '../../../components/ui/Header';
import Input from '../../../components/ui/Input';
import Screen from '../../../components/ui/Screen';
import useTheme from '../../../hooks/useTheme';
import {
  createFamilyGuardianLink,
  createFamilyGuardianLinkIdempotencyKey,
  createGuardianProfile,
  createGuardianProfileIdempotencyKey,
  listGuardianProfiles,
} from '../../../features/families/services/guardians.service';
import { getFamilyErrorMessage } from '../../../features/families/utils/family-error';
import { normalizeGuardianIdentity } from '../../../features/families/utils/guardian-identity';
import type { Guardian } from '../../../features/families/types/guardian.types';
import { SPACING } from '../../../theme';

function validateGuardianInput(
  firstName: string,
  lastName: string,
  phone: string,
  email: string,
): string | null {
  if (!firstName.trim() || firstName.trim().length > 100) {
    return 'El nombre es obligatorio y debe tener hasta 100 caracteres.';
  }
  if (!lastName.trim() || lastName.trim().length > 100) {
    return 'El apellido es obligatorio y debe tener hasta 100 caracteres.';
  }

  const cleanPhone = phone.trim();
  const phoneDigits = cleanPhone.replace(/\D/g, '');
  if (
    cleanPhone.length < 7
    || cleanPhone.length > 30
    || !/^\+?[\d\s().-]+$/.test(cleanPhone)
    || phoneDigits.length < 7
    || phoneDigits.length > 15
  ) {
    return 'Ingresá un teléfono válido con entre 7 y 15 dígitos.';
  }

  const cleanEmail = email.trim();
  if (
    cleanEmail
    && (
      cleanEmail.length > 254
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)
    )
  ) {
    return 'Ingresá un email válido de hasta 254 caracteres.';
  }
  return null;
}

export default function NewGuardianScreen() {
  const router = useRouter();
  const { familyId } = useLocalSearchParams<{ familyId?: string }>();
  const { COLORS } = useTheme();
  const [guardians, setGuardians] = useState<Guardian[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingError, setLoadingError] = useState<string | null>(null);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [relationship, setRelationship] = useState('');
  const [matches, setMatches] = useState<Guardian[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [createdGuardianId, setCreatedGuardianId] = useState<string | null>(null);
  const [profileCreationKey, setProfileCreationKey] = useState(
    createGuardianProfileIdempotencyKey,
  );
  const [familyLinkCreationKey, setFamilyLinkCreationKey] = useState(
    createFamilyGuardianLinkIdempotencyKey,
  );

  const loadGuardians = useCallback(async () => {
    setLoading(true);
    setLoadingError(null);
    try {
      setGuardians(await listGuardianProfiles());
    } catch (loadError) {
      setLoadingError(getFamilyErrorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadGuardians();
    }, [loadGuardians]),
  );

  function findPossibleMatches(): Guardian[] {
    const normalizedInput = normalizeGuardianIdentity({ phone, email });
    return guardians.filter((guardian) => {
      const normalizedExisting = normalizeGuardianIdentity({
        phone: guardian.phone ?? '',
        email: guardian.email,
      });
      return (
        (
          normalizedInput.phone.length > 0
          && normalizedInput.phone === normalizedExisting.phone
        )
        || Boolean(
          normalizedInput.email
          && normalizedExisting.email
          && normalizedInput.email === normalizedExisting.email,
        )
      );
    });
  }

  async function saveGuardian(allowPotentialDuplicates = false) {
    setSaving(true);
    setError(null);
    try {
      const guardianId = createdGuardianId ?? await createGuardianProfile({
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        phone: phone.trim(),
        ...(email.trim() ? { email: email.trim() } : {}),
        allowPotentialDuplicates,
      }, profileCreationKey);
      setCreatedGuardianId(guardianId);
      if (familyId) {
        await createFamilyGuardianLink({
          familyId,
          guardianId,
          relationship: relationship.trim(),
        }, familyLinkCreationKey);
        router.replace(
          `/admin/guardians/${encodeURIComponent(guardianId)}?familyId=${encodeURIComponent(familyId)}`,
        );
      } else {
        router.replace(`/admin/guardians/${encodeURIComponent(guardianId)}`);
      }
    } catch (saveError) {
      const callableError = saveError as {
        code?: unknown;
        details?: { duplicateGuardianIds?: unknown };
      };
      const duplicateIds = callableError.details?.duplicateGuardianIds;
      if (
        callableError.code === 'functions/already-exists'
        && Array.isArray(duplicateIds)
      ) {
        const duplicateIdSet = new Set(duplicateIds.filter(
          (id): id is string => typeof id === 'string',
        ));
        setMatches(guardians.filter((guardian) => duplicateIdSet.has(guardian.id)));
      }
      setError(getFamilyErrorMessage(saveError));
    } finally {
      setSaving(false);
    }
  }

  async function handleSubmit() {
    if (saving) return;
    const validationError = validateGuardianInput(firstName, lastName, phone, email);
    setError(validationError);
    if (validationError) return;
    if (familyId && (!relationship.trim() || relationship.trim().length > 80)) {
      setError('La relación es obligatoria y no puede superar los 80 caracteres.');
      return;
    }

    const possibleMatches = findPossibleMatches();
    if (possibleMatches.length > 0) {
      setMatches(possibleMatches);
      setError(null);
      return;
    }
    await saveGuardian();
  }

  return (
    <Screen>
      <Header
        title={familyId ? 'Registrar y vincular responsable' : 'Registrar responsable'}
        onBack={() => {
          if (router.canGoBack()) router.back();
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
        {!loadingError && !loading ? (
          <>
            <AppText>
              Se creará un perfil administrativo con ID automático. Esto no crea una cuenta de acceso.
            </AppText>
            {createdGuardianId ? (
              <AppText>
                Perfil creado ({createdGuardianId}). Reintentá para completar el vínculo familiar.
              </AppText>
            ) : (
              <>
                <Input label="Nombre *" value={firstName} onChangeText={(value) => {
                  setFirstName(value);
                  setMatches([]);
                  setProfileCreationKey(createGuardianProfileIdempotencyKey());
                }} />
                <Input label="Apellido *" value={lastName} onChangeText={(value) => {
                  setLastName(value);
                  setMatches([]);
                  setProfileCreationKey(createGuardianProfileIdempotencyKey());
                }} />
                <Input label="Teléfono *" value={phone} onChangeText={(value) => {
                  setPhone(value);
                  setMatches([]);
                  setProfileCreationKey(createGuardianProfileIdempotencyKey());
                }} />
                <Input label="Email (opcional)" value={email} onChangeText={(value) => {
                  setEmail(value);
                  setMatches([]);
                  setProfileCreationKey(createGuardianProfileIdempotencyKey());
                }} />
                {familyId ? (
                  <Input
                    label="Relación con la familia *"
                    placeholder="Ej.: madre, padre, tutor"
                    value={relationship}
                    onChangeText={(value) => {
                      setRelationship(value);
                      setFamilyLinkCreationKey(createFamilyGuardianLinkIdempotencyKey());
                    }}
                  />
                ) : null}
              </>
            )}

            {error ? <AppText style={{ color: COLORS.danger }}>{error}</AppText> : null}

            {matches.length > 0 && !createdGuardianId ? (
              <Card>
                <View style={{ gap: SPACING.md }}>
                  <AppText style={{ fontWeight: '700' }}>
                    Posibles coincidencias
                  </AppText>
                  <AppText>
                    Encontramos perfiles con el mismo teléfono o email normalizado. Revisalos antes de decidir. No se fusionarán ni se rechazarán automáticamente.
                  </AppText>
                  {matches.map((match) => (
                    <View key={match.id} style={{ gap: SPACING.sm }}>
                      <AppText style={{ fontWeight: '700' }}>
                        {[match.firstName, match.lastName].filter(Boolean).join(' ') || 'Perfil anterior sin nombre'}
                      </AppText>
                      {match.phone ? <AppText>Teléfono: {match.phone}</AppText> : null}
                      {match.email ? <AppText>Email: {match.email}</AppText> : null}
                      <AppText>
                        Estado: {match.status === 'active'
                          ? 'Activo'
                          : match.status === 'inactive' ? 'Inactivo' : 'Deshabilitado (anterior)'}
                      </AppText>
                      <AppText>ID: {match.id}</AppText>
                    </View>
                  ))}
                  <AppButton
                    title="Registrar de todos modos"
                    onPress={() => void saveGuardian(true)}
                    loading={saving}
                    disabled={saving}
                  />
                  <AppButton
                    title="Volver a revisar los datos"
                    onPress={() => setMatches([])}
                    disabled={saving}
                  />
                </View>
              </Card>
            ) : (
              <AppButton
                title={createdGuardianId
                  ? 'Reintentar asociación'
                  : familyId ? 'Crear responsable y vincular' : 'Continuar'}
                onPress={() => void (createdGuardianId
                  ? saveGuardian()
                  : handleSubmit())}
                loading={saving}
                disabled={saving}
              />
            )}
          </>
        ) : null}
        {loadingError ? (
          <View style={{ gap: SPACING.md }}>
            <AppText style={{ color: COLORS.danger }}>{loadingError}</AppText>
            <AppButton title="Reintentar" onPress={() => void loadGuardians()} />
          </View>
        ) : null}
      </ScrollView>
    </Screen>
  );
}
