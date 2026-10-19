
import {
  Dimensions,
  Platform,
  View,
  Pressable,
  StyleSheet,
  FlatList,
  ActivityIndicator,
} from 'react-native';

import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  useEffect,
} from 'react';

import { Ionicons } from '@expo/vector-icons';

import {
  WebView,
} from 'react-native-webview';

import {
  useLocalSearchParams,
  useRouter,
} from 'expo-router';

import {
  doc,
  getDoc,
  Timestamp,
} from 'firebase/firestore';

import {
  db,
} from '../../firebase/config';

import {
  usePostsStore,
} from '../../features/posts/store/usePostsStore';

import {
  Post,
} from '../../features/posts/types/post.types';

import AppText
  from '../../components/ui/AppText';

import AppButton
  from '../../components/ui/AppButton';

const {
  height: WINDOW_HEIGHT,
} = Dimensions.get(
  'window'
);

// =========================
// HELPERS
// =========================
function getEmbedUrl(
  url: string
) {

  const match =
    url.match(
      /(?:youtube\.com\/shorts\/|youtu\.be\/|youtube\.com\/watch\?v=)([^?&]+)/
    );

  if (!match) {
    return '';
  }

  const videoId =
    match[1];

  return `https://www.youtube.com/embed/${videoId}?autoplay=1&mute=0&controls=0&playsinline=1&rel=0&modestbranding=1`;
}

function isValidReelPost(
  value: unknown,
): value is Post {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const post = value as Record<string, unknown>;
  const user = post.user;

  if (!user || typeof user !== 'object') {
    return false;
  }

  const author = user as Record<string, unknown>;

  return (
    typeof post.id === 'string' &&
    post.type === 'reel' &&
    typeof post.content === 'string' &&
    typeof post.reelUrl === 'string' &&
    getEmbedUrl(post.reelUrl) !== '' &&
    post.createdAt instanceof Timestamp &&
    typeof post.likesCount === 'number' &&
    Number.isFinite(post.likesCount) &&
    typeof post.commentsCount === 'number' &&
    Number.isFinite(post.commentsCount) &&
    typeof author.id === 'string' &&
    typeof author.name === 'string' &&
    (author.avatar === undefined || typeof author.avatar === 'string') &&
    (author.bio === undefined || typeof author.bio === 'string') &&
    ['admin', 'user', 'influencer', 'collaborator'].includes(
      String(author.role),
    )
  );
}

// =========================
// REEL PLAYER
// =========================
const ReelPlayer = memo(
  ({
    embedUrl,
  }: {
    embedUrl: string;
  }) => {

    // WEB
    if (
      Platform.OS ===
      'web'
    ) {

      return (

        <iframe
          src={embedUrl}

          loading="lazy"

          style={{
            width: '100%',
            height: '100%',
            border: 'none',
          }}

          allow="autoplay; fullscreen"

          allowFullScreen
        />

      );
    }

    // MOBILE
    return (

      <WebView
        source={{
          uri: embedUrl,
        }}

        style={{
          flex: 1,
          backgroundColor:
            'black',
        }}

        javaScriptEnabled

        domStorageEnabled

        allowsFullscreenVideo

        allowsInlineMediaPlayback

        mediaPlaybackRequiresUserAction={
          false
        }

        scrollEnabled={
          false
        }

        originWhitelist={[
          '*',
        ]}

        setSupportMultipleWindows={
          false
        }
      />

    );
  }
);

// =========================
// REEL ITEM
// =========================
const ReelItem = memo(
  ({
    item,
    isActive,
  }: {
    item: Post;
    isActive: boolean;
  }) => {

    const embedUrl =
      isActive
        ? getEmbedUrl(
          item.reelUrl || ''
        )
        : 'about:blank';

    return (

      <View
        style={{
          width: '100%',
          height:
            WINDOW_HEIGHT,
          backgroundColor:
            'black',
        }}
      >

        {isActive && (
          <ReelPlayer
            embedUrl={
              embedUrl
            }
          />
        )}

      </View>

    );
  }
);

// =========================
// SCREEN
// =========================
export default function ReelsScreen() {

  const router =
    useRouter();

  const params =
    useLocalSearchParams();

  const reelId =
    typeof params.reelId === 'string'
      ? params.reelId
      : '';

  const posts =
    usePostsStore(
      (state) => state.posts,
    );

  const [
    fetchedReel,
    setFetchedReel,
  ] = useState<Post | null>(null);

  const [
    loadingReel,
    setLoadingReel,
  ] = useState(true);

  const [
    reelError,
    setReelError,
  ] = useState<string | null>(null);

  const [
    retryRequest,
    setRetryRequest,
  ] = useState(0);

  useEffect(() => {
    let active = true;

    const cachedReel =
      usePostsStore.getState().posts.find(
        (post) => post.id === reelId && isValidReelPost(post),
      );

    if (cachedReel) {
      setFetchedReel(null);
      setLoadingReel(false);
      setReelError(null);
      return () => {
        active = false;
      };
    }

    if (!reelId) {
      setFetchedReel(null);
      setLoadingReel(false);
      setReelError('No se indicó un reel válido.');
      return () => {
        active = false;
      };
    }

    setFetchedReel(null);
    setLoadingReel(true);
    setReelError(null);

    getDoc(doc(db, 'posts', reelId))
      .then((snapshot) => {
        if (!active) {
          return;
        }

        if (!snapshot.exists()) {
          throw new Error('No se encontró el reel solicitado.');
        }

        const candidate = {
          ...snapshot.data(),
          id: snapshot.id,
        };

        if (!isValidReelPost(candidate)) {
          throw new Error('La publicación solicitada no es un reel válido.');
        }

        setFetchedReel(candidate);
      })
      .catch((error: unknown) => {
        if (!active) {
          return;
        }

        setReelError(
          error instanceof Error
            ? error.message
            : 'No se pudo cargar el reel solicitado.',
        );
      })
      .finally(() => {
        if (active) {
          setLoadingReel(false);
        }
      });

    return () => {
      active = false;
    };
  }, [reelId, retryRequest]);

  const retryReelLoad = useCallback(() => {
    setReelError(null);
    setLoadingReel(true);
    setRetryRequest((request) => request + 1);
  }, []);

  // =========================
  // FILTER REELS
  // =========================
  const reels =
    useMemo(
      () => {
        const validReels = posts.filter(isValidReelPost);
        const requestedReel =
          fetchedReel?.id === reelId
            ? fetchedReel
            : null;

        if (
          requestedReel &&
          !validReels.some((post) => post.id === requestedReel.id)
        ) {
          validReels.push(requestedReel);
        }

        return validReels.sort(
          (left, right) =>
            right.createdAt.toMillis() - left.createdAt.toMillis(),
        );
      },

      [fetchedReel, posts, reelId],
    );

  // =========================
  // INITIAL INDEX
  // =========================

  const initialIndex =
    useMemo(() => {

      const found =
        reels.findIndex(
          (reel) =>
            reel.id ===
            reelId
        );

      return found >= 0
        ? found
        : 0;

    }, [
      reelId,
      reels,
    ]);

  // =========================
  // ACTIVE INDEX
  // =========================
  const [
    activeIndex,
    setActiveIndex,
  ] = useState(
    initialIndex
  );

  useEffect(() => {

    setActiveIndex(
      initialIndex
    );

  }, [
    initialIndex,
  ]);

  const listRef =
    useRef<any>(
      null
    );

  useEffect(() => {
    if (loadingReel || initialIndex < 0 || reels.length === 0) {
      return;
    }

    setActiveIndex(initialIndex);
    requestAnimationFrame(() => {
      listRef.current?.scrollToIndex({
        index: initialIndex,
        animated: false,
      });
    });
  }, [initialIndex, loadingReel, reels.length]);

  // =========================
  // VIEWABILITY
  // =========================
  const onViewableItemsChanged =
    useRef(
      ({
        viewableItems,
      }: any) => {

        if (
          viewableItems?.length >
          0
        ) {

          const index =
            viewableItems[0]
              ?.index ?? 0;

          setActiveIndex(
            index
          );
        }
      }
    ).current;

  const viewabilityConfig =
    useRef({

      itemVisiblePercentThreshold:
        80,

    }).current;

  // =========================
  // RENDER ITEM
  // =========================
  const renderItem =
    useCallback(
      ({
        item,
        index,
      }: {
        item: Post;
        index: number;
      }) => (

        <ReelItem
          item={item}

          isActive={
            index ===
            activeIndex
          }
        />

      ),

      [activeIndex]
    );

  // =========================
  // KEY
  // =========================
  const keyExtractor =
    useCallback(
      (
        item: Post
      ) => item.id,

      []
    );

  const isLoadingRequestedReel =
    loadingReel ||
    (!reelError && !reels.some((post) => post.id === reelId));

  return (

    <View
      style={
        styles.container
      }
    >

      <FlatList
        style={{
          display: isLoadingRequestedReel || reelError ? 'none' : 'flex',
        }}
        ref={listRef}

        data={reels}

        renderItem={
          renderItem
        }

        keyExtractor={
          keyExtractor
        }

        pagingEnabled

        decelerationRate="fast"

        snapToAlignment="start"

        showsVerticalScrollIndicator={
          false
        }

        removeClippedSubviews={
          Platform.OS !== 'web'
        }

        initialScrollIndex={
          initialIndex
        }

        onViewableItemsChanged={
          onViewableItemsChanged
        }

        viewabilityConfig={
          viewabilityConfig
        }

        windowSize={2}

        maxToRenderPerBatch={1}

        initialNumToRender={1}

        updateCellsBatchingPeriod={50}

        getItemLayout={(
          _,
          index
        ) => ({

          length:
            WINDOW_HEIGHT,

          offset:
            WINDOW_HEIGHT * index,

          index,
        })}
      />

      {(isLoadingRequestedReel || reelError) && (
        <View style={styles.loadState}>
          {isLoadingRequestedReel ? (
            <ActivityIndicator
              size="large"
              color="white"
            />
          ) : (
            <>
              <AppText
                style={{
                  color: 'white',
                  textAlign: 'center',
                  marginBottom: 16,
                }}
              >
                {reelError}
              </AppText>
              <AppButton
                title="Reintentar"
                onPress={retryReelLoad}
              />
            </>
          )}
        </View>
      )}

      {/* BACK BUTTON */}
      <View
        style={{
          ...styles.overlay,

          pointerEvents:
            'box-none',
        }}
      >

        <Pressable
          onPress={() =>
            router.back()
          }

          hitSlop={30}

          style={
            styles.backButton
          }
        >

          <Ionicons
            name="arrow-back"

            size={28}

            color="white"
          />

        </Pressable>

      </View>

    </View>
  );
}

const styles =
  StyleSheet.create({

    container: {
      flex: 1,
      backgroundColor:
        'black',
    },

    overlay: {
      position:
        'absolute',

      top: 0,
      left: 0,
      right: 0,

      zIndex:
        999,
    },

    loadState: {
      ...StyleSheet.absoluteFillObject,
      justifyContent: 'center',
      alignItems: 'center',
      padding: 24,
      backgroundColor: 'black',
    },

    backButton: {

      marginTop: 20,
      marginLeft: 20,

      width: 56,
      height: 56,

      borderRadius: 999,

      backgroundColor:
        'rgba(0,0,0,0.7)',

      justifyContent:
        'center',

      alignItems:
        'center',
    },
  });