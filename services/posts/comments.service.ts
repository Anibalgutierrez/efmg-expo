import {
  collection,
  onSnapshot,
  orderBy,
  query,
  increment,
  doc,
  serverTimestamp,
  limit,
  runTransaction,
} from 'firebase/firestore';

import {
  auth,
  db,
} from '../../firebase/config';

import {
  Comment,
} from '../../types/comment.types';

const COMMENTS_LIMIT = 40;

// =========================
// CREATE COMMENT
// =========================
export async function createComment(
  postId: string,

  comment: Omit<
    Comment,
    'id'
  >
) {

  const commentsRef =
    collection(
      db,
      'posts',
      postId,
      'comments'
    );

  const postRef =
    doc(
      db,
      'posts',
      postId
    );

  const userRef = doc(db, 'users', comment.user.id);

  const commentRef = doc(commentsRef);

  await runTransaction(db, async (transaction) => {
    const [postSnapshot, userSnapshot] = await Promise.all([
      transaction.get(postRef),
      transaction.get(userRef),
    ]);

    if (!postSnapshot.exists()) {
      throw new Error(`Post ${postId} does not exist.`);
    }

    if (postSnapshot.data().deleting === true) {
      throw new Error(`Post ${postId} is being deleted.`);
    }

    if (!userSnapshot.exists()) {
      throw new Error(`User ${comment.user.id} does not exist.`);
    }

    const currentCommentsCount = postSnapshot.data().commentsCount;
    if (!Number.isSafeInteger(currentCommentsCount) || currentCommentsCount < 0) {
      throw new Error(`Post ${postId} has an invalid commentsCount.`);
    }

    const canonicalUser = {
      ...userSnapshot.data(),
      id: userSnapshot.id,
    } as Comment['user'];

    transaction.set(commentRef, {
      ...comment,
      user: canonicalUser,
      createdAt: serverTimestamp(),
    });

    transaction.update(postRef, {
      commentsCount: increment(1),
      commentCountOperation: {
        action: 'create',
        commentId: commentRef.id,
        actorId: canonicalUser.id,
      },
    });
  });
}

// =========================
// DELETE COMMENT
// =========================
export async function deleteComment(
  postId: string,
  commentId: string
) {

  const commentRef =
    doc(
      db,
      'posts',
      postId,
      'comments',
      commentId
    );

  const postRef =
    doc(
      db,
      'posts',
      postId
    );

  await runTransaction(db, async (transaction) => {
    const commentSnapshot = await transaction.get(commentRef);

    if (!commentSnapshot.exists()) {
      return;
    }

    const postSnapshot = await transaction.get(postRef);
    if (!postSnapshot.exists()) {
      throw new Error(`Post ${postId} does not exist.`);
    }

    if (postSnapshot.data().deleting === true) {
      // Post cleanup removes comments without maintaining a counter that will
      // disappear with the post. This also makes retries safe during cleanup.
      transaction.delete(commentRef);
      return;
    }

    const currentCount = postSnapshot.data().commentsCount;
    if (!Number.isSafeInteger(currentCount) || currentCount < 0) {
      throw new Error(`Post ${postId} has an invalid commentsCount.`);
    }

    const actorId = auth.currentUser?.uid;
    if (!actorId) {
      throw new Error('An authenticated user is required to delete a comment.');
    }

    transaction.delete(commentRef);
    transaction.update(postRef, {
      commentsCount: Math.max(0, currentCount - 1),
      commentCountOperation: {
        action: 'delete',
        commentId,
        actorId,
      },
    });
  });
}

// =========================
// REALTIME COMMENTS
// =========================
export function subscribeToComments(
  postId: string,

  callback: (
    comments: Comment[]
  ) => void
) {

  const commentsRef =
    collection(
      db,
      'posts',
      postId,
      'comments'
    );

  const q =
    query(

      commentsRef,

      orderBy(
        'createdAt',
        'desc'
      ),

      limit(
        COMMENTS_LIMIT
      )
    );

  return onSnapshot(

    q,

    (snapshot) => {

      const comments =
        snapshot.docs.map(
          (doc) => ({

            id:
              doc.id,

            ...doc.data(),
          })
        ) as Comment[];

      callback(
        comments
      );
    }
  );
}
