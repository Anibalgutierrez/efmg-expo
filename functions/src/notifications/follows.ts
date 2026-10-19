import { logger } from 'firebase-functions';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import {
  PermanentNotificationDataError,
  readNotificationProfile,
  writeSocialNotification,
  type NotificationProfile,
} from './notification-writer';

export const notifyFollowCreated = onDocumentCreated(
  {
    document: 'users/{uid}/following/{targetUid}',
    retry: true,
  },
  async (event) => {
    const { uid, targetUid } = event.params;

    if (!event.data) {
      logger.error('Discarding follow notification: event has no document data.', {
        eventId: event.id,
        uid,
        targetUid,
      });
      return;
    }

    if (uid === targetUid) {
      return;
    }

    let sender: NotificationProfile;
    let receiver: NotificationProfile;

    try {
      [sender, receiver] = await Promise.all([
        readNotificationProfile(uid),
        readNotificationProfile(targetUid),
      ]);
    } catch (error) {
      if (error instanceof PermanentNotificationDataError) {
        logger.error('Discarding follow notification: profile data is invalid.', {
          eventId: event.id,
          uid,
          targetUid,
          error: error.message,
        });
        return;
      }

      throw error;
    }

    await writeSocialNotification('follow', event.id, targetUid, {
      type: 'follow',
      senderId: uid,
      senderName: sender.name,
      senderAvatar: sender.avatar,
      text: 'comenzó a seguirte',
    });
  },
);
