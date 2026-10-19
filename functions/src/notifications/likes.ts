import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import {
  PermanentNotificationDataError,
  readNotificationProfile,
  writeSocialNotification,
  type NotificationProfile,
} from './notification-writer';

export const notifyPostLikeCreated = onDocumentCreated(
  {
    document: 'posts/{postId}/likes/{uid}',
    retry: true,
  },
  async (event) => {
    const { postId, uid } = event.params;

    if (!event.data) {
      logger.error('Discarding like notification: event has no document data.', {
        eventId: event.id,
        postId,
        uid,
      });
      return;
    }

    const postSnapshot = await getFirestore()
      .collection('posts')
      .doc(postId)
      .get();

    if (!postSnapshot.exists) {
      logger.info('Skipping like notification: post no longer exists.', {
        eventId: event.id,
        postId,
      });
      return;
    }

    const post = postSnapshot.data();
    const receiverId = post?.user?.id;

    if (
      typeof receiverId !== 'string' ||
      receiverId.trim().length === 0 ||
      receiverId.includes('/')
    ) {
      logger.error('Discarding like notification: post author ID is invalid.', {
        eventId: event.id,
        postId,
      });
      return;
    }

    if (post?.deleting === true || receiverId === uid) {
      return;
    }

    let sender: NotificationProfile;
    let receiver: NotificationProfile;

    try {
      [sender, receiver] = await Promise.all([
        readNotificationProfile(uid),
        readNotificationProfile(receiverId),
      ]);
    } catch (error) {
      if (error instanceof PermanentNotificationDataError) {
        logger.error('Discarding like notification: profile data is invalid.', {
          eventId: event.id,
          postId,
          uid,
          receiverId,
          error: error.message,
        });
        return;
      }

      throw error;
    }

    await writeSocialNotification('like', event.id, receiverId, {
      type: 'like',
      senderId: uid,
      senderName: sender.name,
      senderAvatar: sender.avatar,
      postId,
      text: 'le dio like a tu publicación',
    });
  },
);
