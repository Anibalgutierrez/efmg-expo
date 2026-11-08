import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  after,
  before,
  beforeEach,
  test,
} from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  getDoc,
  increment,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  ref,
  uploadBytes,
} from 'firebase/storage';

const projectId = 'demo-efmg-treasury';
const firestoreRules = readFileSync(
  fileURLToPath(new URL('../firestore.rules', import.meta.url)),
  'utf8',
);
const storageRules = readFileSync(
  fileURLToPath(new URL('../storage.rules', import.meta.url)),
  'utf8',
);

let testEnv;

function profile(id, overrides = {}) {
  return {
    id,
    name: `User ${id}`,
    avatar: '',
    bio: '',
    followersCount: 0,
    followingCount: 0,
    postsCount: 0,
    role: 'user',
    ...overrides,
  };
}

async function seedUser(id, role = 'user') {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'users', id), profile(id, { role }));
  });
}

async function seedFamilyModuleData() {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const now = new Date();

    for (const familyId of ['family-a', 'family-b']) {
      await setDoc(doc(db, 'families', familyId), {
        id: familyId,
        status: 'active',
        createdAt: now,
        updatedAt: now,
        createdBy: 'admin',
      });
    }
    await setDoc(doc(db, 'families', 'family-archived'), {
      id: 'family-archived',
      status: 'archived',
      createdAt: now,
      updatedAt: now,
      createdBy: 'admin',
    });

    await setDoc(doc(db, 'families', 'family-a', 'familyGuardianLinks', 'guardian-a'), {
      id: 'guardian-a',
      familyId: 'family-a',
      guardianId: 'guardian-a',
      relationship: 'parent',
      status: 'active',
      createdAt: now,
      createdBy: 'admin',
    });
    await setDoc(doc(db, 'families', 'family-b', 'familyGuardianLinks', 'guardian-a'), {
      id: 'guardian-a',
      familyId: 'family-b',
      guardianId: 'guardian-a',
      relationship: 'parent',
      status: 'revoked',
      createdAt: now,
      createdBy: 'admin',
    });
    await setDoc(doc(db, 'families', 'family-a', 'familyGuardianLinks', 'guardian-disabled'), {
      id: 'guardian-disabled',
      familyId: 'family-a',
      guardianId: 'guardian-disabled',
      relationship: 'parent',
      status: 'active',
      createdAt: now,
      createdBy: 'admin',
    });

    for (const [studentId, familyId] of [
      ['student-a', 'family-a'],
      ['student-b', 'family-b'],
    ]) {
      await setDoc(doc(db, 'administrativeStudents', studentId), {
        id: studentId,
        familyId,
        firstName: `Student ${studentId}`,
        lastName: 'Test',
        categoryId: 'cat2017',
        status: 'active',
        enrollmentDate: now,
        createdAt: now,
        updatedAt: now,
        createdBy: 'admin',
      });
    }

    await setDoc(doc(db, 'guardians', 'guardian-a'), {
      id: 'guardian-a',
      status: 'active',
      createdAt: now,
      updatedAt: now,
      createdBy: 'admin',
    });
    await setDoc(doc(db, 'guardians', 'guardian-disabled'), {
      id: 'guardian-disabled',
      status: 'disabled',
      createdAt: now,
      updatedAt: now,
      createdBy: 'admin',
    });
    await setDoc(doc(db, 'familyAccounts', 'family-a'), {
      familyId: 'family-a',
      balance: 12000,
    });
  });
}

async function createPostWithCount(db, uid, postId, postData) {
  const userRef = doc(db, 'users', uid);
  const postRef = doc(db, 'posts', postId);
  await runTransaction(db, async (transaction) => {
    const userSnapshot = await transaction.get(userRef);
    assert.ok(userSnapshot.exists());
    const userData = userSnapshot.data();
    const canonicalUser = {
      id: uid,
      name: userData.name,
      avatar: userData.avatar,
      bio: userData.bio,
      role: userData.role,
    };
    transaction.set(postRef, { ...postData, user: canonicalUser });
    transaction.update(userRef, {
      postsCount: increment(1),
      postsCountOperation: { action: 'create', postId, actorId: uid },
    });
  });
  return postRef;
}

async function seedComments(postId, count, authorId = 'alice') {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    for (let offset = 0; offset < count; offset += 450) {
      const batch = writeBatch(db);
      const end = Math.min(offset + 450, count);
      for (let index = offset; index < end; index += 1) {
        batch.set(doc(db, 'posts', postId, 'comments', `comment-${index}`), {
          text: `Comment ${index}`,
          user: profile(authorId),
          createdAt: new Date(),
        });
      }
      await batch.commit();
    }
  });
}

async function deleteCommentsInBatches(db, commentsRef, batchSize = 450, interruptAfterBatches = Infinity) {
  let committedBatches = 0;
  while (true) {
    const snapshot = await getDocs(query(commentsRef, limit(batchSize)));
    if (snapshot.empty) return committedBatches;
    const batch = writeBatch(db);
    snapshot.docs.forEach((commentSnapshot) => batch.delete(commentSnapshot.ref));
    await batch.commit();
    committedBatches += 1;
    if (committedBatches >= interruptAfterBatches) return committedBatches;
  }
}

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId,
    firestore: { rules: firestoreRules },
    storage: { rules: storageRules },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

after(async () => {
  await testEnv?.cleanup();
});

test('Firestore rejects unauthenticated reads and permits authenticated profile reads', async () => {
  await seedUser('alice');
  const anonymousDb = testEnv.unauthenticatedContext().firestore();
  const aliceDb = testEnv.authenticatedContext('alice').firestore();

  await assertFails(getDoc(doc(anonymousDb, 'users', 'alice')));
  await assertSucceeds(getDoc(doc(aliceDb, 'users', 'alice')));
});

test('users can create and edit their own basic profile but cannot set their role', async () => {
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  await assertSucceeds(setDoc(doc(aliceDb, 'users', 'alice'), profile('alice')));
  await assertSucceeds(updateDoc(doc(aliceDb, 'users', 'alice'), { name: 'Alice Updated' }));
  await assertFails(updateDoc(doc(aliceDb, 'users', 'alice'), { role: 'admin' }));
  await assertFails(updateDoc(doc(aliceDb, 'users', 'alice'), { role: 'influencer' }));
});

test('only an admin custom claim can assign a publish role', async () => {
  await seedUser('alice');
  const adminDb = testEnv.authenticatedContext('admin', {
    admin: true,
  }).firestore();

  await assertSucceeds(updateDoc(doc(adminDb, 'users', 'alice'), {
    role: 'influencer',
  }));
});

test('users cannot edit another profile', async () => {
  await seedUser('bob');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();

  await assertFails(updateDoc(doc(aliceDb, 'users', 'bob'), { name: 'Changed by Alice' }));
});

test('a valid follow transaction creates reciprocal relations and updates both counters', async () => {
  await seedUser('alice');
  await seedUser('bob');

  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const followingRef = doc(aliceDb, 'users', 'alice', 'following', 'bob');
  const followerRef = doc(aliceDb, 'users', 'bob', 'followers', 'alice');
  const aliceRef = doc(aliceDb, 'users', 'alice');
  const bobRef = doc(aliceDb, 'users', 'bob');

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    const [followingSnapshot, followerSnapshot, aliceSnapshot, bobSnapshot] = await Promise.all([
      transaction.get(followingRef),
      transaction.get(followerRef),
      transaction.get(aliceRef),
      transaction.get(bobRef),
    ]);
    assert.equal(followingSnapshot.exists(), false);
    assert.equal(followerSnapshot.exists(), false);
    assert.ok(aliceSnapshot.exists());
    assert.ok(bobSnapshot.exists());

    transaction.set(followingRef, { createdAt: serverTimestamp() });
    transaction.set(followerRef, { createdAt: serverTimestamp() });
    transaction.update(aliceRef, {
      followingCount: 1,
      followingCountOperation: { action: 'follow', targetUid: 'bob', actorId: 'alice' },
    });
    transaction.update(bobRef, { followersCount: 1 });
  }));

  assert.equal((await getDoc(followingRef)).exists(), true);
  assert.equal((await getDoc(followerRef)).exists(), true);
  assert.equal((await getDoc(aliceRef)).data().followingCount, 1);
  assert.equal((await getDoc(bobRef)).data().followersCount, 1);

  // Duplicate follow is idempotent: the service's existing-relation branch
  // does not write relations or adjust either count again.
  const duplicateResult = await runTransaction(aliceDb, async (transaction) => {
    const [followingSnapshot, followerSnapshot] = await Promise.all([
      transaction.get(followingRef),
      transaction.get(followerRef),
    ]);
    assert.ok(followingSnapshot.exists());
    assert.ok(followerSnapshot.exists());
    return false;
  });
  assert.equal(duplicateResult, false);
  assert.equal((await getDoc(aliceRef)).data().followingCount, 1);
  assert.equal((await getDoc(bobRef)).data().followersCount, 1);

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    const [followingSnapshot, followerSnapshot, aliceSnapshot, bobSnapshot] = await Promise.all([
      transaction.get(followingRef),
      transaction.get(followerRef),
      transaction.get(aliceRef),
      transaction.get(bobRef),
    ]);
    assert.ok(followingSnapshot.exists());
    assert.ok(followerSnapshot.exists());
    assert.ok(aliceSnapshot.exists());
    assert.ok(bobSnapshot.exists());

    transaction.delete(followingRef);
    transaction.delete(followerRef);
    transaction.update(aliceRef, {
      followingCount: 0,
      followingCountOperation: { action: 'unfollow', targetUid: 'bob', actorId: 'alice' },
    });
    transaction.update(bobRef, { followersCount: 0 });
  }));

  assert.equal((await getDoc(followingRef)).exists(), false);
  assert.equal((await getDoc(followerRef)).exists(), false);
  assert.equal((await getDoc(aliceRef)).data().followingCount, 0);
  assert.equal((await getDoc(bobRef)).data().followersCount, 0);
});

test('self-follow and follower-count changes without the matching relation are rejected', async () => {
  await seedUser('alice');
  await seedUser('bob');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const aliceRef = doc(aliceDb, 'users', 'alice');
  const bobRef = doc(aliceDb, 'users', 'bob');
  const selfFollowingRef = doc(aliceDb, 'users', 'alice', 'following', 'alice');
  const selfFollowerRef = doc(aliceDb, 'users', 'alice', 'followers', 'alice');

  await assertFails(runTransaction(aliceDb, async (transaction) => {
    transaction.set(selfFollowingRef, { createdAt: serverTimestamp() });
    transaction.set(selfFollowerRef, { createdAt: serverTimestamp() });
    transaction.update(aliceRef, {
      followingCount: 1,
      followingCountOperation: { action: 'follow', targetUid: 'alice', actorId: 'alice' },
      followersCount: 1,
    });
  }));
  await assertFails(updateDoc(bobRef, { followersCount: 1 }));

  assert.equal((await getDoc(selfFollowingRef)).exists(), false);
  assert.equal((await getDoc(selfFollowerRef)).exists(), false);
  assert.equal((await getDoc(aliceRef)).data().followingCount, 0);
  assert.equal((await getDoc(aliceRef)).data().followersCount, 0);
  assert.equal((await getDoc(bobRef)).data().followersCount, 0);
});

test('follow cannot modify unrelated fields on the target profile', async () => {
  await seedUser('alice');
  await seedUser('bob');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const followingRef = doc(aliceDb, 'users', 'alice', 'following', 'bob');
  const followerRef = doc(aliceDb, 'users', 'bob', 'followers', 'alice');
  const aliceRef = doc(aliceDb, 'users', 'alice');
  const bobRef = doc(aliceDb, 'users', 'bob');

  await assertFails(runTransaction(aliceDb, async (transaction) => {
    transaction.set(followingRef, { createdAt: serverTimestamp() });
    transaction.set(followerRef, { createdAt: serverTimestamp() });
    transaction.update(aliceRef, {
      followingCount: 1,
      followingCountOperation: { action: 'follow', targetUid: 'bob', actorId: 'alice' },
    });
    transaction.update(bobRef, { followersCount: 1, name: 'Changed by Alice' });
  }));

  assert.equal((await getDoc(followingRef)).exists(), false);
  assert.equal((await getDoc(followerRef)).exists(), false);
  assert.equal((await getDoc(bobRef)).data().name, 'User bob');
  assert.equal((await getDoc(bobRef)).data().followersCount, 0);
});

test('repairing an incomplete relation preserves desynchronized counters and rejects incrementing them', async () => {
  await seedUser('alice');
  await seedUser('bob');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const followingRef = doc(aliceDb, 'users', 'alice', 'following', 'bob');
  const followerRef = doc(aliceDb, 'users', 'bob', 'followers', 'alice');
  const aliceRef = doc(aliceDb, 'users', 'alice');
  const bobRef = doc(aliceDb, 'users', 'bob');

  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'users', 'alice', 'following', 'bob'), {
      createdAt: new Date(),
    });
    await updateDoc(doc(db, 'users', 'alice'), { followingCount: 4 });
    await updateDoc(doc(db, 'users', 'bob'), { followersCount: 7 });
  });

  await assertFails(runTransaction(aliceDb, async (transaction) => {
    const [followingSnapshot, followerSnapshot] = await Promise.all([
      transaction.get(followingRef),
      transaction.get(followerRef),
    ]);
    assert.ok(followingSnapshot.exists());
    assert.equal(followerSnapshot.exists(), false);
    transaction.set(followerRef, { createdAt: followingSnapshot.data().createdAt });
    transaction.update(bobRef, { followersCount: increment(1) });
  }));
  assert.ok((await getDoc(followingRef)).exists());
  assert.equal((await getDoc(followerRef)).exists(), false);
  assert.equal((await getDoc(aliceRef)).data().followingCount, 4);
  assert.equal((await getDoc(bobRef)).data().followersCount, 7);

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    const [followingSnapshot, followerSnapshot] = await Promise.all([
      transaction.get(followingRef),
      transaction.get(followerRef),
    ]);
    assert.ok(followingSnapshot.exists());
    assert.equal(followerSnapshot.exists(), false);
    transaction.set(followerRef, { createdAt: followingSnapshot.data().createdAt });
  }));

  assert.ok((await getDoc(followingRef)).exists());
  assert.ok((await getDoc(followerRef)).exists());
  assert.equal((await getDoc(aliceRef)).data().followingCount, 4);
  assert.equal((await getDoc(bobRef)).data().followersCount, 7);
});

test('unfollow cannot remove a one-sided relation and decrement ambiguous counters', async () => {
  await seedUser('alice');
  await seedUser('bob');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const followingRef = doc(aliceDb, 'users', 'alice', 'following', 'bob');
  const followerRef = doc(aliceDb, 'users', 'bob', 'followers', 'alice');
  const aliceRef = doc(aliceDb, 'users', 'alice');
  const bobRef = doc(aliceDb, 'users', 'bob');

  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'users', 'alice', 'following', 'bob'), { createdAt: new Date() });
    await updateDoc(doc(db, 'users', 'alice'), { followingCount: 1 });
  });

  await assertFails(runTransaction(aliceDb, async (transaction) => {
    const [followingSnapshot, followerSnapshot] = await Promise.all([
      transaction.get(followingRef),
      transaction.get(followerRef),
    ]);
    assert.ok(followingSnapshot.exists());
    assert.equal(followerSnapshot.exists(), false);
    transaction.delete(followingRef);
    transaction.delete(followerRef);
    transaction.update(aliceRef, { followingCount: 0 });
    transaction.update(bobRef, { followersCount: 0 });
  }));

  assert.ok((await getDoc(followingRef)).exists());
  assert.equal((await getDoc(followerRef)).exists(), false);
  assert.equal((await getDoc(aliceRef)).data().followingCount, 1);
  assert.equal((await getDoc(bobRef)).data().followersCount, 0);
});

test('concurrent follows to different users preserve followingCount and reciprocal relations', async () => {
  await seedUser('alice');
  await seedUser('bob');
  await seedUser('carol');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();

  async function follow(targetUid) {
    const followingRef = doc(aliceDb, 'users', 'alice', 'following', targetUid);
    const followerRef = doc(aliceDb, 'users', targetUid, 'followers', 'alice');
    const aliceRef = doc(aliceDb, 'users', 'alice');
    const targetRef = doc(aliceDb, 'users', targetUid);
    return runTransaction(aliceDb, async (transaction) => {
      const [following, follower, alice, target] = await Promise.all([
        transaction.get(followingRef), transaction.get(followerRef),
        transaction.get(aliceRef), transaction.get(targetRef),
      ]);
      assert.equal(following.exists(), false);
      assert.equal(follower.exists(), false);
      transaction.set(followingRef, { createdAt: serverTimestamp() });
      transaction.set(followerRef, { createdAt: serverTimestamp() });
      transaction.update(aliceRef, {
        followingCount: increment(1),
        followingCountOperation: { action: 'follow', targetUid, actorId: 'alice' },
      });
      transaction.update(targetRef, { followersCount: target.data().followersCount + 1 });
    });
  }

  await Promise.all([follow('bob'), follow('carol')]);
  assert.equal((await getDoc(doc(aliceDb, 'users', 'alice'))).data().followingCount, 2);
  assert.equal((await getDoc(doc(aliceDb, 'users', 'alice', 'following', 'bob'))).exists(), true);
  assert.equal((await getDoc(doc(aliceDb, 'users', 'alice', 'following', 'carol'))).exists(), true);
  assert.equal((await getDoc(doc(aliceDb, 'users', 'bob'))).data().followersCount, 1);
  assert.equal((await getDoc(doc(aliceDb, 'users', 'carol'))).data().followersCount, 1);
});

test('counter updates without matching operations are rejected for posts and comments', async () => {
  await seedUser('alice');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const aliceRef = doc(aliceDb, 'users', 'alice');
  const postRef = doc(aliceDb, 'posts', 'post-without-comments');

  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'posts', 'post-without-comments'), {
      type: 'post',
      content: 'Post seeded without comments',
      user: profile('alice'),
      likesCount: 0,
      commentsCount: 0,
    });
  });

  await assertFails(updateDoc(aliceRef, { followingCount: 1 }));
  await assertFails(updateDoc(aliceRef, { postsCount: 1 }));
  await assertFails(updateDoc(postRef, { commentsCount: 1 }));
  await assertFails(updateDoc(aliceRef, { followersCount: 1 }));

  assert.equal((await getDoc(aliceRef)).data().followingCount, 0);
  assert.equal((await getDoc(aliceRef)).data().postsCount, 0);
  assert.equal((await getDoc(postRef)).data().commentsCount, 0);
});

test('admins cannot bypass followingCount or postsCount operation pairing', async () => {
  await seedUser('alice');
  await seedUser('admin');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const adminDb = testEnv.authenticatedContext('admin', { admin: true }).firestore();

  await assertFails(updateDoc(doc(aliceDb, 'users', 'alice'), { followingCount: 1 }));
  await assertFails(updateDoc(doc(aliceDb, 'users', 'alice'), { postsCount: 1 }));
  await assertFails(updateDoc(doc(adminDb, 'users', 'alice'), { followingCount: 1 }));
  await assertFails(updateDoc(doc(adminDb, 'users', 'alice'), { postsCount: 1 }));
  await assertFails(updateDoc(doc(adminDb, 'users', 'admin'), { followingCount: 1 }));
  await assertFails(updateDoc(doc(adminDb, 'users', 'admin'), { postsCount: 1 }));

  await assertFails(updateDoc(doc(aliceDb, 'users', 'alice'), {
    followingCount: 1,
    followingCountOperation: { action: 'follow', targetUid: 'bob', actorId: 'alice' },
  }));
  await assertFails(updateDoc(doc(aliceDb, 'users', 'alice'), {
    postsCount: 1,
    postsCountOperation: { action: 'create', postId: 'missing-post', actorId: 'alice' },
  }));
  assert.equal((await getDoc(doc(aliceDb, 'users', 'alice'))).data().followingCount, 0);
  assert.equal((await getDoc(doc(aliceDb, 'users', 'alice'))).data().postsCount, 0);
});

test('post creation and staged deletion require the matching postsCount transition', async () => {
  await seedUser('alice', 'influencer');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const userRef = doc(aliceDb, 'users', 'alice');
  const postRef = doc(aliceDb, 'posts', 'counted-post');
  const postData = {
    type: 'post', content: 'Counted post', createdAt: serverTimestamp(),
    likesCount: 0, commentsCount: 0,
  };

  await assertFails(setDoc(postRef, { ...postData, user: profile('alice', { role: 'influencer' }) }));
  assert.equal((await getDoc(userRef)).data().postsCount, 0);
  await createPostWithCount(aliceDb, 'alice', 'counted-post', postData);
  assert.equal((await getDoc(userRef)).data().postsCount, 1);

  await assertSucceeds(updateDoc(postRef, { deleting: true }));
  await assertFails(deleteDoc(postRef));
  assert.ok((await getDoc(postRef)).exists());
  assert.equal((await getDoc(userRef)).data().postsCount, 1);

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    const [postSnapshot, userSnapshot] = await Promise.all([
      transaction.get(postRef), transaction.get(userRef),
    ]);
    assert.equal(postSnapshot.data().deleting, true);
    transaction.delete(postRef);
    transaction.update(userRef, {
      postsCount: increment(-1),
      postsCountOperation: { action: 'delete', postId: 'counted-post', actorId: 'alice' },
    });
  }));
  assert.equal((await getDoc(postRef)).exists(), false);
  assert.equal((await getDoc(userRef)).data().postsCount, 0);
});

test('admins may delete another author post only with the paired author postsCount update', async () => {
  await seedUser('owner', 'influencer');
  await seedUser('admin');
  const ownerDb = testEnv.authenticatedContext('owner').firestore();
  const adminDb = testEnv.authenticatedContext('admin', { admin: true }).firestore();
  const ownerRef = doc(adminDb, 'users', 'owner');
  const postRef = doc(adminDb, 'posts', 'owner-post');

  await createPostWithCount(ownerDb, 'owner', 'owner-post', {
    type: 'post', content: 'Owned post', createdAt: serverTimestamp(), likesCount: 0, commentsCount: 0,
  });
  await assertSucceeds(updateDoc(doc(ownerDb, 'posts', 'owner-post'), { deleting: true }));
  await assertFails(deleteDoc(postRef));
  assert.equal((await getDoc(ownerRef)).data().postsCount, 1);

  await assertSucceeds(runTransaction(adminDb, async (transaction) => {
    const [postSnapshot, ownerSnapshot] = await Promise.all([
      transaction.get(postRef), transaction.get(ownerRef),
    ]);
    assert.equal(postSnapshot.data().deleting, true);
    transaction.delete(postRef);
    transaction.update(ownerRef, {
      postsCount: increment(-1),
      postsCountOperation: { action: 'delete', postId: 'owner-post', actorId: 'admin' },
    });
  }));
  assert.equal((await getDoc(postRef)).exists(), false);
  assert.equal((await getDoc(ownerRef)).data().postsCount, 0);
});

test('concurrent post creation transactions increment postsCount independently', async () => {
  await seedUser('influencer', 'influencer');
  const db = testEnv.authenticatedContext('influencer').firestore();
  const postData = (content) => ({
    type: 'post', content, createdAt: serverTimestamp(), likesCount: 0, commentsCount: 0,
  });

  await Promise.all([
    createPostWithCount(db, 'influencer', 'concurrent-post-a', postData('A')),
    createPostWithCount(db, 'influencer', 'concurrent-post-b', postData('B')),
  ]);

  assert.equal((await getDoc(doc(db, 'users', 'influencer'))).data().postsCount, 2);
  assert.ok((await getDoc(doc(db, 'posts', 'concurrent-post-a'))).exists());
  assert.ok((await getDoc(doc(db, 'posts', 'concurrent-post-b'))).exists());
});

test('a valid client comment transaction creates and deletes the comment with its counter', async () => {
  await seedUser('alice');
  await seedUser('bob');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const postRef = doc(aliceDb, 'posts', 'comment-transaction-post');
  const commentRef = doc(aliceDb, 'posts', 'comment-transaction-post', 'comments', 'alice-comment');

  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'posts', 'comment-transaction-post'), {
      type: 'post',
      content: 'Comment transaction test',
      user: profile('bob'),
      likesCount: 0,
      commentsCount: 0,
    });
  });

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    const [postSnapshot, userSnapshot] = await Promise.all([
      transaction.get(postRef),
      transaction.get(doc(aliceDb, 'users', 'alice')),
    ]);
    assert.ok(postSnapshot.exists());
    assert.ok(userSnapshot.exists());
    transaction.set(commentRef, {
      text: 'Comentario de prueba',
      user: profile('alice'),
      createdAt: serverTimestamp(),
    });
    transaction.update(postRef, {
      commentsCount: increment(1),
      commentCountOperation: {
        action: 'create', commentId: commentRef.id, actorId: 'alice',
      },
    });
  }));
  assert.equal((await getDoc(commentRef)).exists(), true);
  assert.equal((await getDoc(postRef)).data().commentsCount, 1);

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    const [commentSnapshot, postSnapshot] = await Promise.all([
      transaction.get(commentRef),
      transaction.get(postRef),
    ]);
    assert.ok(commentSnapshot.exists());
    assert.ok(postSnapshot.exists());
    transaction.delete(commentRef);
    transaction.update(postRef, {
      commentsCount: increment(-1),
      commentCountOperation: {
        action: 'delete', commentId: commentRef.id, actorId: 'alice',
      },
    });
  }));
  assert.equal((await getDoc(commentRef)).exists(), false);
  assert.equal((await getDoc(postRef)).data().commentsCount, 0);
});

test('comment deletion preserves zero and does not invent a repair for positive stale counts', async () => {
  await seedUser('alice');
  await seedUser('bob');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const zeroPostRef = doc(aliceDb, 'posts', 'zero-count-post');
  const zeroCommentRef = doc(aliceDb, 'posts', 'zero-count-post', 'comments', 'alice-comment');
  const inconsistentPostRef = doc(aliceDb, 'posts', 'inconsistent-count-post');
  const inconsistentCommentRef = doc(aliceDb, 'posts', 'inconsistent-count-post', 'comments', 'alice-comment');

  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'posts', 'zero-count-post'), {
      type: 'post', content: '', user: profile('bob'), likesCount: 0, commentsCount: 0,
    });
    await setDoc(doc(db, 'posts', 'zero-count-post', 'comments', 'alice-comment'), {
      text: 'Existing comment', user: profile('alice'), createdAt: new Date(),
    });
    await setDoc(doc(db, 'posts', 'inconsistent-count-post'), {
      type: 'post', content: '', user: profile('bob'), likesCount: 0, commentsCount: 5,
    });
    await setDoc(doc(db, 'posts', 'inconsistent-count-post', 'comments', 'alice-comment'), {
      text: 'Only comment although count says five', user: profile('alice'), createdAt: new Date(),
    });
  });

  await assertFails(runTransaction(aliceDb, async (transaction) => {
    const [commentSnapshot, postSnapshot] = await Promise.all([
      transaction.get(zeroCommentRef),
      transaction.get(zeroPostRef),
    ]);
    assert.ok(commentSnapshot.exists());
    const count = Number(postSnapshot.data().commentsCount) || 0;
    transaction.delete(zeroCommentRef);
    transaction.update(zeroPostRef, { commentsCount: Math.max(0, count - 1) });
  }));
  assert.equal((await getDoc(zeroCommentRef)).exists(), true);
  assert.equal((await getDoc(zeroPostRef)).data().commentsCount, 0);

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    const [commentSnapshot, postSnapshot] = await Promise.all([
      transaction.get(zeroCommentRef),
      transaction.get(zeroPostRef),
    ]);
    assert.ok(commentSnapshot.exists());
    assert.equal(postSnapshot.data().commentsCount, 0);
    transaction.delete(zeroCommentRef);
    transaction.update(zeroPostRef, {
      commentsCount: 0,
      commentCountOperation: {
        action: 'delete', commentId: zeroCommentRef.id, actorId: 'alice',
      },
    });
  }));
  assert.equal((await getDoc(zeroCommentRef)).exists(), false);
  assert.equal((await getDoc(zeroPostRef)).data().commentsCount, 0);

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    const [commentSnapshot, postSnapshot] = await Promise.all([
      transaction.get(inconsistentCommentRef),
      transaction.get(inconsistentPostRef),
    ]);
    assert.ok(commentSnapshot.exists());
    const count = Number(postSnapshot.data().commentsCount) || 0;
    transaction.delete(inconsistentCommentRef);
    transaction.update(inconsistentPostRef, {
      commentsCount: Math.max(0, count - 1),
      commentCountOperation: {
        action: 'delete', commentId: inconsistentCommentRef.id, actorId: 'alice',
      },
    });
  }));
  assert.equal((await getDoc(inconsistentCommentRef)).exists(), false);
  assert.equal((await getDoc(inconsistentPostRef)).data().commentsCount, 4);
});

test('comment and commentsCount writes require the same real transition for users and admins', async () => {
  await seedUser('alice');
  await seedUser('bob');
  await seedUser('carol');
  await seedUser('admin', 'admin');
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'posts', 'paired-comment-post'), {
      type: 'post', content: '', user: profile('bob'), likesCount: 0, commentsCount: 0,
    });
    await setDoc(doc(db, 'posts', 'concurrent-comment-post'), {
      type: 'post', content: '', user: profile('bob'), likesCount: 0, commentsCount: 0,
    });
  });

  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const adminDb = testEnv.authenticatedContext('admin', { admin: true }).firestore();
  const postRef = doc(aliceDb, 'posts', 'paired-comment-post');
  const aliceCommentRef = doc(aliceDb, 'posts', 'paired-comment-post', 'comments', 'alice-comment');
  const adminCommentRef = doc(adminDb, 'posts', 'paired-comment-post', 'comments', 'admin-comment');

  // Either half of a create is rejected, including for an administrator.
  await assertFails(setDoc(aliceCommentRef, {
    text: 'Unpaired', user: profile('alice'), createdAt: serverTimestamp(),
  }));
  await assertFails(updateDoc(postRef, {
    commentsCount: 1,
    commentCountOperation: { action: 'create', commentId: aliceCommentRef.id, actorId: 'alice' },
  }));
  await assertFails(setDoc(doc(adminDb, 'posts', 'paired-comment-post', 'comments', 'unpaired-admin'), {
    text: 'Unpaired admin', user: profile('admin'), createdAt: serverTimestamp(),
  }));
  await assertFails(updateDoc(doc(adminDb, 'posts', 'paired-comment-post'), {
    commentsCount: 1,
    commentCountOperation: { action: 'create', commentId: 'unpaired-admin', actorId: 'admin' },
  }));

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    transaction.set(aliceCommentRef, {
      text: 'Paired', user: profile('alice'), createdAt: serverTimestamp(),
    });
    transaction.update(postRef, {
      commentsCount: increment(1),
      commentCountOperation: { action: 'create', commentId: aliceCommentRef.id, actorId: 'alice' },
    });
  }));
  assert.equal((await getDoc(postRef)).data().commentsCount, 1);

  // Reusing the ID cannot create a second event or overwrite the existing comment.
  await assertFails(runTransaction(aliceDb, async (transaction) => {
    transaction.set(aliceCommentRef, {
      text: 'Duplicate', user: profile('alice'), createdAt: serverTimestamp(),
    });
    transaction.update(postRef, {
      commentsCount: increment(1),
      commentCountOperation: { action: 'create', commentId: aliceCommentRef.id, actorId: 'alice' },
    });
  }));
  assert.equal((await getDoc(postRef)).data().commentsCount, 1);

  // A comment delete alone and a counter decrement alone are both rejected.
  await assertFails(deleteDoc(aliceCommentRef));
  await assertFails(updateDoc(postRef, {
    commentsCount: increment(-1),
    commentCountOperation: { action: 'delete', commentId: aliceCommentRef.id, actorId: 'alice' },
  }));
  await assertFails(deleteDoc(doc(adminDb, 'posts', 'paired-comment-post', 'comments', 'alice-comment')));

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    transaction.delete(aliceCommentRef);
    transaction.update(postRef, {
      commentsCount: increment(-1),
      commentCountOperation: { action: 'delete', commentId: aliceCommentRef.id, actorId: 'alice' },
    });
  }));
  assert.equal((await getDoc(postRef)).data().commentsCount, 0);

  // Repeating the same deletion cannot consume the count twice.
  await assertFails(runTransaction(aliceDb, async (transaction) => {
    transaction.delete(aliceCommentRef);
    transaction.update(postRef, {
      commentsCount: 0,
      commentCountOperation: { action: 'delete', commentId: aliceCommentRef.id, actorId: 'alice' },
    });
  }));
  assert.equal((await getDoc(postRef)).data().commentsCount, 0);

  // Admins may delete another user's comment only with the corresponding event.
  await assertSucceeds(runTransaction(adminDb, async (transaction) => {
    transaction.set(adminCommentRef, {
      text: 'Admin comment', user: profile('admin', { role: 'admin' }), createdAt: serverTimestamp(),
    });
    transaction.update(doc(adminDb, 'posts', 'paired-comment-post'), {
      commentsCount: 1,
      commentCountOperation: { action: 'create', commentId: adminCommentRef.id, actorId: 'admin' },
    });
  }));
  const aliceOwnedCommentRef = doc(adminDb, 'posts', 'paired-comment-post', 'comments', 'alice-owned-comment');
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'posts', 'paired-comment-post', 'comments', 'alice-owned-comment'), {
      text: 'Historical', user: profile('alice'), createdAt: new Date(),
    });
  });
  await assertFails(updateDoc(doc(adminDb, 'posts', 'paired-comment-post'), {
    commentsCount: 0,
    commentCountOperation: {
      action: 'delete', commentId: aliceOwnedCommentRef.id, actorId: 'admin',
    },
  }));
  await assertSucceeds(runTransaction(adminDb, async (transaction) => {
    transaction.delete(aliceOwnedCommentRef);
    transaction.update(doc(adminDb, 'posts', 'paired-comment-post'), {
      commentsCount: 0,
      commentCountOperation: { action: 'delete', commentId: aliceOwnedCommentRef.id, actorId: 'admin' },
    });
  }));
  assert.equal((await getDoc(doc(adminDb, 'posts', 'paired-comment-post'))).data().commentsCount, 0);

  // Concurrent transactions serialize on the parent post; retries keep both
  // distinct comment events and the aggregate increment.
  const carolDb = testEnv.authenticatedContext('carol').firestore();
  const concurrentPostRef = doc(aliceDb, 'posts', 'concurrent-comment-post');
  const aliceConcurrentRef = doc(aliceDb, 'posts', 'concurrent-comment-post', 'comments', 'alice');
  const carolConcurrentRef = doc(carolDb, 'posts', 'concurrent-comment-post', 'comments', 'carol');
  const createConcurrentComment = (db, commentRef, authorId) => runTransaction(db, async (transaction) => {
    const postRef = doc(db, 'posts', 'concurrent-comment-post');
    await transaction.get(postRef);
    transaction.set(commentRef, {
      text: `Concurrent ${authorId}`, user: profile(authorId), createdAt: serverTimestamp(),
    });
    transaction.update(postRef, {
      commentsCount: increment(1),
      commentCountOperation: { action: 'create', commentId: commentRef.id, actorId: authorId },
    });
  });
  await Promise.all([
    assertSucceeds(createConcurrentComment(aliceDb, aliceConcurrentRef, 'alice')),
    assertSucceeds(createConcurrentComment(carolDb, carolConcurrentRef, 'carol')),
  ]);
  assert.equal((await getDoc(concurrentPostRef)).data().commentsCount, 2);
  assert.equal((await getDocs(collection(aliceDb, 'posts', 'concurrent-comment-post', 'comments'))).size, 2);
});

test('comment creation cannot race a post deletion and deleting-post cleanup resumes in bounded batches', async () => {
  await seedUser('alice');
  await seedUser('bob');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const bobDb = testEnv.authenticatedContext('bob').firestore();

  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    for (const [postId, count] of [
      ['empty-cleanup-post', 0],
      ['small-cleanup-post', 2],
      ['batch-450-post', 450],
      ['batch-451-post', 451],
    ]) {
      await setDoc(doc(db, 'posts', postId), {
        type: 'post', content: '', user: profile('bob'), likesCount: 0, commentsCount: count,
      });
    }
    await setDoc(doc(db, 'posts', 'deleting-race-post'), {
      type: 'post', content: '', user: profile('bob'), likesCount: 0, commentsCount: 0,
    });
  });

  await seedComments('small-cleanup-post', 2);
  await seedComments('batch-450-post', 450);
  await seedComments('batch-451-post', 451);

  const racePostRef = doc(aliceDb, 'posts', 'deleting-race-post');
  const raceCommentRef = doc(aliceDb, 'posts', 'deleting-race-post', 'comments', 'late-comment');
  await assertFails(runTransaction(aliceDb, async (transaction) => {
    transaction.set(raceCommentRef, {
      text: 'Must not race deletion', user: profile('alice'), createdAt: serverTimestamp(),
    });
    transaction.update(racePostRef, {
      deleting: true,
      commentsCount: 1,
      commentCountOperation: { action: 'create', commentId: raceCommentRef.id, actorId: 'alice' },
    });
  }));
  assert.equal((await getDoc(raceCommentRef)).exists(), false);

  for (const postId of ['empty-cleanup-post', 'small-cleanup-post', 'batch-450-post', 'batch-451-post']) {
    await updateDoc(doc(bobDb, 'posts', postId), { deleting: true });
  }

  assert.equal(await deleteCommentsInBatches(
    bobDb,
    collection(bobDb, 'posts', 'empty-cleanup-post', 'comments'),
  ), 0);
  assert.equal(await deleteCommentsInBatches(
    bobDb,
    collection(bobDb, 'posts', 'small-cleanup-post', 'comments'),
  ), 1);
  assert.equal(await deleteCommentsInBatches(
    bobDb,
    collection(bobDb, 'posts', 'batch-450-post', 'comments'),
  ), 1);

  const batch451Comments = collection(bobDb, 'posts', 'batch-451-post', 'comments');
  assert.equal(await deleteCommentsInBatches(bobDb, batch451Comments, 450, 1), 1);
  assert.equal((await getDocs(batch451Comments)).size, 1);
  // Retrying the same resumable scan removes the remainder without touching the post count.
  assert.equal(await deleteCommentsInBatches(bobDb, batch451Comments), 1);
  assert.equal((await getDocs(batch451Comments)).size, 0);

  for (const [postId, expectedCount] of [
    ['empty-cleanup-post', 0],
    ['small-cleanup-post', 2],
    ['batch-450-post', 450],
    ['batch-451-post', 451],
  ]) {
    assert.equal((await getDoc(doc(bobDb, 'posts', postId))).data().commentsCount, expectedCount);
  }
});

test('clients cannot create social or removed match notifications without a trusted producer', async () => {
  await seedUser('alice');
  await seedUser('bob');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();

  for (const type of ['like', 'follow', 'comment']) {
    await assertFails(setDoc(doc(aliceDb, 'users', 'bob', 'notifications', `unbacked-${type}`), {
      type,
      senderId: 'alice',
      senderName: 'User alice',
      senderAvatar: '',
      text: `Synthetic ${type} notification`,
      read: false,
      createdAt: serverTimestamp(),
    }));
  }

  const collaboratorDb = testEnv.authenticatedContext('collab', {
    collaborator: true,
  }).firestore();
  const adminDb = testEnv.authenticatedContext('admin', {
    admin: true,
  }).firestore();
  for (const db of [aliceDb, collaboratorDb, adminDb]) {
    await assertFails(setDoc(doc(db, 'users', 'bob', 'notifications', 'new-match'), {
      type: 'match',
      senderId: 'system',
      senderName: 'EFMG',
      senderAvatar: '',
      text: 'Synthetic match notification',
      read: false,
      createdAt: serverTimestamp(),
    }));
  }
});

test('notification owners can read active notifications but not historical match notifications', async () => {
  await seedUser('alice');
  await seedUser('bob');
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'users', 'bob', 'notifications', 'existing'), {
      type: 'like',
      senderId: 'alice',
      senderName: 'User alice',
      senderAvatar: '',
      text: 'le dio like a tu publicación',
      read: false,
      createdAt: new Date(),
    });
    await setDoc(doc(context.firestore(), 'users', 'bob', 'notifications', 'historical-match'), {
      type: 'match',
      senderId: 'system',
      senderName: 'EFMG',
      senderAvatar: '',
      text: 'Resultado histórico',
      read: false,
      createdAt: new Date(),
    });
  });

  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const bobDb = testEnv.authenticatedContext('bob').firestore();
  const adminDb = testEnv.authenticatedContext('admin', { admin: true }).firestore();
  const notificationsRef = collection(bobDb, 'users', 'bob', 'notifications');
  const bobNotification = doc(bobDb, 'users', 'bob', 'notifications', 'existing');
  const historicalMatch = doc(bobDb, 'users', 'bob', 'notifications', 'historical-match');

  await assertFails(getDoc(doc(aliceDb, 'users', 'bob', 'notifications', 'existing')));
  await assertSucceeds(getDoc(bobNotification));
  await assertFails(updateDoc(bobNotification, { text: 'modified' }));

  const activeNotificationsQuery = query(
    notificationsRef,
    where('type', 'in', ['like', 'comment', 'follow']),
    orderBy('createdAt', 'desc'),
    limit(50),
  );
  const activeNotifications = await assertSucceeds(getDocs(activeNotificationsQuery));
  assert.deepEqual(activeNotifications.docs.map((snapshot) => snapshot.id), ['existing']);

  const activeUnreadQuery = query(
    notificationsRef,
    where('read', '==', false),
    where('type', 'in', ['like', 'comment', 'follow']),
  );
  const activeUnread = await assertSucceeds(getDocs(activeUnreadQuery));
  assert.deepEqual(activeUnread.docs.map((snapshot) => snapshot.id), ['existing']);

  await assertSucceeds(updateDoc(bobNotification, { read: true }));
  await assertFails(getDocs(notificationsRef));
  await assertFails(getDocs(query(notificationsRef, where('read', '==', false))));
  await assertFails(getDoc(historicalMatch));
  await assertFails(updateDoc(historicalMatch, { read: true }));
  await assertFails(deleteDoc(doc(adminDb, 'users', 'bob', 'notifications', 'historical-match')));
});

test('follow service repairs either missing reciprocal relation without changing counts', async () => {
  await seedUser('alice');
  await seedUser('bob');
  await seedUser('carol');
  await seedUser('dave');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const carolDb = testEnv.authenticatedContext('carol').firestore();
  const aliceFollowing = doc(aliceDb, 'users', 'alice', 'following', 'bob');
  const bobFollower = doc(aliceDb, 'users', 'bob', 'followers', 'alice');
  const carolFollowing = doc(carolDb, 'users', 'carol', 'following', 'dave');
  const daveFollower = doc(carolDb, 'users', 'dave', 'followers', 'carol');

  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'users', 'alice', 'following', 'bob'), {
      createdAt: new Date(),
    });
    await setDoc(doc(context.firestore(), 'users', 'dave', 'followers', 'carol'), {
      createdAt: new Date(),
    });
  });

  // The UI sees this one-sided state as "following" and invokes unfollowUser.
  await assertFails(runTransaction(aliceDb, async (transaction) => {
    const [followingSnapshot, followerSnapshot, aliceSnapshot, bobSnapshot] = await Promise.all([
      transaction.get(aliceFollowing),
      transaction.get(bobFollower),
      transaction.get(doc(aliceDb, 'users', 'alice')),
      transaction.get(doc(aliceDb, 'users', 'bob')),
    ]);
    assert.ok(followingSnapshot.exists());
    assert.equal(followerSnapshot.exists(), false);
    assert.ok(aliceSnapshot.exists());
    assert.ok(bobSnapshot.exists());
    transaction.delete(aliceFollowing);
    transaction.delete(bobFollower);
    transaction.update(doc(aliceDb, 'users', 'alice'), { followingCount: 0 });
    transaction.update(doc(aliceDb, 'users', 'bob'), { followersCount: 0 });
  }));
  assert.equal((await getDoc(aliceFollowing)).exists(), true);
  assert.equal((await getDoc(bobFollower)).exists(), false);

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    const [followingSnapshot, followerSnapshot] = await Promise.all([
      transaction.get(aliceFollowing),
      transaction.get(bobFollower),
    ]);
    assert.ok(followingSnapshot.exists());
    assert.equal(followerSnapshot.exists(), false);
    transaction.set(bobFollower, { createdAt: followingSnapshot.data().createdAt });
  }));
  await assertSucceeds(runTransaction(carolDb, async (transaction) => {
    const [followingSnapshot, followerSnapshot] = await Promise.all([
      transaction.get(carolFollowing),
      transaction.get(daveFollower),
    ]);
    assert.equal(followingSnapshot.exists(), false);
    assert.ok(followerSnapshot.exists());
    transaction.set(carolFollowing, { createdAt: followerSnapshot.data().createdAt });
  }));

  assert.equal((await getDoc(bobFollower)).exists(), true);
  assert.equal((await getDoc(carolFollowing)).exists(), true);
  assert.equal((await getDoc(doc(aliceDb, 'users', 'alice'))).data().followingCount, 0);
  assert.equal((await getDoc(doc(aliceDb, 'users', 'bob'))).data().followersCount, 0);
  assert.equal((await getDoc(doc(carolDb, 'users', 'carol'))).data().followingCount, 0);
  assert.equal((await getDoc(doc(carolDb, 'users', 'dave'))).data().followersCount, 0);
});

test('removed matches and events collections deny reads and writes to every client role', async () => {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'matches', 'match-1'), { status: 'scheduled' });
    await setDoc(doc(db, 'matches', 'match-1', 'events', 'event-1'), { type: 'goal' });
  });

  const clients = [
    testEnv.unauthenticatedContext().firestore(),
    testEnv.authenticatedContext('alice').firestore(),
    testEnv.authenticatedContext('collab', { collaborator: true }).firestore(),
    testEnv.authenticatedContext('admin', { admin: true }).firestore(),
  ];

  for (const db of clients) {
    const matchRef = doc(db, 'matches', 'match-1');
    const eventRef = doc(db, 'matches', 'match-1', 'events', 'event-1');

    await assertFails(getDoc(matchRef));
    await assertFails(getDocs(collection(db, 'matches')));
    await assertFails(getDoc(eventRef));
    await assertFails(getDocs(collection(db, 'matches', 'match-1', 'events')));
    await assertFails(setDoc(doc(db, 'matches', 'new-match'), { status: 'scheduled' }));
    await assertFails(setDoc(doc(db, 'matches', 'match-1', 'events', 'new-event'), { type: 'goal' }));
    await assertFails(updateDoc(matchRef, { status: 'finished' }));
    await assertFails(updateDoc(eventRef, { type: 'card' }));
    await assertFails(deleteDoc(matchRef));
    await assertFails(deleteDoc(eventRef));
  }

  const adminDb = testEnv.authenticatedContext('admin', { admin: true }).firestore();
  await assertSucceeds(setDoc(doc(adminDb, 'teams', 'team-1'), { name: 'Lobas' }));
  const collaboratorDb = testEnv.authenticatedContext('collab', {
    collaborator: true,
  }).firestore();
  await assertFails(setDoc(doc(collaboratorDb, 'teams', 'team-2'), { name: 'Rivales' }));
});

test('post creation must use the authenticated author profile', async () => {
  await seedUser('alice', 'influencer');
  await seedUser('bob');
  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const validPost = {
    type: 'post',
    content: 'Hola',
    user: profile('alice', { role: 'influencer' }),
    createdAt: serverTimestamp(),
    likesCount: 0,
    commentsCount: 0,
  };

  await assertSucceeds(createPostWithCount(aliceDb, 'alice', 'alice-post', validPost));
  await assertFails(runTransaction(aliceDb, async (transaction) => {
    const aliceRef = doc(aliceDb, 'users', 'alice');
    const aliceSnapshot = await transaction.get(aliceRef);
    transaction.set(doc(aliceDb, 'posts', 'spoofed-post'), {
      ...validPost,
      user: profile('bob'),
    });
    transaction.update(aliceRef, {
      postsCount: increment(1),
      postsCountOperation: { action: 'create', postId: 'spoofed-post', actorId: 'alice' },
    });
    assert.ok(aliceSnapshot.exists());
  }));
  assert.equal((await getDoc(doc(aliceDb, 'users', 'alice'))).data().postsCount, 1);
});

test('only admin and influencer profiles can create posts and reels', async () => {
  await seedUser('regular');
  await seedUser('collaborator', 'collaborator');
  await seedUser('influencer', 'influencer');
  await seedUser('admin', 'admin');
  await seedUser('admin-profile-without-claim', 'admin');
  await seedUser('admin-claim-with-user-profile');

  const regularDb = testEnv.authenticatedContext('regular').firestore();
  const collaboratorDb = testEnv.authenticatedContext('collaborator', {
    collaborator: true,
  }).firestore();
  const influencerDb = testEnv.authenticatedContext('influencer').firestore();
  const adminDb = testEnv.authenticatedContext('admin', {
    admin: true,
  }).firestore();
  const adminProfileWithoutClaimDb = testEnv.authenticatedContext(
    'admin-profile-without-claim',
  ).firestore();
  const adminClaimWithUserProfileDb = testEnv.authenticatedContext(
    'admin-claim-with-user-profile',
    { admin: true },
  ).firestore();

  function postFor(uid, role, type) {
    return {
      type,
      content: type === 'post' ? 'Publicación autorizada' : '',
      ...(type === 'reel' ? { reelUrl: 'https://youtu.be/example' } : {}),
      user: profile(uid, { role }),
      createdAt: serverTimestamp(),
      likesCount: 0,
      commentsCount: 0,
    };
  }

  for (const type of ['post', 'reel']) {
    await assertFails(setDoc(doc(regularDb, 'posts', `regular-${type}`), postFor('regular', 'user', type)));
    await assertFails(setDoc(doc(collaboratorDb, 'posts', `collaborator-${type}`), postFor('collaborator', 'collaborator', type)));
    await assertSucceeds(createPostWithCount(influencerDb, 'influencer', `influencer-${type}`, postFor('influencer', 'influencer', type)));
    await assertSucceeds(createPostWithCount(adminDb, 'admin', `admin-${type}`, postFor('admin', 'admin', type)));
    await assertFails(setDoc(doc(adminProfileWithoutClaimDb, 'posts', `admin-profile-without-claim-${type}`), postFor('admin-profile-without-claim', 'admin', type)));
    await assertFails(setDoc(doc(adminClaimWithUserProfileDb, 'posts', `admin-claim-with-user-profile-${type}`), postFor('admin-claim-with-user-profile', 'user', type)));
  }
});

test('authenticated users retain post, comment, and like reads plus comment and like creation', async () => {
  await seedUser('alice');
  await seedUser('bob');
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'posts', 'post-1'), {
      type: 'post',
      content: 'Existing post',
      user: profile('bob'),
      likesCount: 0,
      commentsCount: 0,
    });
    await setDoc(doc(db, 'posts', 'post-1', 'comments', 'existing-comment'), {
      text: 'Existing comment',
      user: profile('bob'),
      createdAt: new Date(),
    });
    await setDoc(doc(db, 'posts', 'post-1', 'likes', 'bob'), {
      createdAt: new Date(),
    });
  });

  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const anonymousDb = testEnv.unauthenticatedContext().firestore();
  const postRef = doc(aliceDb, 'posts', 'post-1');

  await assertSucceeds(getDoc(postRef));
  await assertSucceeds(getDoc(doc(aliceDb, 'posts', 'post-1', 'comments', 'existing-comment')));
  await assertSucceeds(getDoc(doc(aliceDb, 'posts', 'post-1', 'likes', 'bob')));
  await assertFails(getDoc(doc(anonymousDb, 'posts', 'post-1')));

  const aliceCommentRef = doc(aliceDb, 'posts', 'post-1', 'comments', 'alice-comment');
  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    transaction.set(aliceCommentRef, {
      text: 'Comentario permitido',
      user: profile('alice'),
      createdAt: serverTimestamp(),
    });
    transaction.update(postRef, {
      commentsCount: increment(1),
      commentCountOperation: {
        action: 'create', commentId: aliceCommentRef.id, actorId: 'alice',
      },
    });
  }));

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    transaction.set(doc(aliceDb, 'posts', 'post-1', 'likes', 'alice'), {
      createdAt: serverTimestamp(),
    });
    transaction.update(postRef, { likesCount: increment(1) });
  }));
});

test('like create and delete must be paired with the matching post counter transition', async () => {
  await seedUser('alice');
  await seedUser('bob');
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'posts', 'post-1'), {
      type: 'post', content: '', user: profile('bob'), likesCount: 0, commentsCount: 0,
    });
    await setDoc(doc(context.firestore(), 'posts', 'post-without-counter'), {
      type: 'post', content: '', user: profile('bob'), likesCount: 0, commentsCount: 0,
    });
  });

  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const postRef = doc(aliceDb, 'posts', 'post-1');
  const likeRef = doc(aliceDb, 'posts', 'post-1', 'likes', 'alice');
  const unpairedPostRef = doc(aliceDb, 'posts', 'post-without-counter');
  const unpairedLikeRef = doc(aliceDb, 'posts', 'post-without-counter', 'likes', 'alice');

  // Either half of a positive-count like operation is rejected by itself.
  await assertFails(setDoc(unpairedLikeRef, { createdAt: serverTimestamp() }));
  await assertFails(updateDoc(unpairedPostRef, { likesCount: increment(1) }));

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    const [postSnapshot, likeSnapshot] = await Promise.all([
      transaction.get(postRef), transaction.get(likeRef),
    ]);
    assert.ok(postSnapshot.exists());
    assert.equal(likeSnapshot.exists(), false);
    transaction.set(likeRef, { createdAt: serverTimestamp() });
    transaction.update(postRef, { likesCount: increment(1) });
  }));
  assert.equal((await getDoc(postRef)).data().likesCount, 1);

  // Re-creating the same like is an update, not a second like event.
  await assertFails(runTransaction(aliceDb, async (transaction) => {
    transaction.set(likeRef, { createdAt: serverTimestamp() });
    transaction.update(postRef, { likesCount: increment(1) });
  }));
  await assertFails(updateDoc(postRef, { likesCount: increment(1) }));

  // A delete without its decrement and a decrement without its delete both fail.
  await assertFails(runTransaction(aliceDb, async (transaction) => {
    transaction.delete(likeRef);
  }));
  await assertFails(updateDoc(postRef, { likesCount: increment(-1) }));

  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    const [postSnapshot, likeSnapshot] = await Promise.all([
      transaction.get(postRef), transaction.get(likeRef),
    ]);
    assert.equal(postSnapshot.data().likesCount, 1);
    assert.ok(likeSnapshot.exists());
    transaction.delete(likeRef);
    transaction.update(postRef, { likesCount: increment(-1) });
  }));
  assert.equal((await getDoc(likeRef)).exists(), false);
  assert.equal((await getDoc(postRef)).data().likesCount, 0);

  // Repeated removal cannot decrement a second time.
  await assertFails(runTransaction(aliceDb, async (transaction) => {
    transaction.delete(likeRef);
    transaction.update(postRef, { likesCount: increment(-1) });
  }));
  assert.equal((await getDoc(postRef)).data().likesCount, 0);
});

test('a like on a zero-count historical post can be removed without going negative', async () => {
  await seedUser('alice');
  await seedUser('bob');
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'posts', 'zero-counter-post'), {
      type: 'post', content: '', user: profile('bob'), likesCount: 0, commentsCount: 0,
    });
    await setDoc(doc(db, 'posts', 'zero-counter-post', 'likes', 'alice'), {
      createdAt: new Date(),
    });
    await setDoc(doc(db, 'posts', 'stale-positive-post'), {
      type: 'post', content: '', user: profile('bob'), likesCount: 5, commentsCount: 0,
    });
    await setDoc(doc(db, 'posts', 'stale-positive-post', 'likes', 'alice'), {
      createdAt: new Date(),
    });
  });

  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const zeroPostRef = doc(aliceDb, 'posts', 'zero-counter-post');
  const zeroLikeRef = doc(aliceDb, 'posts', 'zero-counter-post', 'likes', 'alice');

  // The ordinary decrement would produce -1 and is rejected.
  await assertFails(runTransaction(aliceDb, async (transaction) => {
    transaction.delete(zeroLikeRef);
    transaction.update(zeroPostRef, { likesCount: increment(-1) });
  }));
  assert.ok((await getDoc(zeroLikeRef)).exists());

  // Reconcile the stale relation by deleting it while keeping the aggregate at zero.
  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    const [postSnapshot, likeSnapshot] = await Promise.all([
      transaction.get(zeroPostRef), transaction.get(zeroLikeRef),
    ]);
    assert.equal(postSnapshot.data().likesCount, 0);
    assert.ok(likeSnapshot.exists());
    transaction.delete(zeroLikeRef);
    transaction.update(zeroPostRef, { likesCount: 0 });
  }));
  assert.equal((await getDoc(zeroLikeRef)).exists(), false);
  assert.equal((await getDoc(zeroPostRef)).data().likesCount, 0);

  // Rules cannot reconstruct an already inconsistent aggregate from all likes;
  // a valid transition preserves the existing offset instead of inventing a repair.
  const stalePostRef = doc(aliceDb, 'posts', 'stale-positive-post');
  const staleLikeRef = doc(aliceDb, 'posts', 'stale-positive-post', 'likes', 'alice');
  await assertSucceeds(runTransaction(aliceDb, async (transaction) => {
    transaction.delete(staleLikeRef);
    transaction.update(stalePostRef, { likesCount: increment(-1) });
  }));
  assert.equal((await getDoc(stalePostRef)).data().likesCount, 4);
});

test('regular users and admins cannot bypass like-counter pairing; deleting-post cleanup is exempt', async () => {
  await seedUser('alice');
  await seedUser('bob');
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'posts', 'admin-check-post'), {
      type: 'post', content: '', user: profile('bob'), likesCount: 0, commentsCount: 0,
    });
    await setDoc(doc(db, 'posts', 'cleanup-post'), {
      type: 'post', content: '', user: profile('bob'), likesCount: 2, commentsCount: 0, deleting: true,
    });
    await setDoc(doc(db, 'posts', 'cleanup-post', 'likes', 'alice'), { createdAt: new Date() });
    await setDoc(doc(db, 'posts', 'cleanup-post', 'likes', 'carol'), { createdAt: new Date() });
  });

  const aliceDb = testEnv.authenticatedContext('alice').firestore();
  const adminDb = testEnv.authenticatedContext('admin', { admin: true }).firestore();
  const adminPostRef = doc(adminDb, 'posts', 'admin-check-post');
  const adminLikeRef = doc(adminDb, 'posts', 'admin-check-post', 'likes', 'admin');

  await assertFails(updateDoc(doc(aliceDb, 'posts', 'admin-check-post'), { likesCount: 1 }));
  await assertFails(updateDoc(adminPostRef, { likesCount: 1 }));
  await assertFails(setDoc(adminLikeRef, { createdAt: serverTimestamp() }));
  await assertSucceeds(runTransaction(adminDb, async (transaction) => {
    transaction.set(adminLikeRef, { createdAt: serverTimestamp() });
    transaction.update(adminPostRef, { likesCount: increment(1) });
  }));
  assert.equal((await getDoc(adminPostRef)).data().likesCount, 1);

  // During staged deletion the post owner/admin may remove any remaining likes
  // without changing an aggregate that will disappear with the post.
  const ownerDb = testEnv.authenticatedContext('bob').firestore();
  const cleanupPostRef = doc(ownerDb, 'posts', 'cleanup-post');
  const aliceCleanupLike = doc(ownerDb, 'posts', 'cleanup-post', 'likes', 'alice');
  const carolCleanupLike = doc(ownerDb, 'posts', 'cleanup-post', 'likes', 'carol');
  const adminCarolCleanupLike = doc(adminDb, 'posts', 'cleanup-post', 'likes', 'carol');
  await assertSucceeds(runTransaction(ownerDb, async (transaction) => {
    transaction.delete(aliceCleanupLike);
  }));
  await assertSucceeds(runTransaction(adminDb, async (transaction) => {
    transaction.delete(adminCarolCleanupLike);
  }));
  assert.equal((await getDoc(cleanupPostRef)).data().likesCount, 2);
  assert.equal((await getDoc(aliceCleanupLike)).exists(), false);
  assert.equal((await getDoc(carolCleanupLike)).exists(), false);
});

test('donation and aggregate writes remain closed until moved to a trusted backend', async () => {
  const aliceDb = testEnv.authenticatedContext('alice').firestore();

  await assertFails(setDoc(doc(aliceDb, 'predio_donations', 'donation-1'), {
    nombreDonador: 'Alice',
    monto: 100,
    createdAt: serverTimestamp(),
  }));
  await assertFails(updateDoc(doc(aliceDb, 'predio_stats', 'main'), {
    totalRaised: increment(100),
  }));
});

test('Storage allows only the authenticated owner to upload bounded image files', async () => {
  await seedUser('alice');
  await seedUser('bob');
  await seedUser('influencer', 'influencer');
  const aliceStorage = testEnv.authenticatedContext('alice').storage();
  const bobStorage = testEnv.authenticatedContext('bob').storage();
  const influencerStorage = testEnv.authenticatedContext('influencer').storage();
  const anonymousStorage = testEnv.unauthenticatedContext().storage();
  const image = new Uint8Array([1, 2, 3]);

  await assertFails(uploadBytes(
    ref(aliceStorage, 'posts/alice/image.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
  await assertFails(uploadBytes(
    ref(aliceStorage, 'posts/bob/image.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
  await assertSucceeds(uploadBytes(
    ref(influencerStorage, 'posts/influencer/authorized.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
  await assertFails(uploadBytes(
    ref(influencerStorage, 'posts/bob/not-owner.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
  await assertFails(uploadBytes(
    ref(bobStorage, 'avatars/alice/avatar.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
  await assertFails(uploadBytes(
    ref(anonymousStorage, 'posts/alice/anonymous.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
  await assertFails(uploadBytes(
    ref(influencerStorage, 'posts/influencer/not-an-image.txt'),
    image,
    { contentType: 'text/plain' },
  ));
  await assertSucceeds(uploadBytes(
    ref(aliceStorage, 'avatars/alice/profile.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
});

test('Storage post uploads require a publish role but own avatar uploads remain available', async () => {
  await seedUser('regular');
  await seedUser('collaborator', 'collaborator');
  await seedUser('influencer', 'influencer');
  await seedUser('admin', 'admin');
  await seedUser('admin-profile-without-claim', 'admin');
  await seedUser('admin-claim-with-user-profile');

  const regularStorage = testEnv.authenticatedContext('regular').storage();
  const collaboratorStorage = testEnv.authenticatedContext('collaborator', {
    collaborator: true,
  }).storage();
  const influencerStorage = testEnv.authenticatedContext('influencer').storage();
  const adminStorage = testEnv.authenticatedContext('admin', {
    admin: true,
  }).storage();
  const adminProfileWithoutClaimStorage = testEnv.authenticatedContext(
    'admin-profile-without-claim',
  ).storage();
  const adminClaimWithUserProfileStorage = testEnv.authenticatedContext(
    'admin-claim-with-user-profile',
    { admin: true },
  ).storage();
  const image = new Uint8Array([1, 2, 3]);

  await assertFails(uploadBytes(
    ref(regularStorage, 'posts/regular/regular.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
  await assertFails(uploadBytes(
    ref(collaboratorStorage, 'posts/collaborator/collaborator.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
  await assertSucceeds(uploadBytes(
    ref(influencerStorage, 'posts/influencer/influencer.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
  await assertSucceeds(uploadBytes(
    ref(adminStorage, 'posts/admin/admin.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
  await assertFails(uploadBytes(
    ref(adminProfileWithoutClaimStorage, 'posts/admin-profile-without-claim/admin.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
  await assertFails(uploadBytes(
    ref(adminClaimWithUserProfileStorage, 'posts/admin-claim-with-user-profile/admin.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
  await assertSucceeds(uploadBytes(
    ref(regularStorage, 'avatars/regular/profile.jpg'),
    image,
    { contentType: 'image/jpeg' },
  ));
});

test('family and student reads remain available while direct writes are blocked', async () => {
  await seedUser('guardian-a');
  await seedUser('guardian-b');
  await seedUser('ordinary');
  await seedFamilyModuleData();

  const linkedGuardianDb = testEnv.authenticatedContext('guardian-a').firestore();
  const unlinkedGuardianDb = testEnv.authenticatedContext('guardian-b').firestore();
  const disabledGuardianDb = testEnv.authenticatedContext('guardian-disabled').firestore();
  const ordinaryDb = testEnv.authenticatedContext('ordinary').firestore();
  const anonymousDb = testEnv.unauthenticatedContext().firestore();
  const adminDb = testEnv.authenticatedContext('admin', { admin: true }).firestore();

  await assertSucceeds(getDoc(doc(adminDb, 'families', 'family-a')));
  await assertSucceeds(getDoc(doc(adminDb, 'administrativeStudents', 'student-a')));
  await assertSucceeds(getDoc(doc(linkedGuardianDb, 'families', 'family-a')));
  await assertSucceeds(getDoc(doc(linkedGuardianDb, 'administrativeStudents', 'student-a')));
  await assertSucceeds(getDoc(doc(linkedGuardianDb, 'families', 'family-a', 'familyGuardianLinks', 'guardian-a')));
  await assertSucceeds(getDoc(doc(linkedGuardianDb, 'guardians', 'guardian-a')));

  await assertFails(getDoc(doc(unlinkedGuardianDb, 'families', 'family-a')));
  await assertFails(getDoc(doc(unlinkedGuardianDb, 'administrativeStudents', 'student-a')));
  await assertFails(getDoc(doc(linkedGuardianDb, 'families', 'family-b')));
  await assertFails(getDoc(doc(linkedGuardianDb, 'administrativeStudents', 'student-b')));
  await assertFails(getDoc(doc(disabledGuardianDb, 'families', 'family-a')));
  await assertFails(getDoc(doc(disabledGuardianDb, 'administrativeStudents', 'student-a')));
  await assertFails(getDoc(doc(anonymousDb, 'families', 'family-a')));
  await assertFails(getDoc(doc(anonymousDb, 'administrativeStudents', 'student-a')));

  await assertFails(setDoc(
    doc(ordinaryDb, 'families', 'family-a', 'familyGuardianLinks', 'ordinary'),
    {
      id: 'ordinary',
      familyId: 'family-a',
      guardianId: 'ordinary',
      relationship: 'parent',
      status: 'active',
      createdAt: serverTimestamp(),
      createdBy: 'ordinary',
    },
  ));
  await assertFails(updateDoc(
    doc(linkedGuardianDb, 'families', 'family-a', 'familyGuardianLinks', 'guardian-a'),
    { status: 'revoked' },
  ));
  await assertFails(updateDoc(
    doc(linkedGuardianDb, 'administrativeStudents', 'student-a'),
    { categoryId: 'cat2016' },
  ));
  await assertFails(updateDoc(
    doc(linkedGuardianDb, 'administrativeStudents', 'student-a'),
    { balance: 0 },
  ));
  await assertFails(getDoc(doc(linkedGuardianDb, 'familyAccounts', 'family-a')));
  await assertFails(updateDoc(doc(linkedGuardianDb, 'familyAccounts', 'family-a'), {
    balance: 0,
  }));

  await assertFails(setDoc(doc(adminDb, 'families', 'family-admin-created'), {
    id: 'family-admin-created',
    status: 'active',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    createdBy: 'admin',
  }));
  await assertFails(setDoc(doc(adminDb, 'administrativeStudents', 'student-admin-created'), {
    id: 'student-admin-created',
    familyId: 'family-a',
    firstName: 'Test',
    lastName: 'Student',
    categoryId: 'cat2017',
    status: 'active',
    enrollmentDate: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    createdBy: 'admin',
  }));

  const makeStudent = (id, familyId) => ({
    id,
    familyId,
    firstName: 'Test',
    lastName: 'Student',
    categoryId: 'cat2017',
    status: 'active',
    enrollmentDate: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    createdBy: 'admin',
  });

  await assertFails(setDoc(
    doc(adminDb, 'administrativeStudents', 'student-missing-family'),
    makeStudent('student-missing-family', 'family-missing'),
  ));
  await assertFails(setDoc(
    doc(adminDb, 'administrativeStudents', 'student-archived-family'),
    makeStudent('student-archived-family', 'family-archived'),
  ));

  const existingStudentRef = doc(adminDb, 'administrativeStudents', 'student-a');
  await assertFails(updateDoc(existingStudentRef, {
    familyId: 'family-missing',
    updatedAt: serverTimestamp(),
  }));
  await assertFails(updateDoc(existingStudentRef, {
    familyId: 'family-archived',
    updatedAt: serverTimestamp(),
  }));
  await assertFails(updateDoc(existingStudentRef, {
    familyId: 'family-b',
    updatedAt: serverTimestamp(),
  }));
  for (const change of [
    { status: 'withdrawn', withdrawalDate: new Date() },
    { enrollmentDate: new Date('2027-03-01T03:00:00Z') },
    { withdrawalDate: new Date('2027-04-01T03:00:00Z') },
    { firstName: 'Changed' },
  ]) {
    await assertFails(updateDoc(existingStudentRef, { ...change, updatedAt: serverTimestamp() }));
  }
  await assertFails(updateDoc(doc(adminDb, 'families', 'family-a'), {
    status: 'archived',
    archivedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  }));
  await assertFails(updateDoc(doc(adminDb, 'families', 'family-archived'), {
    status: 'active',
    updatedAt: serverTimestamp(),
  }));
  await assertFails(setDoc(doc(adminDb, 'families', 'family-a'), { status: 'archived' }, { merge: true }));
  await assertFails(deleteDoc(doc(adminDb, 'families', 'family-a')));
  await assertFails(deleteDoc(existingStudentRef));

  const batch = writeBatch(adminDb);
  batch.update(doc(adminDb, 'families', 'family-a'), { status: 'archived' });
  batch.update(existingStudentRef, { familyId: 'family-b' });
  await assertFails(batch.commit());
  assert.equal((await getDoc(doc(adminDb, 'families', 'family-a'))).data().status, 'active');
  assert.equal((await getDoc(existingStudentRef)).data().familyId, 'family-a');

  await assertFails(setDoc(
    doc(ordinaryDb, 'administrativeStudents', 'student-ordinary-create'),
    makeStudent('student-ordinary-create', 'family-a'),
  ));
  await assertFails(updateDoc(
    doc(ordinaryDb, 'administrativeStudents', 'student-a'),
    {
      familyId: 'family-b',
      updatedAt: serverTimestamp(),
    },
  ));
});

test('guardian profiles and family links require admin claim and valid existing references', async () => {
  await seedUser('guardian-a');
  await seedUser('guardian-b');
  await seedUser('ordinary');
  await seedFamilyModuleData();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'guardians', 'guardian-b'), {
      id: 'guardian-b',
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date(),
      createdBy: 'admin',
    });
  });

  const adminDb = testEnv.authenticatedContext('admin', { admin: true }).firestore();
  const ordinaryDb = testEnv.authenticatedContext('ordinary').firestore();
  const guardianId = 'guardian-record-b';
  const guardianRef = doc(adminDb, 'guardians', guardianId);

  await assertSucceeds(setDoc(guardianRef, {
    id: guardianId,
    firstName: 'Patricia',
    lastName: 'Gomez',
    phone: '+54 9 11 1234-5678',
    email: 'PATRICIA@example.com',
    status: 'active',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    createdBy: 'admin',
  }));
  await assertSucceeds(updateDoc(guardianRef, {
    firstName: 'Patricia Elena',
    phone: '11-1234-5678',
    email: 'patricia@example.com',
    status: 'inactive',
    updatedAt: serverTimestamp(),
  }));
  await assertSucceeds(updateDoc(guardianRef, {
    status: 'active',
    updatedAt: serverTimestamp(),
  }));
  await assertFails(getDoc(doc(ordinaryDb, 'guardians', guardianId)));

  await assertFails(setDoc(doc(adminDb, 'guardians', 'guardian-missing-name'), {
    id: 'guardian-missing-name',
    lastName: 'Gomez',
    phone: '1112345678',
    status: 'active',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    createdBy: 'admin',
  }));
  await assertFails(setDoc(doc(adminDb, 'guardians', 'guardian-invalid-phone'), {
    id: 'guardian-invalid-phone',
    firstName: 'Patricia',
    lastName: 'Gomez',
    phone: 'call-me',
    status: 'active',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    createdBy: 'admin',
  }));
  await assertFails(setDoc(doc(adminDb, 'guardians', 'guardian-invalid-email'), {
    id: 'guardian-invalid-email',
    firstName: 'Patricia',
    lastName: 'Gomez',
    phone: '1112345678',
    email: 'not-an-email',
    status: 'active',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    createdBy: 'admin',
  }));
  await assertFails(setDoc(doc(adminDb, 'guardians', 'guardian-extra-family-field'), {
    id: 'guardian-extra-family-field',
    firstName: 'Patricia',
    lastName: 'Gomez',
    phone: '1112345678',
    familyId: 'family-a',
    status: 'active',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    createdBy: 'admin',
  }));
  await assertFails(setDoc(doc(ordinaryDb, 'guardians', 'ordinary'), {
    id: 'ordinary',
    firstName: 'Ordinary',
    lastName: 'User',
    phone: '1112345678',
    status: 'active',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    createdBy: 'ordinary',
  }));
  await assertFails(updateDoc(doc(ordinaryDb, 'guardians', guardianId), {
    status: 'disabled',
    updatedAt: serverTimestamp(),
  }));
  await assertSucceeds(updateDoc(doc(adminDb, 'guardians', 'guardian-b'), {
    status: 'disabled',
    updatedAt: serverTimestamp(),
  }));
  await assertSucceeds(updateDoc(doc(adminDb, 'guardians', 'guardian-b'), {
    status: 'active',
    updatedAt: serverTimestamp(),
  }));

  const linkRef = doc(adminDb, 'families', 'family-a', 'familyGuardianLinks', 'guardian-b');
  const validLink = {
    id: 'guardian-b',
    familyId: 'family-a',
    guardianId: 'guardian-b',
    relationship: 'parent',
    status: 'active',
    createdAt: serverTimestamp(),
    createdBy: 'admin',
  };
  await assertSucceeds(setDoc(linkRef, validLink));
  await assertFails(setDoc(
    doc(ordinaryDb, 'families', 'family-a', 'familyGuardianLinks', 'guardian-b'),
    validLink,
  ));
  await assertSucceeds(updateDoc(linkRef, { status: 'revoked' }));
  await assertFails(updateDoc(
    doc(ordinaryDb, 'families', 'family-a', 'familyGuardianLinks', 'guardian-b'),
    { status: 'active' },
  ));

  await assertFails(setDoc(
    doc(ordinaryDb, 'families', 'family-a', 'familyGuardianLinks', 'ordinary'),
    {
      ...validLink,
      id: 'ordinary',
      guardianId: 'ordinary',
      createdBy: 'ordinary',
    },
  ));
  await assertFails(setDoc(
    doc(adminDb, 'families', 'missing-family', 'familyGuardianLinks', 'guardian-b'),
    { ...validLink, familyId: 'missing-family' },
  ));
  await assertFails(setDoc(
    doc(adminDb, 'families', 'family-a', 'familyGuardianLinks', 'missing-guardian'),
    { ...validLink, id: 'missing-guardian', guardianId: 'missing-guardian' },
  ));
  await assertFails(setDoc(
    doc(adminDb, 'families', 'family-a', 'familyGuardianLinks', 'guardian-b-mismatch'),
    { ...validLink, id: 'guardian-b-mismatch' },
  ));
  await assertFails(updateDoc(linkRef, {
    guardianId: 'ordinary',
  }));

  const disabledGuardianLinkRef = doc(
    adminDb,
    'families',
    'family-a',
    'familyGuardianLinks',
    'guardian-disabled',
  );
  await assertFails(setDoc(disabledGuardianLinkRef, {
    id: 'guardian-disabled',
    familyId: 'family-a',
    guardianId: 'guardian-disabled',
    relationship: 'parent',
    status: 'active',
    createdAt: serverTimestamp(),
    createdBy: 'admin',
  }));
});

test('financial collections are admin-readable and deny every client write', async () => {
  const collections = [
    'feeSchedules',
    'charges',
    'payments',
    'paymentAllocations',
    'paymentReversals',
    'paymentAllocationReversals',
    'familyLedgerStates',
  ];
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    for (const collectionName of collections) {
      await setDoc(doc(db, collectionName, 'existing'), { amountCents: 1_000 });
    }
  });

  const adminDb = testEnv.authenticatedContext('admin', { admin: true }).firestore();
  const ordinaryDb = testEnv.authenticatedContext('ordinary').firestore();
  const adminWithoutClaimDb = testEnv.authenticatedContext('admin-profile').firestore();
  const anonymousDb = testEnv.unauthenticatedContext().firestore();

  for (const collectionName of collections) {
    const adminRef = doc(adminDb, collectionName, 'existing');
    const ordinaryRef = doc(ordinaryDb, collectionName, 'existing');
    const adminWithoutClaimRef = doc(adminWithoutClaimDb, collectionName, 'existing');
    const anonymousRef = doc(anonymousDb, collectionName, 'existing');

    await assertSucceeds(getDoc(adminRef));
    await assertSucceeds(getDocs(collection(adminDb, collectionName)));
    await assertFails(getDoc(ordinaryRef));
    await assertFails(getDocs(collection(ordinaryDb, collectionName)));
    await assertFails(getDoc(adminWithoutClaimRef));
    await assertFails(getDoc(anonymousRef));

    await assertFails(setDoc(doc(adminDb, collectionName, 'admin-created'), {
      amountCents: 1,
    }));
    await assertFails(updateDoc(adminRef, { amountCents: 2_000 }));
    await assertFails(deleteDoc(adminRef));
    await assertFails(setDoc(doc(ordinaryDb, collectionName, 'ordinary-created'), {
      amountCents: 1,
    }));
    await assertFails(updateDoc(ordinaryRef, { amountCents: 2_000 }));
    await assertFails(deleteDoc(ordinaryRef));
  }
});
