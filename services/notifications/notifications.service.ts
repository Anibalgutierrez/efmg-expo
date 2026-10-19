import {
  collection,
  onSnapshot,
  orderBy,
  query,
  updateDoc,
  doc,
  getDocs,
  where,
  limit,
} from 'firebase/firestore';

import {
  db,
} from '../../firebase/config';

import {
  Notification,
  NOTIFICATION_TYPES,
} from '../../types/notification.types';

const NOTIFICATIONS_LIMIT = 50;

export function subscribeToNotifications(
  userId: string,

  callback: (
    notifications:
      Notification[]
  ) => void
) {

  const notificationsRef =
    collection(
      db,
      'users',
      userId,
      'notifications'
    );

  const q = query(

    notificationsRef,

    where(
      'type',
      'in',
      [...NOTIFICATION_TYPES]
    ),

    orderBy(
      'createdAt',
      'desc'
    ),

    limit(
      NOTIFICATIONS_LIMIT
    )
  );

  return onSnapshot(
    q,
    (snapshot) => {

      const notifications =
        snapshot.docs.map(
          (doc) => ({

            id: doc.id,

            ...doc.data(),
          })
        ) as Notification[];

      callback(
        notifications
      );
    }
  );
}

export async function markNotificationAsRead(
  userId: string,

  notificationId: string
) {

  const notificationRef =
    doc(
      db,
      'users',
      userId,
      'notifications',
      notificationId
    );

  await updateDoc(
    notificationRef,
    {
      read: true,
    }
  );
}

export async function markNotificationsAsRead(
  userId: string
) {

  const notificationsRef =
    collection(
      db,
      'users',
      userId,
      'notifications'
    );

  const q = query(

    notificationsRef,

    where(
      'read',
      '==',
      false
    ),

    where(
      'type',
      'in',
      [...NOTIFICATION_TYPES]
    )
  );

  const snapshot =
    await getDocs(q);

  await Promise.all(

    snapshot.docs.map(
      (
        notificationDoc
      ) =>
        updateDoc(
          notificationDoc.ref,
          {
            read: true,
          }
        )
    )
  );
}
