import { useCallback, useEffect, useRef, useState } from 'react';
import { Image } from 'expo-image';

const MAX_TRACKED_URLS = 300;

export default function useImagePrefetch(urls: string[]) {
  const prefetchedUrls = useRef(new Set<string>());
  const inFlightUrls = useRef(new Set<string>());
  const [retryVersion, setRetryVersion] = useState(0);

  const retryFailedPrefetches = useCallback(() => {
    setRetryVersion((version) => version + 1);
  }, []);

  useEffect(() => {
    const pendingUrls = [...new Set(urls.filter(Boolean))].filter((url) =>
      !prefetchedUrls.current.has(url) && !inFlightUrls.current.has(url),
    );

    if (pendingUrls.length === 0) {
      return;
    }

    for (const url of pendingUrls) {
      inFlightUrls.current.add(url);
    }

    void Promise.all(
      pendingUrls.map(async (url) => {
        try {
          const prefetched = await Image.prefetch(url, 'memory-disk');

          if (!prefetched) {
            console.warn('Image prefetch failed.');
            return;
          }

          prefetchedUrls.current.add(url);

          if (prefetchedUrls.current.size > MAX_TRACKED_URLS) {
            const oldestUrl = prefetchedUrls.current.values().next().value;
            if (oldestUrl) {
              prefetchedUrls.current.delete(oldestUrl);
            }
          }
        } catch (error) {
          console.warn('Image prefetch failed:', error);
        } finally {
          inFlightUrls.current.delete(url);
        }
      }),
    );
  }, [retryVersion, urls]);

  return retryFailedPrefetches;
}
