import { initializeApp } from 'firebase-admin/app';

initializeApp();

export { notifyPostLikeCreated } from './notifications/likes';
export { notifyFollowCreated } from './notifications/follows';
