import {
  collection,
  onSnapshot,
  orderBy,
  query,
  doc,
  getDoc,
  increment,
  runTransaction,
} from 'firebase/firestore';

import {
  db,
} from '../../firebase/config';

import {
  Post,
} from '../../features/posts/types/post.types';

const postsRef =
  collection(
    db,
    'posts'
  );

export async function createPost(
  post: Omit<Post, 'id'>
) {
  const postRef = doc(postsRef);
  const userRef = doc(db, 'users', post.user.id);

  await runTransaction(db, async (transaction) => {
    const userSnapshot = await transaction.get(userRef);

    if (!userSnapshot.exists()) {
      throw new Error(`User ${post.user.id} does not exist.`);
    }

    const userData = userSnapshot.data();
    const canonicalUser: Post['user'] = {
      id: userSnapshot.id,
      name: userData.name,
      avatar: userData.avatar,
      bio: userData.bio,
      role: userData.role,
    } as Post['user'];

    transaction.set(postRef, {
      ...post,
      user: canonicalUser,
    });

    transaction.update(userRef, {
      postsCount: increment(1),
      postsCountOperation: {
        action: 'create',
        postId: postRef.id,
        actorId: post.user.id,
      },
    });
  });
}

export function subscribeToPosts(
  callback: (
    posts: Post[]
  ) => void
) {

  const q = query(

    postsRef,

    orderBy(
      'createdAt',
      'desc'
    )
  );

  return onSnapshot(
    q,
    (snapshot) => {

      const posts: Post[] =

        snapshot.docs.map(
          (doc) => ({

            id: doc.id,

            ...doc.data(),
          })
        ) as Post[];

      callback(posts);
    }
  );
}

export async function getPost(
  postId: string
) {

  const postRef = doc(
    db,
    'posts',
    postId
  );

  const snapshot =
    await getDoc(
      postRef
    );

  if (
    !snapshot.exists()
  ) {
    return null;
  }

  return {

    id: snapshot.id,

    ...snapshot.data(),

  } as Post;
}
