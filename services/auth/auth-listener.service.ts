import {
  onAuthStateChanged,
} from 'firebase/auth';

import {
  doc,
  onSnapshot,
} from 'firebase/firestore';

import {
  auth,
  db,
} from '../../firebase/config';

import {
  createUser,
  getUser,
} from '../users/users.service';

import {
  User,
} from '../../types/user.types';

import {
  useUserStore,
} from '../../store/useUserStore';

type ListenerRegistration = {
  active: boolean;
  eventVersion: number;
  unsubscribeAuth: (() => void) | null;
  unsubscribeProfile: (() => void) | null;
};

let activeRegistration: ListenerRegistration | null = null;

function stopProfileListener(
  registration: ListenerRegistration
) {
  registration.unsubscribeProfile?.();
  registration.unsubscribeProfile = null;
}

function stopRegistration(
  registration: ListenerRegistration
) {
  if (!registration.active) {
    return;
  }

  registration.active = false;
  registration.eventVersion += 1;
  stopProfileListener(registration);
  registration.unsubscribeAuth?.();
  registration.unsubscribeAuth = null;

  if (activeRegistration === registration) {
    activeRegistration = null;
  }
}

export function initAuthListener() {
  if (activeRegistration) {
    stopRegistration(activeRegistration);
  }

  const registration: ListenerRegistration = {
    active: true,
    eventVersion: 0,
    unsubscribeAuth: null,
    unsubscribeProfile: null,
  };

  activeRegistration = registration;

  const setUser =
    useUserStore.getState().setUser;

  const setLoading =
    useUserStore.getState().setLoading;

  registration.unsubscribeAuth = onAuthStateChanged(
    auth,
    (firebaseUser) => {
      const eventVersion = ++registration.eventVersion;
      stopProfileListener(registration);
      setLoading(true);

      const isCurrentEvent = () =>
        registration.active &&
        activeRegistration === registration &&
        registration.eventVersion === eventVersion &&
        auth.currentUser?.uid === firebaseUser?.uid;

      if (!firebaseUser) {
        setUser(null);
        setLoading(false);
        return;
      }

      void (async () => {
        try {
          const profile = await getUser(firebaseUser.uid);

          if (!profile) {
            const initialProfile: User = {
              id: firebaseUser.uid,
              name: firebaseUser.displayName || 'EFMG User',
              avatar: firebaseUser.photoURL || '',
              bio: '',
              followersCount: 0,
              followingCount: 0,
              postsCount: 0,
              role: 'user',
            };

            await createUser(firebaseUser.uid, initialProfile);
          }

          if (!isCurrentEvent()) {
            return;
          }

          const profileRef = doc(db, 'users', firebaseUser.uid);
          const unsubscribeProfile = onSnapshot(
            profileRef,
            (snapshot) => {
              if (!isCurrentEvent()) {
                return;
              }

              if (!snapshot.exists()) {
                stopProfileListener(registration);
                setUser(null);
                setLoading(false);
                return;
              }

              setUser({
                ...snapshot.data(),
                id: snapshot.id,
              } as User);
              setLoading(false);
            },
            (error) => {
              if (!isCurrentEvent()) {
                return;
              }

              console.log('User profile listener error:', error);
              stopProfileListener(registration);
              setUser(null);
              setLoading(false);
            }
          );

          if (isCurrentEvent()) {
            registration.unsubscribeProfile = unsubscribeProfile;
          } else {
            unsubscribeProfile();
          }
        } catch (error) {
          if (!isCurrentEvent()) {
            return;
          }

          setUser(null);
          setLoading(false);
          console.log('Auth listener error:', error);
        }
      })();
    }
  );

  return () => {
    stopRegistration(registration);
  };
}
