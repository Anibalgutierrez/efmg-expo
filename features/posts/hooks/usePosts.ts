import {
  useEffect,
  useState,
  useCallback,
  useRef,
  useMemo,
} from 'react';

import {
  collection,
  query,
  orderBy,
  limit,
  getDocs,
  startAfter,
  DocumentData,
  QueryDocumentSnapshot,
  onSnapshot,
} from 'firebase/firestore';

import {
  db,
} from '../../../firebase/config';

import {
  Post,
} from '../types/post.types';

import {
  usePostsStore,
} from '../store/usePostsStore';

import useImagePrefetch
from './useImagePrefetch';

const PAGE_SIZE = 10;
const PREFETCH_POST_COUNT = 3;

export default function usePosts(
  {
    prefetchImages = true,
    prefetchStartIndex = 0,
  }: {
    prefetchImages?: boolean;
    prefetchStartIndex?: number;
  } = {}
) {

  const posts =
    usePostsStore(
      (state) => state.posts,
    );

  const setPosts =
    usePostsStore(
      (state) => state.setPosts,
    );

  const appendPosts =
    usePostsStore(
      (state) => state.appendPosts,
    );

  const [
    loading,
    setLoading,
  ] = useState(
    true,
  );

  const [
    loadingMore,
    setLoadingMore,
  ] = useState(
    false,
  );

  const [
    refreshing,
    setRefreshing,
  ] = useState(
    false,
  );

  const [
    hasMore,
    setHasMore,
  ] = useState(
    true,
  );

  const [
    subscriptionError,
    setSubscriptionError,
  ] = useState<string | null>(
    null,
  );

  const [
    subscriptionRetry,
    setSubscriptionRetry,
  ] = useState(0);

  const lastDocRef =
    useRef<
      QueryDocumentSnapshot<DocumentData>
      | null
    >(
      null,
    );

  // =========================
  // SERIALIZER
  // =========================

  const serializePosts =
    useCallback(
      (
        snapshot: any,
      ): Post[] => {

        return snapshot.docs.map(
          (
            doc: any,
          ) => ({

            id:
              doc.id,

            ...doc.data(),

          }),
        ) as Post[];
      },

      [],
    );

  // =========================
  // LOAD MORE
  // =========================

  const loadMorePosts =
    useCallback(
      async () => {

        if (
          loadingMore ||
          !hasMore ||
          !lastDocRef.current
        ) {
          return;
        }

        try {

          setLoadingMore(
            true,
          );

          const q =
            query(

              collection(
                db,
                'posts',
              ),

              orderBy(
                'createdAt',
                'desc',
              ),

              startAfter(
                lastDocRef.current,
              ),

              limit(
                PAGE_SIZE,
              ),
            );

          const snapshot =
            await getDocs(
              q,
            );

          const fetchedPosts =
            serializePosts(
              snapshot,
            );

          appendPosts(
            fetchedPosts,
          );

          lastDocRef.current =
            snapshot.docs[
              snapshot.docs.length - 1
            ] || null;

          setHasMore(

            snapshot.docs.length >=
            PAGE_SIZE,
          );

        } catch (
          error
        ) {

          console.log(
            'LOAD MORE ERROR:',
            error,
          );

        } finally {

          setLoadingMore(
            false,
          );
        }
      },

      [

        appendPosts,

        hasMore,

        loadingMore,

        serializePosts,
      ],
    );

  // =========================
  // REFRESH
  // =========================

  const refreshPosts =
    useCallback(
      async () => {

        setRefreshing(
          true,
        );

        try {

          const q =
            query(

              collection(
                db,
                'posts',
              ),

              orderBy(
                'createdAt',
                'desc',
              ),

              limit(
                PAGE_SIZE,
              ),
            );

          const snapshot =
            await getDocs(
              q,
            );

          const fetchedPosts =
            serializePosts(
              snapshot,
            );

          setPosts(
            fetchedPosts,
          );

          lastDocRef.current =
            snapshot.docs[
              snapshot.docs.length - 1
            ] || null;

          setHasMore(

            snapshot.docs.length >=
            PAGE_SIZE,
          );

        } catch (
          error
        ) {

          console.log(
            'REFRESH ERROR:',
            error,
          );

        } finally {

          setRefreshing(
            false,
          );
        }
      },

      [

        serializePosts,

        setPosts,
      ],
    );

  // =========================
  // REALTIME TOP POSTS
  // =========================

  useEffect(
    () => {

      let active = true;
      setSubscriptionError(null);

      const q =
        query(
          collection(
            db,
            'posts',
          ),
          orderBy(
            'createdAt',
            'desc',
          ),
          limit(
            PAGE_SIZE,
          ),
        );

      const unsubscribe =
        onSnapshot(
          q,
          (snapshot) => {
            if (!active) {
              return;
            }

            const fetchedPosts =
              serializePosts(
                snapshot,
              );

            setPosts(fetchedPosts);

            lastDocRef.current =
              snapshot.docs[
                snapshot.docs.length - 1
              ] || null;

            setHasMore(
              snapshot.docs.length >=
              PAGE_SIZE,
            );

            setLoading(
              false,
            );
            setSubscriptionError(null);
          },
          (error) => {
            if (!active) {
              return;
            }

            setLoading(false);
            setSubscriptionError(
              error.message || 'No se pudieron cargar las publicaciones.',
            );
          },
        );

      return () => {
        active = false;
        unsubscribe();
      };
    },
    [
      serializePosts,
      setPosts,
      subscriptionRetry,
    ],
  );
  // =========================
  // PREFETCH IMAGES
  // =========================

  const imageUrls =
    useMemo(
      () => {

        if (!prefetchImages) {
          return [];
        }

        const startIndex = Math.max(0, Math.floor(prefetchStartIndex) + 1);
        const nearbyPosts = posts.slice(
          startIndex,
          startIndex + PREFETCH_POST_COUNT,
        );

        return nearbyPosts
          .flatMap((post) => [
            ...(post.images || []).map(
              (image) => image.thumb || image.medium || image.original,
            ),
            post.type === 'reel' ? post.thumbnail : undefined,
          ])
          .filter((url): url is string => Boolean(url));
      },

      [
        posts,
        prefetchImages,
        prefetchStartIndex,
      ],
    );

  const retryImagePrefetch =
    useImagePrefetch(
      imageUrls,
    );

  const retrySubscription =
    useCallback(
      () => {
        setSubscriptionError(null);
        setLoading(posts.length === 0);
        setSubscriptionRetry((retry) => retry + 1);
        retryImagePrefetch();
      },
      [posts.length, retryImagePrefetch],
    );

  return {

    posts,

    loading,

    loadingMore,

    refreshing,

    hasMore,

    loadMorePosts,

    refreshPosts,

    subscriptionError,

    retrySubscription,
  };
}