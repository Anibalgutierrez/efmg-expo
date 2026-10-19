import { createHash } from 'node:crypto';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';

export type SocialNotificationType = 'like' | 'comment' | 'follow';

export type NotificationDraft = {
  type: SocialNotificationType;
  senderId: string;
  senderName: string;
  senderAvatar: string;
  postId?: string;
  text: string;
};

export type NotificationProfile = {
  name: string;
  avatar: string;
};

export class PermanentNotificationDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentNotificationDataError';
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNotificationDraft(value: unknown): value is NotificationDraft {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const draft = value as Record<string, unknown>;
  const validType =
    draft.type === 'like' ||
    draft.type === 'comment' ||
    draft.type === 'follow';

  if (
    !validType ||
    !isNonEmptyString(draft.senderId) ||
    !isNonEmptyString(draft.senderName) ||
    typeof draft.senderAvatar !== 'string' ||
    !isNonEmptyString(draft.text)
  ) {
    return false;
  }

  return draft.postId === undefined ||
    isNonEmptyString(draft.postId);
}

export async function readNotificationProfile(
  userId: string,
): Promise<NotificationProfile> {
  const profileSnapshot = await getFirestore()
    .collection('users')
    .doc(userId)
    .get();

  if (!profileSnapshot.exists) {
    logger.warn('Retrying social notification: profile does not exist yet.', {
      userId,
    });
    throw new Error(`Notification profile ${userId} does not exist yet.`);
  }

  const profile = profileSnapshot.data();
  const avatar = profile?.avatar;

  if (
    profile?.name === undefined ||
    profile.name === null ||
    (typeof profile.name === 'string' && !isNonEmptyString(profile.name))
  ) {
    logger.warn('Retrying social notification: profile is incomplete.', {
      userId,
    });
    throw new Error(`Notification profile ${userId} is incomplete.`);
  }

  if (typeof profile?.name !== 'string') {
    throw new PermanentNotificationDataError(
      `Notification profile ${userId} contains an invalid name.`,
    );
  }

  return {
    name: profile.name,
    avatar: typeof avatar === 'string' ? avatar : '',
  };
}

export async function writeSocialNotification(
  source: 'like' | 'follow',
  eventId: string,
  receiverId: string,
  draft: unknown,
): Promise<void> {
  if (
    !isNonEmptyString(eventId) ||
    !isNonEmptyString(receiverId) ||
    receiverId.includes('/') ||
    !isNotificationDraft(draft)
  ) {
    logger.error('Discarding social notification with invalid payload.', {
      source,
      eventId,
      receiverId,
    });
    return;
  }

  if (receiverId === draft.senderId) {
    return;
  }

  const eventHash = createHash('sha256')
    .update(`${source}:${eventId}`)
    .digest('hex');
  const notificationId = `${source}_${eventHash}`;
  const notificationRef = getFirestore()
    .collection('users')
    .doc(receiverId)
    .collection('notifications')
    .doc(notificationId);

  await getFirestore().runTransaction(async (transaction) => {
    const existingNotification = await transaction.get(notificationRef);

    if (existingNotification.exists) {
      return;
    }

    transaction.create(notificationRef, {
      ...draft,
      read: false,
      createdAt: FieldValue.serverTimestamp(),
    });
  });
}
