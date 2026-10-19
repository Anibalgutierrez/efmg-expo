import {
  doc,
  collection,
  getDocs,
  limit,
  query,
  runTransaction,
  writeBatch,
} from 'firebase/firestore';

import {
  auth,
  db,
} from '../../firebase/config';

const MAX_BATCH_SIZE = 450;

export async function deletePost(
  postId: string
) {
  const commentsRef =
    collection(
      db,
      'posts',
      postId,
      'comments'
    );

  const likesRef =
    collection(
      db,
      'posts',
      postId,
      'likes'
    );

  const postRef = doc(db, 'posts', postId);

  const authorId = await runTransaction(db, async (transaction) => {
    const postSnapshot = await transaction.get(postRef);

    if (!postSnapshot.exists()) {
      return null;
    }

    const postData = postSnapshot.data();
    const currentAuthorId = postData.user?.id;
    if (!currentAuthorId) {
      throw new Error(`Post ${postId} has no author ID.`);
    }

    if (postData.deleting !== true) {
      transaction.update(postRef, {
        deleting: true,
      });
    }

    return currentAuthorId;
  });

  if (!authorId) {
    return;
  }

  await deleteCollectionInBatches(commentsRef);
  await deleteCollectionInBatches(likesRef);

  await runTransaction(db, async (transaction) => {
    const actorId = auth.currentUser?.uid;
    if (!actorId) {
      throw new Error('An authenticated user is required to delete a post.');
    }

    const postSnapshot = await transaction.get(postRef);

    if (!postSnapshot.exists()) {
      return;
    }

    const postData = postSnapshot.data();
    if (postData.deleting !== true) {
      throw new Error(`Post ${postId} is not marked for deletion.`);
    }

    const currentAuthorId = postData.user?.id;
    if (!currentAuthorId) {
      throw new Error(`Post ${postId} has no author ID.`);
    }

    const userRef = doc(db, 'users', currentAuthorId);
    const userSnapshot = await transaction.get(userRef);

    if (!userSnapshot.exists()) {
      throw new Error(`User ${currentAuthorId} does not exist.`);
    }

    const currentCount = Number(userSnapshot.data().postsCount) || 0;

    transaction.delete(postRef);
    transaction.update(userRef, {
      postsCount: Math.max(0, currentCount - 1),
      postsCountOperation: {
        action: 'delete',
        postId,
        actorId,
      },
    });
  });
}

async function deleteCollectionInBatches(
  collectionRef: ReturnType<typeof collection>
) {
  while (true) {
    const snapshot = await getDocs(
      query(
        collectionRef,
        limit(MAX_BATCH_SIZE)
      )
    );

    if (snapshot.empty) {
      return;
    }

    const batch = writeBatch(db);

    snapshot.docs.forEach((docItem) => {
      batch.delete(docItem.ref);
    });

    await batch.commit();
  }
}
