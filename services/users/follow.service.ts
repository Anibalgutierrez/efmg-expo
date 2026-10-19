import {
  doc,
  getDoc,
  increment,
  runTransaction,
  serverTimestamp,
  onSnapshot,
} from 'firebase/firestore';

import {
  db,
} from '../../firebase/config';

export async function followUser(

  currentUserId: string,
  targetUserId: string

): Promise<boolean> {

  if (currentUserId === targetUserId) {
    return false;
  }

  const followingRef =
    doc(
      db,
      'users',
      currentUserId,
      'following',
      targetUserId
    );

  const followerRef =
    doc(
      db,
      'users',
      targetUserId,
      'followers',
      currentUserId
    );

  const currentUserRef = doc(db, 'users', currentUserId);
  const targetUserRef = doc(db, 'users', targetUserId);

  return runTransaction(db, async (transaction) => {
    const followingSnapshot = await transaction.get(followingRef);
    const followerSnapshot = await transaction.get(followerRef);
    const currentUserSnapshot = await transaction.get(currentUserRef);
    const targetUserSnapshot = await transaction.get(targetUserRef);

    if (followingSnapshot.exists() || followerSnapshot.exists()) {
      // Repair only the missing reciprocal document. The existing relation means
      // the counters may already include it, so this path deliberately changes neither.
      const existingRelation = followingSnapshot.exists()
        ? followingSnapshot.data()
        : followerSnapshot.data();
      const createdAt = existingRelation?.createdAt || serverTimestamp();

      if (!followingSnapshot.exists()) {
        transaction.set(followingRef, { createdAt });
      }
      if (!followerSnapshot.exists()) {
        transaction.set(followerRef, { createdAt });
      }

      return false;
    }

    if (!currentUserSnapshot.exists() || !targetUserSnapshot.exists()) {
      throw new Error('Both user documents must exist to follow.');
    }

    const createdAt = serverTimestamp();
    transaction.set(followingRef, { createdAt });
    transaction.set(followerRef, { createdAt });
    transaction.update(currentUserRef, {
      followingCount: increment(1),
      followingCountOperation: {
        action: 'follow',
        targetUid: targetUserId,
        actorId: currentUserId,
      },
    });
    transaction.update(targetUserRef, {
      followersCount: Math.max(0, Number(targetUserSnapshot.data().followersCount) || 0) + 1,
    });

    return true;
  });
}

export async function unfollowUser(

  currentUserId: string,
  targetUserId: string

): Promise<boolean> {

  if (currentUserId === targetUserId) {
    return false;
  }

  const followingRef =
    doc(
      db,
      'users',
      currentUserId,
      'following',
      targetUserId
    );

  const followerRef =
    doc(
      db,
      'users',
      targetUserId,
      'followers',
      currentUserId
    );

  const currentUserRef = doc(db, 'users', currentUserId);
  const targetUserRef = doc(db, 'users', targetUserId);

  return runTransaction(db, async (transaction) => {
    const followingSnapshot = await transaction.get(followingRef);
    const followerSnapshot = await transaction.get(followerRef);

    if (!followingSnapshot.exists() && !followerSnapshot.exists()) {
      return false;
    }

    if (followingSnapshot.exists() !== followerSnapshot.exists()) {
      throw new Error(
        'Follow relation is incomplete; counters cannot be adjusted safely. Reconcile the reciprocal relation first.'
      );
    }

    const currentUserSnapshot = await transaction.get(currentUserRef);
    const targetUserSnapshot = await transaction.get(targetUserRef);

    if (!currentUserSnapshot.exists() || !targetUserSnapshot.exists()) {
      throw new Error('Both user documents must exist to unfollow.');
    }

    transaction.delete(followingRef);
    transaction.delete(followerRef);
    transaction.update(currentUserRef, {
      followingCount: Math.max(
        0,
        (Number(currentUserSnapshot.data().followingCount) || 0) - 1
      ),
      followingCountOperation: {
        action: 'unfollow',
        targetUid: targetUserId,
        actorId: currentUserId,
      },
    });
    transaction.update(targetUserRef, {
      followersCount: Math.max(
        0,
        (Number(targetUserSnapshot.data().followersCount) || 0) - 1
      ),
    });

    return true;
  });
}

export async function checkIfFollowing(

  currentUserId: string,
  targetUserId: string

) {

  const followingRef =
    doc(
      db,
      'users',
      currentUserId,
      'following',
      targetUserId
    );

  const snapshot =
    await getDoc(
      followingRef
    );

  return snapshot.exists();
}

export function subscribeToFollowStatus(

  currentUserId: string,
  targetUserId: string,

  callback: (
    following: boolean
  ) => void

) {

  const followingRef =
    doc(
      db,
      'users',
      currentUserId,
      'following',
      targetUserId
    );

  return onSnapshot(
    followingRef,
    (snapshot) => {

      callback(
        snapshot.exists()
      );
    }
  );
}
