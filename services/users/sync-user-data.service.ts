import {
  collection,
  collectionGroup,
  doc,
  documentId,
  DocumentReference,
  DocumentSnapshot,
  getDocs,
  limit,
  orderBy,
  query,
  Query,
  QueryDocumentSnapshot,
  runTransaction,
  startAfter,
  where,
} from 'firebase/firestore';

import {
  db,
} from '../../firebase/config';

const PAGE_SIZE = 150;

type SnapshotDocument = QueryDocumentSnapshot;

type SyncResult = {
  complete: boolean;
  error?: unknown;
};

export async function syncUserData(
  userId: string
): Promise<SyncResult> {
  const userRef = docRefForUser(userId);

  try {
    const postsQuery = query(
      collection(db, 'posts'),
      where('user.id', '==', userId),
      orderBy(documentId())
    );

    await syncQueryInPages(postsQuery, userRef, userId);

    const commentsQuery = query(
      collectionGroup(db, 'comments'),
      where('user.id', '==', userId),
      orderBy(documentId())
    );

    await syncQueryInPages(commentsQuery, userRef, userId);

    return { complete: true };
  } catch (error) {
    return {
      complete: false,
      error,
    };
  }
}

async function syncQueryInPages(
  sourceQuery: Query,
  userRef: DocumentReference,
  userId: string
) {
  let lastDocument: SnapshotDocument | undefined;

  while (true) {
    const pageQuery = lastDocument
      ? query(sourceQuery, startAfter(lastDocument), limit(PAGE_SIZE))
      : query(sourceQuery, limit(PAGE_SIZE));

    const page = await getDocs(pageQuery);

    if (page.empty) {
      return;
    }

    await syncPage(page.docs, userRef, userId);

    lastDocument = page.docs[page.docs.length - 1];

    if (page.size < PAGE_SIZE) {
      return;
    }
  }
}

async function syncPage(
  documents: SnapshotDocument[],
  userRef: DocumentReference,
  userId: string
) {
  await runTransaction(db, async (transaction) => {
    const userSnapshot = await transaction.get(userRef);

    if (!userSnapshot.exists()) {
      throw new Error(`User ${userId} does not exist.`);
    }

    const canonicalUser = userSnapshot.data();
    const profile = {
      name: canonicalUser.name,
      avatar: canonicalUser.avatar ?? '',
      bio: canonicalUser.bio ?? '',
    };

    const currentDocuments = await Promise.all(
      documents.map((document) => transaction.get(document.ref))
    );

    currentDocuments.forEach((documentSnapshot: DocumentSnapshot, index) => {
      if (!documentSnapshot.exists()) {
        return;
      }

      const currentUser = documentSnapshot.data()?.user;
      if (currentUser?.id !== userId) {
        return;
      }

      const changes: Record<string, string> = {};

      if (currentUser.name !== profile.name) {
        changes['user.name'] = profile.name;
      }

      if ((currentUser.avatar ?? '') !== profile.avatar) {
        changes['user.avatar'] = profile.avatar;
      }

      if ((currentUser.bio ?? '') !== profile.bio) {
        changes['user.bio'] = profile.bio;
      }

      if (Object.keys(changes).length > 0) {
        transaction.update(documents[index].ref, changes);
      }
    });
  });
}

function docRefForUser(userId: string): DocumentReference {
  return doc(db, 'users', userId);
}
