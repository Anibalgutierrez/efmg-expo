export const NOTIFICATION_TYPES = ['like', 'comment', 'follow'] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export type Notification = {

  id: string;

  type:
    NotificationType;

  senderId: string;

  senderName: string;

  senderAvatar?: string;

  postId?: string;

  text: string;

  read: boolean;

  createdAt: any;
};
