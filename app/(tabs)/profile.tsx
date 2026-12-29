import {
  useCallback,
  useState,
} from 'react';

import {
  View,
  FlatList,
  ActivityIndicator,
} from 'react-native';

import {
  useFocusEffect,
  useRouter,
} from 'expo-router';

import {
  signOut,
} from 'firebase/auth';

import {
  auth,
} from '../../firebase/config';

import {
  useUserStore,
} from '../../store/useUserStore';

import {
  resolveMyAccess,
} from '../../features/access/services/resolved-access.service';

import {
  getFamilyErrorMessage,
} from '../../features/families/utils/family-error';

import Screen
from '../../components/ui/Screen';

import Container
from '../../components/ui/Container';

import Avatar
from '../../components/ui/Avatar';

import AppButton
from '../../components/ui/AppButton';

import AppText
from '../../components/ui/AppText';

import EmptyState
from '../../components/ui/EmptyState';

import PostCard
from '../../features/posts/components/PostCard';

import useUserPosts
from '../../features/posts/hooks/useUserPosts';

import {
  SPACING,
} from '../../theme';

export default function ProfileScreen() {

  const router =
    useRouter();

  const user =
    useUserStore(
      (state) => state.user
    );
  const userId = user?.id;

  const [canManageFamilies, setCanManageFamilies] = useState(false);
  const [canManageFamilyGuardians, setCanManageFamilyGuardians] = useState(false);
  const [accessResolved, setAccessResolved] = useState(false);
  const [accessAttempt, setAccessAttempt] = useState(0);
  const [familyManagementError, setFamilyManagementError] = useState<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      let isFocused = true;
      setCanManageFamilies(false);
      setCanManageFamilyGuardians(false);
      setAccessResolved(false);
      setFamilyManagementError(null);

      if (!userId) {
        setAccessResolved(true);
        return () => {
          isFocused = false;
        };
      }

      void resolveMyAccess()
        .then((access) => {
          if (isFocused) {
            setCanManageFamilies(access.canManageFamilies);
            setCanManageFamilyGuardians(access.canManageFamilyGuardians);
            setAccessResolved(true);
          }
        })
        .catch((error: unknown) => {
          if (isFocused) {
            setFamilyManagementError(getFamilyErrorMessage(error));
            setAccessResolved(true);
          }
        });

      return () => {
        isFocused = false;
      };
    }, [accessAttempt, userId]),
  );

  const clearUser =
    useUserStore(
      (state) => state.clearUser
    );

  const {
    posts,
  } = useUserPosts(
    user?.id || ''
  );

  async function handleLogout() {

    await signOut(auth);

    clearUser();

    router.replace(
      '/login'
    );
  }

  if (!user) {

    return (

      <Screen>

        <Container>

          <EmptyState
            title=
              "No hay usuario logueado."
          />

        </Container>

      </Screen>
    );
  }

  return (

    <Screen>

      <FlatList
        data={posts}

        keyExtractor={(item) =>
          item.id
        }

        renderItem={({ item }) => (

          <Container>

            <PostCard
              post={item}
            />

          </Container>
        )}

        showsVerticalScrollIndicator={
          false
        }

        removeClippedSubviews={false}

        keyboardShouldPersistTaps="handled"

        contentContainerStyle={{

          paddingBottom: 140,
        }}

        ListEmptyComponent={

          <Container>

            <EmptyState
              title=
                "Todavía no hay publicaciones."
            />

          </Container>
        }

        ListHeaderComponent={

          <Container>

            <View
              style={{

                alignItems:
                  'center',

                marginTop:
                  SPACING.xl,
              }}
            >

              <Avatar
                uri={
                  user.avatar
                }
                size={120}
              />

              <AppText
                style={{

                  fontSize: 24,

                  fontWeight:
                    'bold',

                  marginTop:
                    SPACING.md,
                }}
              >
                {user.name}
              </AppText>

              {!!user.bio && (

                <AppText
                  style={{

                    marginTop:
                      SPACING.sm,

                    textAlign:
                      'center',
                  }}
                >
                  {user.bio}
                </AppText>
              )}

              {/* STATS */}
              <View
                style={{

                  flexDirection:
                    'row',

                  justifyContent:
                    'space-around',

                  width: '100%',

                  marginTop:
                    SPACING.xl,
                }}
              >

                <View
                  style={{

                    alignItems:
                      'center',
                  }}
                >

                  <AppText
                    style={{

                      fontWeight:
                        'bold',

                      fontSize: 20,
                    }}
                  >
                    {posts.length}
                  </AppText>

                  <AppText>
                    Posts
                  </AppText>

                </View>

                <View
                  style={{

                    alignItems:
                      'center',
                  }}
                >

                  <AppText
                    style={{

                      fontWeight:
                        'bold',

                      fontSize: 20,
                    }}
                  >
                    {
                      user.followersCount || 0
                    }
                  </AppText>

                  <AppText>
                    Seguidores
                  </AppText>

                </View>

                <View
                  style={{

                    alignItems:
                      'center',
                  }}
                >

                  <AppText
                    style={{

                      fontWeight:
                        'bold',

                      fontSize: 20,
                    }}
                  >
                    {
                      user.followingCount || 0
                    }
                  </AppText>

                  <AppText>
                    Siguiendo
                  </AppText>

                </View>

              </View>

              {/* ACTIONS */}
              <View
                style={{

                  width: '100%',

                  marginTop:
                    SPACING.xl,

                  gap: 12,
                }}
              >

                <AppButton
                  title=
                    "Editar Perfil"

                  onPress={() =>
                    router.push(
                      '/edit-profile'
                    )
                  }
                />

                <AppButton
                  title="Mi familia"
                  onPress={() => router.push('/my-family')}
                />

                {!accessResolved ? (
                  <View style={{ alignItems: 'center', gap: SPACING.sm }}>
                    <ActivityIndicator />
                    <AppText>Verificando permisos administrativos...</AppText>
                  </View>
                ) : familyManagementError ? (
                  <View style={{ gap: SPACING.sm }}>
                    <AppText>{familyManagementError}</AppText>
                    <AppButton
                      title="Reintentar verificación"
                      onPress={() => setAccessAttempt((value) => value + 1)}
                    />
                  </View>
                ) : (
                  <>
                    {canManageFamilies && (
                      <AppButton
                        title="Gestión de familias"
                        onPress={() => router.push('/admin/families')}
                      />
                    )}
                    {canManageFamilyGuardians && (
                      <AppButton
                        title="Administrar responsables"
                        onPress={() => router.push('/admin/guardians')}
                      />
                    )}
                    {(canManageFamilies || canManageFamilyGuardians) && (
                      <AppButton
                        title="Administración"
                        onPress={() => router.push('/admin')}
                      />
                    )}
                  </>
                )}

                <AppButton
                  title=
                    "Cerrar Sesión"

                  onPress={
                    handleLogout
                  }
                />

              </View>

            </View>

          </Container>
        }
      />

    </Screen>
  );
}
