import { Platform } from 'react-native';
import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import { storage } from '../../firebase/config';

export type UploadedImageSizes = {
  original: string;
  medium: string;
  thumb: string;
};

export type ImageDimensions = {
  width: number;
  height: number;
};

type ImageVariant = {
  name: string;
  maxSide: number;
  quality: number;
};

const POST_VARIANTS: ImageVariant[] = [
  { name: 'thumb', maxSide: 320, quality: 0.72 },
  { name: 'medium', maxSide: 900, quality: 0.8 },
  { name: 'original', maxSide: 1600, quality: 0.84 },
];

const AVATAR_MAX_SIDE = 256;
const AVATAR_QUALITY = 0.82;
const CACHE_CONTROL = 'public, max-age=31536000, immutable';

function createUniqueUploadId() {
  const random =
    `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;

  return `${Date.now().toString(36)}-${random}`;
}

function getImageFormat() {
  return Platform.OS === 'web'
    ? { format: SaveFormat.JPEG, extension: 'jpg', contentType: 'image/jpeg' }
    : { format: SaveFormat.WEBP, extension: 'webp', contentType: 'image/webp' };
}

function getResizeAction(
  dimensions: ImageDimensions,
  maxSide: number,
) {
  const { width, height } = dimensions;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return [];
  }

  const largestSide = Math.max(width, height);
  if (largestSide <= maxSide) {
    return [];
  }

  const scale = maxSide / largestSide;
  const resizedWidth = Math.max(1, Math.round(width * scale));
  const resizedHeight = Math.max(1, Math.round(height * scale));

  return [
    {
      resize: width >= height
        ? { width: resizedWidth }
        : { height: resizedHeight },
    },
  ];
}

async function createVariant(
  uri: string,
  dimensions: ImageDimensions,
  maxSide: number,
  quality: number,
) {
  const imageFormat = getImageFormat();

  // Every size is rendered directly from the picked file, avoiding cascaded recompression.
  const result = await manipulateAsync(
    uri,
    getResizeAction(dimensions, maxSide),
    {
      compress: quality,
      format: imageFormat.format,
    },
  );

  return {
    ...result,
    ...imageFormat,
  };
}

async function uploadFile(uri: string, path: string, contentType: string) {
  const response = await fetch(uri);
  const blob = await response.blob();
  const storageRef = ref(storage, path);

  await uploadBytes(storageRef, blob, {
    contentType,
    cacheControl: CACHE_CONTROL,
  });

  return getDownloadURL(storageRef);
}

export async function uploadImage(
  uri: string,
  dimensions: ImageDimensions,
  userId: string,
): Promise<UploadedImageSizes> {
  const uploadId = createUniqueUploadId();
  const variants: Partial<Record<'original' | 'medium' | 'thumb', string>> = {};

  for (const variant of POST_VARIANTS) {
    const image = await createVariant(
      uri,
      dimensions,
      variant.maxSide,
      variant.quality,
    );

    variants[variant.name as keyof UploadedImageSizes] = await uploadFile(
      image.uri,
      `posts/${userId}/${uploadId}_${variant.name}.${image.extension}`,
      image.contentType,
    );
  }

  return {
    original: variants.original!,
    medium: variants.medium!,
    thumb: variants.thumb!,
  };
}

export async function uploadAvatar(
  uri: string,
  dimensions: ImageDimensions,
  userId: string,
): Promise<string> {
  const image = await createVariant(
    uri,
    dimensions,
    AVATAR_MAX_SIDE,
    AVATAR_QUALITY,
  );

  return uploadFile(
    image.uri,
    `avatars/${userId}/${createUniqueUploadId()}_avatar.${image.extension}`,
    image.contentType,
  );
}
