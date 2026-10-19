import {
  useState,
  useEffect,
  useRef,
  useCallback,
} from 'react';

import {
  increment,
  doc,
  onSnapshot,
  serverTimestamp,
  runTransaction,
} from 'firebase/firestore';

import {
  db,
} from '../../../firebase/config';

import {
  usePostsStore,
} from '../store/usePostsStore';

export default function useLikePost(
  postId: string,

  initialLikes: number = 0,

  userId?: string,

  _postOwnerId?: string
) {

  // =========================
  // STORES
  // =========================
  const updateLikes =
    usePostsStore(
      (state) =>
        state.updateLikes
    );

  // =========================
  // LOCAL STATE
  // =========================
  const [liked, setLiked] =
    useState(false);

  const [likes, setLikes] =
    useState(initialLikes);

  // =========================
  // SYNC INITIAL LIKES
  // =========================
  useEffect(() => {

    setLikes(
      initialLikes
    );

  }, [
    initialLikes,
  ]);

  // =========================
  // REFS
  // =========================
  const processingRef =
    useRef(false);

  const likeSnapshotVersionRef =
    useRef(0);

  // =========================
  // REALTIME LIKE STATUS
  // =========================
  useEffect(() => {

    if (!userId) {
      return;
    }

    const likeRef = doc(
      db,
      'posts',
      postId,
      'likes',
      userId
    );

    const unsubscribe =
      onSnapshot(
        likeRef,
        (snapshot) => {

          likeSnapshotVersionRef.current += 1;

          setLiked(
            snapshot.exists()
          );
        }
      );

    return unsubscribe;

  }, [
    postId,
    userId,
  ]);

  // =========================
  // TOGGLE LIKE
  // =========================
  const toggleLike =
    useCallback(async () => {

      if (
        !userId ||
        processingRef.current
      ) {
        return;
      }

      processingRef.current =
        true;

      const previousLiked =
        liked;

      const previousLikes =
        likes;

      const likeSnapshotVersion =
        likeSnapshotVersionRef.current;

      const optimisticLiked =
        !previousLiked;

      const optimisticLikes =
        optimisticLiked

          ? previousLikes + 1

          : Math.max(
              0,
              previousLikes - 1
            );

      // =========================
      // OPTIMISTIC UI
      // =========================
      setLiked(
        optimisticLiked
      );

      setLikes(
        optimisticLikes
      );

      try {

        const postRef = doc(
          db,
          'posts',
          postId
        );

        const likeRef = doc(
          db,
          'posts',
          postId,
          'likes',
          userId
        );

        // =========================
        // FIREBASE TRANSACTION
        // =========================
        const result = await runTransaction(
          db,

          async (
            transaction
          ) => {

            const postSnap =
              await transaction.get(
                postRef
              );

            if (!postSnap.exists()) {
              throw new Error(
                `Post ${postId} does not exist.`
              );
            }

            if (postSnap.data().deleting === true) {
              throw new Error(
                `Post ${postId} is being deleted.`
              );
            }

            const currentLikesCount =
              Number(postSnap.data().likesCount) || 0;

            const likeSnap =
              await transaction.get(
                likeRef
              );

            const alreadyLiked =
              likeSnap.exists();

            // =========================
            // REMOVE LIKE
            // =========================
            if (
              alreadyLiked
            ) {

              const nextLikesCount =
                Math.max(0, currentLikesCount - 1);

              transaction.delete(
                likeRef
              );

              transaction.update(
                postRef,
                {
                  likesCount:
                    nextLikesCount,
                }
              );

              return {
                liked: false,
                transitionedToLiked: false,
                likesCount: nextLikesCount,
              };
            }

            // =========================
            // ADD LIKE
            // =========================
            transaction.set(
              likeRef,
              {
                createdAt:
                  serverTimestamp(),
              }
            );

            transaction.update(
              postRef,
              {
                likesCount:
                  increment(1),
              }
            );

            return {
              liked: true,
              transitionedToLiked: true,
              likesCount: currentLikesCount + 1,
            };
          }
        );

        setLiked(result.liked);
        setLikes(result.likesCount);
        updateLikes(postId, result.likesCount);

      } catch (error) {

        console.log(
          'LIKE ERROR:',
          error
        );

        // =========================
        // ROLLBACK
        // =========================
        if (
          likeSnapshotVersionRef.current === likeSnapshotVersion
        ) {
          setLiked(
            previousLiked
          );
        }

        setLikes(
          usePostsStore
            .getState()
            .posts.find(
              (post) => post.id === postId
            )?.likesCount ?? initialLikes
        );

      } finally {

        processingRef.current =
          false;
      }

    }, [

      liked,

      likes,

      initialLikes,

      postId,

      updateLikes,

      userId,
    ]);

  return {

    liked,

    likes,

    toggleLike,
  };
}
