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

  const mergePosts =
    usePostsStore(
      (state) => state.mergePosts,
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

  const hasAdditionalPagesRef =
    useRef(false);

  const loadingMoreRef =
    useRef(false);

  const paginationRevisionRef =
    useRef(0);

  const refreshRequestIdRef =
    useRef(0);

  const listenerPostVersionsRef =
    useRef(new Map<string, number>());

  const refreshPostVersionsRef =
    useRef(new Map<number, Map<string, number>>());

  const lifecycleRef =
    useRef<object | null>(null);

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

        const lifecycle =
          lifecycleRef.current;

        if (
          !lifecycle ||
          loadingMoreRef.current ||
          loadingMore ||
          !hasMore ||
          !lastDocRef.current
        ) {
          return;
        }

        loadingMoreRef.current = true;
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

          if (
            lifecycleRef.current !== lifecycle
          ) {
            return;
          }

          const fetchedPosts =
            serializePosts(
              snapshot,
            );

          appendPosts(
            fetchedPosts,
          );

          if (snapshot.docs.length > 0) {
            hasAdditionalPagesRef.current = true;
            lastDocRef.current =
              snapshot.docs[snapshot.docs.length - 1];
          }

          setHasMore(

            snapshot.docs.length >=
            PAGE_SIZE,
          );
          paginationRevisionRef.current += 1;

        } catch (
          error
        ) {

          if (
            lifecycleRef.current === lifecycle
          ) {
            console.log(
              'LOAD MORE ERROR:',
              error,
            );
          }

        } finally {

          if (
            lifecycleRef.current === lifecycle
          ) {
            loadingMoreRef.current = false;
            setLoadingMore(
              false,
            );
          }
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

        const lifecycle =
          lifecycleRef.current;

        if (!lifecycle) {
          return;
        }

        const requestId =
          ++refreshRequestIdRef.current;

        const postVersionsAtStart =
          new Map(listenerPostVersionsRef.current);

        refreshPostVersionsRef.current.set(
          requestId,
          postVersionsAtStart,
        );

        const paginationRevision =
          paginationRevisionRef.current;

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

          if (
            lifecycleRef.current !== lifecycle
          ) {
            return;
          }

          const fetchedPosts =
            serializePosts(
              snapshot,
            );

          if (
            requestId !== refreshRequestIdRef.current
          ) {
            return;
          }

          const postsUnchangedByListener =
            fetchedPosts.filter(
              (post) =>
                listenerPostVersionsRef.current.get(post.id) ===
                postVersionsAtStart.get(post.id),
            );

          mergePosts(
            postsUnchangedByListener,
          );

          if (
            requestId === refreshRequestIdRef.current &&
            paginationRevision === paginationRevisionRef.current &&
            !hasAdditionalPagesRef.current &&
            !loadingMoreRef.current
          ) {
            lastDocRef.current =
              snapshot.docs[snapshot.docs.length - 1] || null;

            setHasMore(
              snapshot.docs.length >= PAGE_SIZE,
            );
            paginationRevisionRef.current += 1;
          }

        } catch (
          error
        ) {

          if (
            lifecycleRef.current === lifecycle
          ) {
            console.log(
              'REFRESH ERROR:',
              error,
            );
          }

        } finally {

          refreshPostVersionsRef.current.delete(
            requestId,
          );

          if (
            refreshPostVersionsRef.current.size === 0
          ) {
            listenerPostVersionsRef.current.clear();
          }

          if (
            lifecycleRef.current === lifecycle &&
            requestId === refreshRequestIdRef.current
          ) {
            setRefreshing(
              false,
            );
          }
        }
      },

      [

        mergePosts,
        serializePosts,
      ],
    );

  // =========================
  // REALTIME TOP POSTS
  // =========================

  useEffect(
    () => {

      let active = true;
      const lifecycle = {};
      lifecycleRef.current = lifecycle;
      loadingMoreRef.current = false;
      refreshPostVersionsRef.current.clear();
      listenerPostVersionsRef.current.clear();
      setLoadingMore(false);
      setRefreshing(false);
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

            if (
              refreshPostVersionsRef.current.size > 0
            ) {
              snapshot.docChanges().forEach(
                (change) => {
                  const postId = change.doc.id;
                  const currentVersion =
                    listenerPostVersionsRef.current.get(postId) || 0;

                  listenerPostVersionsRef.current.set(
                    postId,
                    currentVersion + 1,
                  );
                },
              );
            }

            const fetchedPosts =
              serializePosts(
                snapshot,
              );

            mergePosts(fetchedPosts);

            if (
              !hasAdditionalPagesRef.current &&
              !loadingMoreRef.current
            ) {
              lastDocRef.current =
                snapshot.docs[snapshot.docs.length - 1] || null;

              setHasMore(
                snapshot.docs.length >= PAGE_SIZE,
              );
              paginationRevisionRef.current += 1;
            }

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
        if (lifecycleRef.current === lifecycle) {
          lifecycleRef.current = null;
        }
        loadingMoreRef.current = false;
        refreshPostVersionsRef.current.clear();
        listenerPostVersionsRef.current.clear();
        unsubscribe();
      };
    },
    [
      serializePosts,
      mergePosts,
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